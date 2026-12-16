import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  BLOCK_END,
  BLOCK_START,
  buildSshConfig,
} from "./commands-ssh-config.js";
import { configPath, resolveCredentials } from "./config.js";
import { CLI_VERSION, DEFAULT_API_URL } from "./constants.js";
import { ApiError, ExitStatus, UsageError } from "./errors.js";
import { balanceMoney, rate, runway } from "./format.js";
import { api, emit } from "./helpers.js";

/*
 * `apidly doctor`: a short self-check for beginners. Each check says ok, warning or problem in one sentence and, when
 * something is off, the exact command or console page that fixes it. It only reads: no file is written, nothing is
 * changed on the account and nothing is sent anywhere but the configured API host (the API itself and its
 * /downloads/latest.json). Private keys are never opened: only `~/.ssh/*.pub` is read, and a private key's presence is
 * checked by its file existing next to the .pub.
 */

/** @typedef {import("./helpers.js").Ctx} Ctx */
/** @typedef {import("./helpers.js").Command} Command */
/** @typedef {"ok" | "warning" | "problem"} Level */
/** @typedef {{ check: string, title: string, status: Level, message: string, fix?: string }} Finding */

/** No answer from a host within this time counts as unreachable. */
const NETWORK_TIMEOUT_MS = 15_000;
/** A clock further off than this from the API's is reported. */
const MAX_SKEW_SECONDS = 120;
/** A key that expires within this many days is reported. */
const EXPIRY_WARN_DAYS = 7;
/** A launch failed within this many hours counts as recent. */
const RECENT_FAIL_HOURS = 24;
/** A launch closed because of the template's own image: what to check (the API's `reason`). */
const IMAGE_FAILURE_NOTE = /** @type {Record<string, string>} */ ({
  image_pull_failed:
    " No hardware could download the template's image: check its name and tag.",
  registry_login_failed:
    " The image's registry refused the template's login: check the registry credentials (the token may be revoked, expired or without read access).",
  image_not_found:
    " No hardware could find the image: check the image name on the template (the spelling, and the registry address for a private image).",
  image_tag_not_found:
    " The image exists, but not with the tag you set: check the tag on the template.",
  wrong_cpu_type:
    " The image is built for a different CPU type than our hardware (linux/amd64): use an image built for linux/amd64.",
  command_not_found:
    " The start command was not found in the image: check the command and arguments on the template (use the full path of the program).",
  entry_not_executable:
    " The file the image starts is not allowed to run: make it executable in the image, or set another start command.",
  disk_too_small:
    " The disk is too small for the image: choose a larger disk size.",
});
/** The reasons above that the template (not the login or the disk) has to fix. */
const TEMPLATE_FIX_REASONS = new Set([
  "image_pull_failed",
  "image_not_found",
  "image_tag_not_found",
  "wrong_cpu_type",
  "command_not_found",
  "entry_not_executable",
]);
/** The API refuses a launch below this balance (`canAfford`: at least $1, or the burn plus the server's hour). */
const MIN_LAUNCH_USD = 1;

/** Whether `s` is an absolute http(s) address. @param {string} s */
function isHttpUrl(s) {
  try {
    const u = new URL(s);
    return (u.protocol === "https:" || u.protocol === "http:") && u.host !== "";
  } catch {
    return false;
  }
}

/**
 * The API address as doctor prints it: only the parsed origin (scheme, host, port; never a path, query or credentials),
 * with any control character removed, so a configured address cannot put terminal escape sequences or shell syntax
 * into the report or into a command printed for pasting. Null for anything that is not an http(s) address.
 * @param {string} s
 */
export function shownOrigin(s) {
  if (!isHttpUrl(s)) {
    return null;
  }
  const origin = new URL(s).origin.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
  return isHttpUrl(origin) ? origin : null;
}

/** A download file name safe to print inside a shell command. */
export const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** `0.1.29` -> [0, 1, 29]; null when it is not a version. @param {unknown} v */
export function versionParts(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Negative when a is older than b. @param {number[]} a @param {number[]} b */
export function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) {
      return d;
    }
  }
  return 0;
}

/**
 * The SHA256 fingerprint of an OpenSSH public key line, as `ssh-keygen -lf` and the API print it (`SHA256:` and the
 * unpadded base64 of the key blob); null when the line is not a public key.
 * @param {string} line
 */
export function publicKeyFingerprint(line) {
  const [type, b64] = String(line).trim().split(/\s+/);
  if (
    !(
      type &&
      b64 &&
      /^(?:ssh-|ecdsa-|sk-)/.test(type) &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(b64)
    )
  ) {
    return null;
  }
  const blob = Buffer.from(b64, "base64");
  if (blob.length < 8) {
    return null;
  }
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/** @param {Ctx} ctx */
const homeOf = (ctx) => ctx.env.HOME || ctx.env.USERPROFILE || homedir();

/** A path under the home directory, written with `~` (`~/.ssh/id_ed25519.pub`). @param {Ctx} ctx @param {string} p */
function tilde(ctx, p) {
  const home = homeOf(ctx);
  return p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
}

/** File text, or null when it does not exist or cannot be read. @param {string} file */
async function readIfThere(file) {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** @param {string} file */
async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Key pairs in ~/.ssh: every `*.pub` with its fingerprint and whether the private key file sits next to it (its
 * existence only; it is never opened).
 * @param {Ctx} ctx
 * @returns {Promise<{ pub: string, fingerprint: string, hasPrivate: boolean }[]>}
 */
async function localKeys(ctx) {
  const dir = join(homeOf(ctx), ".ssh");
  let names = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const found = [];
  for (const n of names.filter((x) => x.endsWith(".pub")).sort()) {
    const pub = join(dir, n);
    const text = await readIfThere(pub);
    const fingerprint = text === null ? null : publicKeyFingerprint(text);
    if (fingerprint) {
      found.push({
        pub,
        fingerprint,
        hasPrivate: await exists(pub.slice(0, -4)),
      });
    }
  }
  return found;
}

/** Fingerprints the ssh-agent holds (`ssh-add -l -E sha256`), or [] without an agent. @param {Ctx} ctx */
async function agentFingerprints(ctx) {
  if (!ctx.env.SSH_AUTH_SOCK) {
    return [];
  }
  try {
    const r = await ctx.captureProcess("ssh-add", ["-l", "-E", "sha256"]);
    return r.code === 0
      ? [...r.stdout.matchAll(/SHA256:[A-Za-z0-9+/]+/g)].map((m) => m[0])
      : [];
  } catch {
    return [];
  }
}

/** Hours since an ISO time, rounded down. @param {string} iso @param {number} now */
const hoursSince = (iso, now) =>
  Math.max(0, Math.floor((now - Date.parse(iso)) / 3_600_000));

/** "3 hours", "1 hour". @param {number} n */
const hours = (n) => `${n} hour${n === 1 ? "" : "s"}`;

/** The command that installs completion for the user's shell, or null for a shell this CLI has no script for. @param {Ctx} ctx */
function completionFix(ctx) {
  const shell = basename(String(ctx.env.SHELL ?? ""));
  if (shell === "zsh") {
    return "echo 'source <(apidly completion zsh)' >> ~/.zshrc";
  }
  if (shell === "fish") {
    return "apidly completion fish > ~/.config/fish/completions/apidly.fish";
  }
  if (shell === "bash") {
    return "echo 'source <(apidly completion bash)' >> ~/.bashrc";
  }
  return null;
}

/**
 * Run every check and return the findings in order. `offline` leaves out everything that needs the network.
 * @param {Ctx} ctx @param {{ offline: boolean, now?: number }} o
 * @returns {Promise<{ findings: Finding[], skipped: string[] }>}
 */
export async function runDoctor(ctx, o) {
  const now = o.now ?? Date.now();
  /** @type {Finding[]} */
  const findings = [];
  /** @type {string[]} names of checks that could not run */
  const skipped = [];
  /** @param {string} check @param {string} title @param {Level} status @param {string} message @param {string} [fix] */
  const add = (check, title, status, message, fix) => {
    findings.push({ check, title, status, message, ...(fix ? { fix } : {}) });
  };
  // Printed in messages instead of the raw address (see shownOrigin); requests still go to the configured address.
  const site = shownOrigin(ctx.apiUrl);
  const urlOk = site !== null;
  const shown = site ?? DEFAULT_API_URL;
  const online = !o.offline && urlOk;
  /** Every request answers within NETWORK_TIMEOUT_MS; the Date header of the API's answers is kept for the clock check. */
  const seen = { date: /** @type {string | null} */ (null) };
  /** @type {typeof fetch} */
  const fetchWithTimeout = async (input, init = {}) => {
    const res = await ctx.fetch(input, {
      ...init,
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    seen.date = res.headers?.get?.("date") ?? seen.date;
    return res;
  };
  const client = api({ ...ctx, fetch: fetchWithTimeout });

  // 1. CLI version against the latest published one.
  if (online) {
    const title = "CLI version";
    try {
      const res = await fetchWithTimeout(
        new URL("/downloads/latest.json", ctx.apiUrl),
        { headers: { accept: "application/json" } }
      );
      const latest = res.ok ? await res.json().catch(() => null) : null;
      const want = versionParts(latest?.version);
      const have = versionParts(CLI_VERSION);
      if (!(want && have)) {
        add(
          "version",
          title,
          "warning",
          `Could not read the latest version from ${shown}/downloads/latest.json (HTTP ${res.status}); you run ${CLI_VERSION}.`,
          `${shown}/docs/cli`
        );
      } else if (compareVersions(have, want) < 0) {
        const file = Array.isArray(latest.files)
          ? latest.files.find((/** @type {any} */ f) => f?.kind === "cli")
          : null;
        // Printed into a command the person may paste: only the parsed version and a plain file name, never the raw
        // strings of the answer (a hostile or broken API address could put shell syntax or terminal escapes there).
        const version = want.join(".");
        const name =
          typeof file?.name === "string" && SAFE_FILE.test(file.name)
            ? file.name
            : `apidly-cli-${version}.tgz`;
        add(
          "version",
          title,
          "warning",
          `You run ${CLI_VERSION}; ${version} is out (check the file against SHA256SUMS as the CLI docs show).`,
          `curl -fsSLO ${shown}/downloads/${name} && npm install -g ./${name}`
        );
      } else {
        add(
          "version",
          title,
          "ok",
          `You run ${CLI_VERSION}, the latest version.`
        );
      }
    } catch {
      add(
        "version",
        title,
        "warning",
        `Could not check for a newer version (no answer from ${shown}); you run ${CLI_VERSION}.`,
        `${shown}/docs/cli`
      );
    }
  }

  // 2. The config file: found, readable, valid, private.
  const creds = await resolveCredentials({ profile: ctx.profile }, ctx.env);
  const file = configPath(ctx.env);
  {
    const title = "Config file";
    /** @type {import("node:fs").Stats | null} */
    let st = null;
    try {
      st = await stat(file);
    } catch {
      st = null;
    }
    if (st === null) {
      if (ctx.env.APIDLY_API_KEY) {
        add(
          "config",
          title,
          "ok",
          `No config file at ${file}; the key comes from APIDLY_API_KEY, which is fine.`
        );
      } else {
        add(
          "config",
          title,
          "warning",
          `No config file at ${file}, so no API key is saved on this computer.`,
          "apidly init"
        );
      }
    } else {
      const text = await readIfThere(file);
      /** @type {unknown} */
      let parsed = null;
      try {
        parsed = text === null ? null : JSON.parse(text);
      } catch {
        parsed = null;
      }
      const mode = st.mode & 0o777;
      if (text === null) {
        add(
          "config",
          title,
          "problem",
          `${file} exists but this user cannot read it.`,
          `chmod 600 ${file}`
        );
      } else if (!parsed || typeof parsed !== "object") {
        add(
          "config",
          title,
          "problem",
          `${file} is not valid JSON, so the saved key and address are ignored.`,
          "apidly logout && apidly init"
        );
      } else if (process.platform !== "win32" && (mode & 0o077) !== 0) {
        add(
          "config",
          title,
          "warning",
          `${file} holds your API key and other users of this computer can open it (mode ${mode.toString(8).padStart(3, "0")}).`,
          `chmod 600 ${file}`
        );
      } else {
        add("config", title, "ok", `${file} is readable and private to you.`);
      }
    }
  }

  // 3. The API answers, and this computer's clock agrees with it.
  if (!urlOk) {
    add(
      "api",
      "API address",
      "problem",
      // The address itself is not printed: it could carry terminal escape sequences.
      "The API address (from --api-url, APIDLY_API_URL or the saved config) is not an http:// or https:// address, so it is not used.",
      "apidly config set api-url https://apidly.com"
    );
  }
  /** `GET /me`, once: undefined when not asked, an Error when it failed. */
  /** @type {any} */
  let me;
  if (online && ctx.apiKey) {
    me = await client.me().catch((/** @type {unknown} */ e) => e);
  } else if (online) {
    // Without a key `/me` answers 401, which still proves the host is the API and gives its clock.
    me = await client
      .request("GET", "/me", { anonymous: true })
      .catch((/** @type {unknown} */ e) => e);
  }
  if (online) {
    const title = "API connection";
    const reached =
      me !== undefined &&
      !(me instanceof Error && !(me instanceof ApiError)) &&
      !(
        me instanceof ApiError &&
        me.code.startsWith("http_") &&
        [404, 405].includes(me.status)
      );
    if (reached) {
      const at = seen.date ? Date.parse(seen.date) : Number.NaN;
      const skew = Number.isNaN(at) ? null : Math.round((now - at) / 1000);
      if (skew !== null && Math.abs(skew) > MAX_SKEW_SECONDS) {
        add(
          "api",
          title,
          "warning",
          `${shown} answers, but this computer's clock is ${Math.abs(skew)} seconds ${skew > 0 ? "ahead of" : "behind"} it, so scheduled times and expiry dates will look wrong.`,
          process.platform === "darwin"
            ? "sudo sntp -sS time.apple.com"
            : process.platform === "win32"
              ? "w32tm /resync"
              : "sudo timedatectl set-ntp true"
        );
      } else {
        add(
          "api",
          title,
          "ok",
          skew === null
            ? `${shown} answers.`
            : `${shown} answers and your clock agrees with it.`
        );
      }
    } else {
      add(
        "api",
        title,
        "problem",
        me instanceof ApiError
          ? `${shown} answered, but not as the Apidly API (HTTP ${me.status}).`
          : `Could not reach ${shown}: check your internet connection, proxy or firewall.`,
        "apidly config set api-url https://apidly.com"
      );
    }
  }

  // 4. The API key: present, accepted, its scope and role.
  /** Whether the key works, so the account checks can run. */
  let keyWorks = false;
  {
    const title = "API key";
    const from =
      creds.keySource === "env" ? "APIDLY_API_KEY" : "the saved config";
    if (!ctx.apiKey) {
      add(
        "key",
        title,
        "problem",
        "No API key: not in APIDLY_API_KEY and not saved by `apidly init`.",
        "apidly init"
      );
    } else if (!online) {
      add(
        "key",
        title,
        "ok",
        `A key is set (from ${from}); --offline does not check it with the API.`
      );
    } else if (me instanceof ApiError && me.status === 401) {
      add(
        "key",
        title,
        "problem",
        `The API refuses the key from ${from}: it was deleted, has expired or was mistyped.`,
        "apidly init"
      );
    } else if (me instanceof ApiError) {
      add(
        "key",
        title,
        "problem",
        `The API did not accept the key check: ${me.message}`,
        "apidly whoami --debug"
      );
    } else if (me instanceof Error) {
      skipped.push(title);
    } else if (me?.key?.kind === "server") {
      add(
        "key",
        title,
        "warning",
        `The key from ${from} is a server token: it reaches only server ${me.server?.id ?? "?"}, not your account.`,
        `${shown}/console/api-keys`
      );
    } else {
      keyWorks = true;
      const k = me?.key ?? {};
      const who = `"${k.name ?? "?"}" (${k.prefix ?? "?"}..., from ${from}, scope ${k.scope ?? "?"}, creator role ${k.creatorRole ?? "?"})`;
      const left = k.expiresAt
        ? (Date.parse(k.expiresAt) - now) / 86_400_000
        : Number.POSITIVE_INFINITY;
      if (left < EXPIRY_WARN_DAYS) {
        add(
          "key",
          title,
          "warning",
          `Key ${who} expires in ${Math.max(0, Math.floor(left))} day${Math.floor(left) === 1 ? "" : "s"}; then every command stops working.`,
          `${shown}/console/api-keys`
        );
      } else if (k.scope === "read") {
        add(
          "key",
          title,
          "ok",
          `Key ${who} works, but it can only look: it cannot start, stop or delete servers, top up or change any setting.`,
          `${shown}/console/api-keys`
        );
      } else if (k.scope === "servers") {
        add(
          "key",
          title,
          "ok",
          `Key ${who} works for servers, but cannot change billing, keys, team or webhooks.`
        );
      } else {
        add("key", title, "ok", `Key ${who} works.`);
      }
    }
  }

  // 5. Balance and runway (from `GET /me`, so it needs no billing permission).
  if (online && keyWorks) {
    const title = "Balance";
    const b = me.balance;
    const usd = Number(b?.balanceUsd);
    if (!b || Number.isNaN(usd)) {
      skipped.push(title);
    } else if (usd < MIN_LAUNCH_USD) {
      add(
        "balance",
        title,
        "problem",
        `Your balance is ${balanceMoney(b.balanceUsd)}, below the $1.00 a new server needs before it starts.`,
        `${shown}/console/billing`
      );
    } else if (
      b.runwayHours !== null &&
      b.runwayHours !== undefined &&
      b.runwayHours < 1
    ) {
      add(
        "balance",
        title,
        "warning",
        `Your balance of ${balanceMoney(b.balanceUsd)} lasts about ${runway(b.runwayHours)} at the current ${rate(b.burnPerHourUsd)} per hour; servers stop when it runs out.`,
        "apidly topup 20 --accept-terms"
      );
    } else if (b.state && b.state !== "ok") {
      add(
        "balance",
        title,
        "warning",
        `Your balance of ${balanceMoney(b.balanceUsd)} is in the "${b.state}" state${b.graceUntil ? ` until ${b.graceUntil}` : ""}.`,
        `${shown}/console/billing`
      );
    } else {
      add(
        "balance",
        title,
        "ok",
        b.runwayHours === null || b.runwayHours === undefined
          ? `Your balance is ${balanceMoney(b.balanceUsd)} and nothing is costing money right now.`
          : `Your balance is ${balanceMoney(b.balanceUsd)}, about ${runway(b.runwayHours)} at the current ${rate(b.burnPerHourUsd)} per hour.`
      );
    }
  }

  // 6. SSH keys: one on the account whose private key is on this computer (file next to the .pub, or the ssh-agent).
  {
    const title = "SSH key";
    const local = await localKeys(ctx);
    const pairs = local.filter((k) => k.hasPrivate);
    const agent = await agentFingerprints(ctx);
    const firstPub = pairs[0]?.pub ?? local[0]?.pub;
    const addCmd = firstPub
      ? `apidly ssh-keys add ${tilde(ctx, firstPub)} --name ${basename(firstPub, ".pub")}`
      : "ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 && apidly ssh-keys add ~/.ssh/id_ed25519.pub --name laptop";
    /** @type {any[] | Error | null} */
    let account = null;
    if (online && keyWorks) {
      account = await client
        .sshKeys({ limit: 200 })
        .then((/** @type {any} */ r) => r.items)
        .catch((/** @type {unknown} */ e) =>
          e instanceof Error ? e : new Error(String(e))
        );
    }
    if (Array.isArray(account)) {
      const usable = new Map(
        pairs.map((k) => [k.fingerprint, tilde(ctx, k.pub.slice(0, -4))])
      );
      for (const fp of agent) {
        if (!usable.has(fp)) {
          usable.set(fp, "the ssh-agent");
        }
      }
      const match = account.find((k) => usable.has(k?.fingerprint));
      const pubOnly = account.find((k) =>
        local.some((l) => !l.hasPrivate && l.fingerprint === k?.fingerprint)
      );
      if (account.length === 0) {
        add(
          "ssh-keys",
          title,
          "problem",
          "Your account has no SSH key, so you cannot log in to new servers over SSH.",
          addCmd
        );
      } else if (match) {
        add(
          "ssh-keys",
          title,
          "ok",
          `Account key "${match.name}" matches ${usable.get(match.fingerprint)} on this computer.`
        );
      } else {
        add(
          "ssh-keys",
          title,
          "problem",
          pubOnly
            ? `Account key "${pubOnly.name}" has its .pub file here but not its private key, so SSH from this computer will be refused.`
            : `None of the ${account.length} SSH key${account.length === 1 ? "" : "s"} on your account has its private key on this computer, so SSH from here will be refused.`,
          addCmd
        );
      }
    } else if (pairs.length || agent.length) {
      add(
        "ssh-keys",
        title,
        "ok",
        `${pairs.length ? `Found ${tilde(ctx, (pairs[0]?.pub ?? "").slice(0, -4))}` : "The ssh-agent holds a key"}${online ? "" : "; --offline does not check it against your account"}.`
      );
    } else {
      add(
        "ssh-keys",
        title,
        "warning",
        "No SSH key pair in ~/.ssh and none in the ssh-agent, so you cannot log in to servers over SSH.",
        addCmd
      );
    }
  }

  // 7. The ssh program.
  {
    const title = "ssh program";
    const r = await ctx
      .captureProcess("ssh", ["-V"])
      .catch(() => /** @type {null} */ (null));
    if (r === null) {
      add(
        "ssh",
        title,
        "problem",
        "The `ssh` program is not installed or not on your PATH, so `apidly ssh` cannot connect.",
        process.platform === "win32"
          ? "Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0"
          : process.platform === "darwin"
            ? "xcode-select --install"
            : "sudo apt install openssh-client"
      );
    } else {
      const v = `${r.stderr}${r.stdout}`.trim().split("\n")[0] ?? "";
      add(
        "ssh",
        title,
        "ok",
        `ssh is installed${v ? ` (${v.split(",")[0]})` : ""}.`
      );
    }
  }

  // 8. Servers: launches waiting for approval, launches that failed recently, servers in trouble.
  /** @type {any[] | null} */
  let running = null;
  if (online && keyWorks) {
    const title = "Servers";
    try {
      const [{ items: servers }, { items: waiting }, { items: failed }] =
        await Promise.all([
          client.servers({}, { limit: 200 }),
          client.deployments({ status: "pending_approval" }, { limit: 20 }),
          client.deployments({ status: "failed" }, { limit: 20 }),
        ]);
      running = servers.filter(
        (/** @type {any} */ s) => s.status === "running"
      );
      const before = findings.length;
      for (const s of servers) {
        if (["error", "suspended"].includes(s.status)) {
          add(
            "servers",
            title,
            "problem",
            `Server ${s.id} (${s.label}) is ${s.status}${s.statusMessage ? `: ${s.statusMessage}` : "."}`,
            `apidly servers events ${s.id}`
          );
        } else if (s.status === "interrupted") {
          add(
            "servers",
            title,
            "warning",
            `Server ${s.id} (${s.label}) was interrupted and is not running.`,
            `apidly start ${s.id}`
          );
        }
      }
      for (const d of waiting) {
        add(
          "servers",
          title,
          "warning",
          `Launch ${d.id} (${d.label}) has waited ${hours(hoursSince(d.createdAt, now))} for an owner or admin to approve it; nothing is charged until then.`,
          `${shown}/console/servers`
        );
      }
      for (const d of failed) {
        const ago = hoursSince(d.createdAt, now);
        if (ago < RECENT_FAIL_HOURS) {
          add(
            "servers",
            title,
            "warning",
            `Launch ${d.id} (${d.label}) failed ${ago === 0 ? "less than an hour" : hours(ago)} ago (${d.reason ?? "no_capacity"}).${IMAGE_FAILURE_NOTE[d.reason ?? ""] ?? ""}`,
            // The template's own image failed: launching it again fails the same way until the image or login is fixed.
            d.reason === "registry_login_failed"
              ? "apidly registries"
              : TEMPLATE_FIX_REASONS.has(d.reason ?? "")
                ? `apidly templates show ${d.templateId}`
                : `apidly deployments again ${d.id}`
          );
        }
      }
      if (findings.length === before) {
        add(
          "servers",
          title,
          "ok",
          servers.length
            ? `None of your ${servers.length} server${servers.length === 1 ? "" : "s"} or recent launches needs you.`
            : "No servers yet, and no launch is waiting or failed."
        );
      }
    } catch (e) {
      add(
        "servers",
        title,
        "warning",
        `Could not list servers and launches: ${e instanceof Error ? e.message : String(e)}`,
        "apidly status"
      );
    }
  }

  // 9. The block `apidly ssh-config --write` keeps in ~/.ssh/config, if it was used.
  {
    const title = "ssh-config block";
    const sshConfig = join(homeOf(ctx), ".ssh", "config");
    const text = await readIfThere(sshConfig);
    const start = text === null ? -1 : text.indexOf(BLOCK_START);
    const end =
      start === -1
        ? -1
        : /** @type {string} */ (text).indexOf(BLOCK_END, start);
    if (start === -1) {
      add(
        "ssh-config",
        title,
        "ok",
        "Not used; `apidly ssh-config --write` would let `ssh ID` reach your servers (optional)."
      );
    } else if (end === -1) {
      add(
        "ssh-config",
        title,
        "warning",
        `The apidly block in ${tilde(ctx, sshConfig)} has no end marker, so a new \`--write\` adds a second block.`,
        `$EDITOR ${tilde(ctx, sshConfig)}`
      );
    } else {
      const inner = /** @type {string} */ (text)
        .slice(start + BLOCK_START.length, end)
        .trim();
      const quoted = /^\s*IdentityFile\s+(.+)$/m.exec(inner)?.[1]?.trim();
      // Written quoted with \" and \\ escapes; the -i flag takes the plain path (shown quoted for the shell).
      const identity =
        quoted?.startsWith('"') && quoted.endsWith('"') && quoted.length > 1
          ? quoted.slice(1, -1).replace(/\\(["\\])/g, "$1")
          : quoted;
      const rewrite = `apidly ssh-config --write${identity ? ` -i ${identity}` : ""}`;
      if (running === null) {
        add(
          "ssh-config",
          title,
          "ok",
          `The apidly block in ${tilde(ctx, sshConfig)} is present${online ? "" : "; --offline does not compare it with your servers"}.`
        );
      } else {
        const want = buildSshConfig(running, identity ? { identity } : {});
        if (want.text.trim() === inner) {
          add(
            "ssh-config",
            title,
            "ok",
            `The apidly block in ${tilde(ctx, sshConfig)} matches your ${want.entries.length} running server${want.entries.length === 1 ? "" : "s"}.`
          );
        } else {
          add(
            "ssh-config",
            title,
            "warning",
            `The apidly block in ${tilde(ctx, sshConfig)} is out of date: it does not match the ${want.entries.length} server${want.entries.length === 1 ? "" : "s"} running now.`,
            rewrite
          );
        }
      }
    }
  }

  // 10. Shell completion (a note: it is optional).
  {
    const title = "Shell completion";
    const home = homeOf(ctx);
    const rcs = [".bashrc", ".bash_profile", ".profile", ".zshrc"].map((f) =>
      join(f === ".zshrc" && ctx.env.ZDOTDIR ? ctx.env.ZDOTDIR : home, f)
    );
    let installed = await exists(
      join(
        ctx.env.XDG_CONFIG_HOME || join(home, ".config"),
        "fish",
        "completions",
        "apidly.fish"
      )
    );
    for (const rc of rcs) {
      if (installed) {
        break;
      }
      installed = /apidly completion/.test((await readIfThere(rc)) ?? "");
    }
    const fix = completionFix(ctx);
    if (installed) {
      add("completion", title, "ok", "Tab completion for apidly is installed.");
    } else if (fix) {
      add(
        "completion",
        title,
        "ok",
        "Tab completion is not installed (optional; it completes commands and flags).",
        fix
      );
    } else {
      add(
        "completion",
        title,
        "ok",
        "Tab completion is not installed (optional; bash, zsh and fish are supported).",
        "apidly completion --help"
      );
    }
  }

  return { findings, skipped };
}

/** @returns {Command} */
export function doctorCommand() {
  return {
    name: "doctor",
    summary:
      "Check your setup (version, config, key, API, balance, SSH, completion) and say how to fix what is wrong",
    usage: ["apidly doctor [--offline] [--json]"],
    anonymous: true,
    options: {
      offline: {
        type: "boolean",
        description:
          "Skip the checks that need the network (version, API, key, balance, account SSH keys, servers)",
      },
    },
    async run(ctx, { values, positionals }) {
      if (positionals.length > 0) {
        throw new UsageError(
          `Unexpected argument: ${positionals[0]}. Run \`apidly doctor --help\`.`
        );
      }
      const { findings, skipped } = await runDoctor(ctx, {
        offline: Boolean(values.offline),
      });
      const problems = findings.filter((f) => f.status === "problem").length;
      const warnings = findings.filter((f) => f.status === "warning").length;
      emit(ctx, findings, () => {
        const w = Math.max(...findings.map((f) => f.title.length));
        const lines = findings.flatMap((f) => [
          `${f.status.padEnd(7)}  ${f.title.padEnd(w)}  ${f.message}`,
          ...(f.fix && f.status !== "ok"
            ? [`${" ".repeat(9 + w + 2)}Fix: ${f.fix}`]
            : f.fix
              ? [`${" ".repeat(9 + w + 2)}Optional: ${f.fix}`]
              : []),
        ]);
        return [
          ...lines,
          "",
          ...(values.offline
            ? [
                "Offline: the version, API, key, balance, account SSH key and server checks were skipped.",
              ]
            : []),
          ...(skipped.length
            ? [`Could not run: ${skipped.join(", ")} (the API did not answer).`]
            : []),
          problems || warnings
            ? `${problems} problem${problems === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}.`
            : "Everything looks good.",
        ].join("\n");
      });
      if (problems > 0) {
        throw new ExitStatus(1);
      }
    },
  };
}
