import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { SAFE_FILE, shownOrigin } from "./commands-doctor.js";
import { CliError, UsageError } from "./errors.js";
import { renderKv } from "./format.js";
import {
  confirm,
  emit,
  noExtra,
  requestTimeoutMs,
  timeoutError,
} from "./helpers.js";

/*
 * `apidly skill install [--target claude|codex|cursor]`: downloads the agent plugin from this site's /downloads (the file
 * `latest.json` lists as kind "agent-plugin") over HTTPS, checks its SHA-256 (and its size, and the SHA256SUMS copy inside
 * latest.json), reads the archive with a small built-in tar reader that accepts only plain files under one top folder (no
 * absolute path, no `..`, no link, no device), and writes the skill and the commands where the chosen tool reads them.
 * It never overwrites a different file without --force and never writes through a link. Nothing comes from a third party
 * and nothing is published to a package registry. The plugin never contains a key: its `setup` command makes a narrow,
 * expiring one with `apidly api-keys create --save-profile`.
 *
 * Where each tool reads (checked against the vendors' documentation, December 2026):
 *   claude  ~/.claude/skills/apidly/SKILL.md, ~/.claude/commands/apidly/*.md, plus a full plugin folder
 *           ~/.apidly/agent-plugin for `claude --plugin-dir` (layout: .claude-plugin/plugin.json, skills/, commands/)
 *   codex   ~/.agents/skills/apidly/SKILL.md (Agent Skills; the old ~/.codex/skills is not read), and the legacy
 *           ~/.codex/prompts/apidly-*.md custom prompts (newer Codex versions use skills instead)
 *   cursor  ~/.cursor/skills/apidly/SKILL.md, ~/.cursor/commands/apidly-*.md; with --dir PROJECT also the project rule
 *           PROJECT/.cursor/rules/apidly.mdc (Cursor has no rules folder in the home folder)
 */

export const TARGETS = ["claude", "codex", "cursor"];
/** Largest plugin accepted (it is a few kilobytes). */
export const MAX_PLUGIN_BYTES = 2 * 1024 * 1024;
/** Largest unpacked size and file count accepted. */
const MAX_UNPACKED_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 100;
export const PLUGIN_ROOT = "apidly-agent-plugin";

/** @typedef {import("./helpers.js").Command} Command */
/** @typedef {import("./helpers.js").Ctx} Ctx */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** True for an https address, or a loopback one (a local test server). @param {string} url */
function secureUrl(url) {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" ||
      (u.protocol === "http:" && LOOPBACK.has(u.hostname))
    );
  } catch {
    return false;
  }
}

/**
 * GET from the site, over HTTPS only (also after redirects).
 * @param {Ctx} ctx @param {string} path @param {RequestInit} [init]
 */
async function get(ctx, path, init = {}) {
  const url = new URL(path, ctx.apiUrl);
  if (!secureUrl(url.href)) {
    throw new CliError(
      `The agent plugin is only downloaded over HTTPS, and ${shownOrigin(ctx.apiUrl) ?? "this address"} is not. Nothing was changed.`
    );
  }
  const res = await ctx.fetch(url, {
    ...init,
    signal: AbortSignal.timeout(requestTimeoutMs(ctx.env)),
  });
  if (res.url && !secureUrl(res.url)) {
    throw new CliError(
      "The download was redirected to an address that is not HTTPS. Nothing was changed."
    );
  }
  return res;
}

/**
 * @param {Ctx} ctx
 * @returns {Promise<{ version: string, name: string, sha256: string, size: number | null }>}
 */
async function latestPlugin(ctx) {
  const site = shownOrigin(ctx.apiUrl) ?? "the API address";
  let latest = null;
  let status = 0;
  try {
    const res = await get(ctx, "/downloads/latest.json", {
      headers: { accept: "application/json" },
    });
    status = res.status;
    latest = res.ok ? await res.json().catch(() => null) : null;
  } catch (e) {
    if (e instanceof CliError) {
      throw e;
    }
    throw (
      timeoutError(e, site, ctx.env) ??
      new CliError(`Could not reach ${site} to find the agent plugin.`)
    );
  }
  const file = Array.isArray(latest?.files)
    ? latest.files.find((/** @type {any} */ f) => f?.kind === "agent-plugin")
    : null;
  if (
    typeof file?.name !== "string" ||
    !SAFE_FILE.test(file.name) ||
    !/^[0-9a-f]{64}$/.test(String(file?.sha256 ?? "")) ||
    typeof file?.version !== "string"
  ) {
    throw new CliError(
      `${site}/downloads/latest.json (HTTP ${status}) does not list an agent plugin.`
    );
  }
  // latest.json carries the checksums twice (per file and in the SHA256SUMS map): they must agree.
  const listed = latest?.sha256?.[file.name];
  if (typeof listed === "string" && listed !== file.sha256) {
    throw new CliError(
      `${site}/downloads/latest.json lists two different checksums for ${file.name}. Nothing was installed.`
    );
  }
  return {
    version: file.version,
    name: file.name,
    sha256: String(file.sha256),
    size: Number.isSafeInteger(file.size) ? file.size : null,
  };
}

/** @param {Buffer} b @param {number} from @param {number} to */
const cstr = (b, from, to) => {
  const end = b.indexOf(0, from);
  return b.toString("utf8", from, end === -1 || end > to ? to : end);
};

/**
 * A relative path inside the plugin from a tar entry name, or an error. Refuses absolute paths, drive letters, `..`,
 * backslashes, control characters and anything outside the top folder.
 * @param {string} name
 */
function entryPath(name) {
  if (
    name.includes("\\") ||
    /[\u0000-\u001f]/.test(name) ||
    name.startsWith("/") ||
    /^[A-Za-z]:/.test(name)
  ) {
    throw new CliError(
      `The plugin archive holds an unsafe path (${JSON.stringify(name)}). Nothing was installed.`
    );
  }
  const parts = name
    .split("/")
    .filter((p, i, a) => p !== "" || i === a.length - 1);
  if (parts.some((p) => p === ".." || p === ".")) {
    throw new CliError(
      `The plugin archive holds an unsafe path (${JSON.stringify(name)}). Nothing was installed.`
    );
  }
  if (parts[0] !== PLUGIN_ROOT) {
    throw new CliError(
      `The plugin archive holds a file outside ${PLUGIN_ROOT}/ (${JSON.stringify(name)}). Nothing was installed.`
    );
  }
  return parts.slice(1).join("/");
}

/**
 * Reads a gzipped tar into memory without touching the disk. Only regular files and folders are accepted; a link, a
 * device, a pax or long-name header, a bad checksum, an unsafe path or a too large archive is an error.
 * @param {Buffer} gz @returns {Map<string, Buffer>} path inside the plugin folder -> contents
 */
export function extractPlugin(gz) {
  /** @type {Buffer} */
  let tar;
  try {
    tar = gunzipSync(gz, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch {
    throw new CliError(
      "The plugin archive is not a valid gzip file or is larger than expected. Nothing was installed."
    );
  }
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  let at = 0;
  while (at + 512 <= tar.length) {
    const head = tar.subarray(at, at + 512);
    if (head.every((b) => b === 0)) {
      break;
    }
    let sum = 0;
    for (let i = 0; i < 512; i++) {
      sum += i >= 148 && i < 156 ? 0x20 : head[i];
    }
    if (Number.parseInt(cstr(head, 148, 156).trim(), 8) !== sum) {
      throw new CliError(
        "The plugin archive is damaged (bad tar checksum). Nothing was installed."
      );
    }
    const size = Number.parseInt(cstr(head, 124, 136).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new CliError(
        "The plugin archive is damaged. Nothing was installed."
      );
    }
    const type = String.fromCharCode(head[156] || 0x30);
    let name = cstr(head, 0, 100);
    if (cstr(head, 257, 263) === "ustar") {
      const prefix = cstr(head, 345, 500);
      if (prefix) {
        name = `${prefix}/${name}`;
      }
    }
    const body = tar.subarray(at + 512, at + 512 + size);
    if (body.length !== size) {
      throw new CliError(
        "The plugin archive is cut short. Nothing was installed."
      );
    }
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "5") {
      entryPath(name);
      continue;
    }
    if (type !== "0") {
      throw new CliError(
        `The plugin archive holds an entry that is not a plain file (type ${JSON.stringify(type)}: ${JSON.stringify(name)}). Nothing was installed.`
      );
    }
    const rel = entryPath(name);
    if (rel === "" || rel.endsWith("/") || files.has(rel)) {
      throw new CliError(
        `The plugin archive holds an unusable entry (${JSON.stringify(name)}). Nothing was installed.`
      );
    }
    if (files.size >= MAX_ENTRIES) {
      throw new CliError(
        "The plugin archive holds too many files. Nothing was installed."
      );
    }
    files.set(rel, Buffer.from(body));
  }
  return files;
}

/** @param {Map<string, Buffer>} files @returns {string[]} */
const commandNames = (files) =>
  [...files.keys()]
    .map((k) => /^commands\/([a-z0-9-]+\.md)$/.exec(k)?.[1])
    .filter((n) => typeof n === "string")
    .sort();

/** The skill as a Cursor project rule. @param {Buffer} skill */
function cursorRule(skill) {
  const body = skill
    .toString("utf8")
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  return Buffer.from(
    `---\ndescription: Look up GPU prices and launch, list, stop and delete GPU servers on Apidly with the apidly CLI, within the key's spending limits.\nalwaysApply: false\n---\n${body}`
  );
}

/**
 * What to write where, for one tool. Pure: nothing is touched on disk here.
 * @param {string} target @param {string} base @param {Map<string, Buffer>} files @param {boolean} project --dir was given
 * @returns {{ dest: string, data: Buffer }[]}
 */
export function installPlan(target, base, files, project = false) {
  const skill = files.get("skills/apidly/SKILL.md");
  const manifest = files.get(".claude-plugin/plugin.json");
  const cmds = commandNames(files);
  if (!skill || cmds.length === 0) {
    throw new CliError(
      "The plugin has no skill or no commands. Nothing was installed."
    );
  }
  /** @type {{ dest: string, data: Buffer }[]} */
  const plan = [];
  /** @param {string[]} parts @param {Buffer} data */
  const add = (parts, data) => plan.push({ dest: join(base, ...parts), data });
  const cmd = (/** @type {string} */ n) =>
    /** @type {Buffer} */ (files.get(`commands/${n}`));
  if (target === "claude") {
    // The whole plugin (for `claude --plugin-dir`), plus the skill and commands where Claude Code reads them by itself.
    if (manifest) {
      add(
        [".apidly", "agent-plugin", ".claude-plugin", "plugin.json"],
        manifest
      );
    }
    add([".apidly", "agent-plugin", "skills", "apidly", "SKILL.md"], skill);
    for (const n of cmds) {
      add([".apidly", "agent-plugin", "commands", n], cmd(n));
    }
    add([".claude", "skills", "apidly", "SKILL.md"], skill);
    for (const n of cmds) {
      add([".claude", "commands", "apidly", n], cmd(n));
    }
  } else if (target === "codex") {
    add([".agents", "skills", "apidly", "SKILL.md"], skill);
    for (const n of cmds) {
      add([".codex", "prompts", `apidly-${n}`], cmd(n));
    }
  } else {
    add([".cursor", "skills", "apidly", "SKILL.md"], skill);
    for (const n of cmds) {
      add([".cursor", "commands", `apidly-${n}`], cmd(n));
    }
    if (project) {
      add([".cursor", "rules", "apidly.mdc"], cursorRule(skill));
    }
  }
  return plan;
}

/**
 * Sorts a plan against what is on disk: new files, identical files, and files that differ. A link or a folder in the
 * way is always an error (a file is never written through a link).
 * With `linkGuardBase` (a project folder given with --dir, which may come from an untrusted checkout), a folder on the way
 * from it to a file must not be a link either: `.cursor -> /elsewhere` would send the write out of the project.
 * @param {{ dest: string, data: Buffer }[]} plan @param {string | null} [linkGuardBase]
 */
async function inspectPlan(plan, linkGuardBase = null) {
  /** @type {string[]} */ const fresh = [];
  /** @type {string[]} */ const same = [];
  /** @type {string[]} */ const differ = [];
  for (const { dest, data } of plan) {
    if (linkGuardBase) {
      let at = linkGuardBase;
      for (const part of relative(linkGuardBase, dirname(dest)).split(sep)) {
        at = join(at, part);
        const dir = part ? await lstat(at).catch(() => null) : null;
        if (dir?.isSymbolicLink()) {
          throw new CliError(
            `${at} is a link; the plugin is not written through it. Nothing was changed.`
          );
        }
      }
    }
    const st = await lstat(dest).catch(() => null);
    if (!st) {
      fresh.push(dest);
    } else if (!st.isFile()) {
      throw new CliError(
        `${dest} is ${st.isSymbolicLink() ? "a link" : "not a file"}; the plugin is not written over or through it. Nothing was changed.`
      );
    } else if ((await readFile(dest)).equals(data)) {
      same.push(dest);
    } else {
      differ.push(dest);
    }
  }
  return { fresh, same, differ };
}

/** What to tell the user about the tool they chose (what is active, what is not). @param {string} target @param {boolean} project */
function noteFor(target, project) {
  if (target === "claude") {
    return "Claude Code reads the skill and the commands (folder apidly) on its next start. `claude --plugin-dir ~/.apidly/agent-plugin` loads the same files as the plugin apidly.";
  }
  if (target === "codex") {
    return "Codex reads the skill from ~/.agents/skills. The prompts in ~/.codex/prompts are the older custom-prompt format; Codex versions that dropped it ignore them, and the skill still works.";
  }
  return project
    ? "Cursor reads the skill, the commands and the project rule in this folder."
    : "Cursor reads the skill and the commands from your home folder. A rule needs a project: add --dir PROJECT to also write .cursor/rules/apidly.mdc.";
}

/** @returns {Command} */
export function skillCommand() {
  return {
    name: "skill",
    summary: "Install the Apidly agent plugin for Claude Code, Codex or Cursor",
    usage: [
      "apidly skill install [--target claude|codex|cursor] [--dir FOLDER] [--force] [--yes]",
    ],
    subcommands: ["install"],
    anonymous: true,
    options: {
      target: {
        type: "string",
        description: "Tool to install for: claude (default), codex or cursor",
      },
      dir: {
        type: "string",
        description:
          "Install under this folder (a project) instead of your home folder",
      },
      force: {
        type: "boolean",
        description:
          "Overwrite files that already exist and differ (without it they are left alone and the install stops)",
      },
      yes: { type: "boolean", short: "y", description: "Do not ask" },
    },
    async run(ctx, { values, positionals }) {
      if (positionals[0] !== "install") {
        throw new UsageError(
          "Use `apidly skill install [--target claude|codex|cursor]`."
        );
      }
      noExtra(positionals, 1);
      const target = String(values.target ?? "claude");
      if (!TARGETS.includes(target)) {
        throw new UsageError("--target must be claude, codex or cursor.");
      }
      const project = values.dir !== undefined;
      const base = resolve(
        String(values.dir ?? ctx.env.HOME ?? ctx.env.USERPROFILE ?? homedir())
      );
      const site = shownOrigin(ctx.apiUrl) ?? "";
      const plugin = await latestPlugin(ctx);
      const url = `${site}/downloads/${plugin.name}`;
      await confirm(
        ctx,
        values,
        `Install the Apidly agent plugin ${plugin.version} for ${target} under ${base}?`
      );
      let bytes;
      try {
        const res = await get(ctx, `/downloads/${plugin.name}`);
        if (!res.ok) {
          throw new CliError(
            `Downloading ${url} answered HTTP ${res.status}. Nothing was changed.`
          );
        }
        const declared = Number(res.headers.get("content-length") ?? 0);
        if (declared > MAX_PLUGIN_BYTES) {
          throw new CliError(
            `The download is larger than expected (${declared} bytes). Nothing was changed.`
          );
        }
        bytes = Buffer.from(await res.arrayBuffer());
      } catch (e) {
        if (e instanceof CliError) {
          throw e;
        }
        throw (
          timeoutError(e, site, ctx.env) ??
          new CliError(`Could not download ${url}. Nothing was changed.`)
        );
      }
      if (bytes.length > MAX_PLUGIN_BYTES) {
        throw new CliError(
          `The download is larger than expected (${bytes.length} bytes). Nothing was changed.`
        );
      }
      const sum = createHash("sha256").update(bytes).digest("hex");
      if (sum !== plugin.sha256) {
        throw new CliError(
          `The download does not match the published checksum (got ${sum}, want ${plugin.sha256}). Nothing was installed.`
        );
      }
      if (plugin.size !== null && plugin.size !== bytes.length) {
        throw new CliError(
          `The download is ${bytes.length} bytes but ${site}/downloads/latest.json says ${plugin.size}. Nothing was installed.`
        );
      }
      const files = extractPlugin(bytes);
      let packed = "";
      try {
        packed = JSON.parse(
          files.get(".claude-plugin/plugin.json")?.toString("utf8") ?? "{}"
        ).version;
      } catch {
        packed = "";
      }
      if (packed !== plugin.version) {
        throw new CliError(
          `The plugin inside the archive is version ${packed || "unknown"}, not ${plugin.version} as published. Nothing was installed.`
        );
      }
      const plan = installPlan(target, base, files, project);
      const { fresh, same, differ } = await inspectPlan(
        plan,
        project ? base : null
      );
      if (differ.length > 0 && !values.force) {
        throw new CliError(
          `These files already exist with other contents and were not touched:\n  ${differ.join("\n  ")}\nNothing was changed. Run again with --force to overwrite them.`
        );
      }
      const todo = new Set([...fresh, ...differ]);
      for (const { dest, data } of plan) {
        if (todo.has(dest)) {
          try {
            await mkdir(dirname(dest), { recursive: true });
            await writeFile(dest, data, { mode: 0o644 });
          } catch (e) {
            const code = /** @type {any} */ (e)?.code;
            throw new CliError(
              `Could not write ${dest}${code ? ` (${code})` : ""}. Check that you may write there, or pass --dir FOLDER. Run the command again to finish: files already written are left as they are.`
            );
          }
        }
      }
      emit(
        ctx,
        {
          target,
          version: plugin.version,
          sha256: sum,
          written: [...todo],
          overwritten: differ,
          unchanged: same,
        },
        () =>
          `${renderKv([
            [
              "Installed",
              `Apidly agent plugin ${plugin.version} for ${target} under ${base}`,
            ],
            ["SHA-256", `${sum} (matches ${site}/downloads/latest.json)`],
            [
              "Files",
              `${todo.size} written${differ.length ? ` (${differ.length} overwritten)` : ""}, ${same.length} already up to date`,
            ],
          ])}\n${[...todo].map((f) => `  ${f}`).join("\n")}\n\n${noteFor(target, project)}\nNext: run the plugin's setup command in your agent; it creates a narrow key that expires.`
      );
    },
  };
}
