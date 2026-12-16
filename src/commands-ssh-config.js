import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { CliError } from "./errors.js";
import { api, emit, expandHome, isSafeSshTarget } from "./helpers.js";

/*
 * `apidly ssh-config`: Host entries for running servers, so `ssh ins_abc`, `scp`, `rsync` and editors that read
 * ~/.ssh/config reach them without copying a host and port. Printed by default; `--write` keeps them in a marked block
 * of the config file and replaces only that block on the next run.
 */

/** @typedef {import("./helpers.js").Command} Command */

export const BLOCK_START =
  "# >>> apidly servers (written by `apidly ssh-config --write`; edits inside are replaced) >>>";
export const BLOCK_END = "# <<< apidly servers <<<";

/** A label as an ssh Host alias: lower case letters, digits, dots, dashes and underscores. @param {string} label */
export function hostAlias(label) {
  return String(label ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/**
 * The Host entries for servers that answer SSH. Each is reachable by its id, and by its label when no other server in
 * the list has the same one.
 * @param {any[]} servers @param {{ identity?: string }} [o]
 * @returns {{ entries: { id: string, hosts: string[], hostName: string, port: number, user: string }[], text: string }}
 */
export function buildSshConfig(servers, o = {}) {
  // An address that is not a plain host, user and port is left out: it would become ssh options or extra config lines.
  const withSsh = servers.filter((s) =>
    isSafeSshTarget({
      ...s?.connection?.ssh,
      user: s?.connection?.ssh?.user ?? "root",
    })
  );
  /** @type {Map<string, number>} */
  const seen = new Map();
  for (const s of withSsh) {
    const a = hostAlias(s.label);
    seen.set(a, (seen.get(a) ?? 0) + 1);
  }
  const ids = new Set(withSsh.map((s) => s.id));
  const entries = withSsh.map((s) => {
    const alias = hostAlias(s.label);
    const ssh = s.connection.ssh;
    return {
      id: s.id,
      hosts:
        alias && seen.get(alias) === 1 && !ids.has(alias)
          ? [s.id, alias]
          : [s.id],
      hostName: String(ssh.host),
      port: Number(ssh.port),
      user: String(ssh.user ?? "root"),
    };
  });
  const text = entries
    .map((e) =>
      [
        `Host ${e.hosts.join(" ")}`,
        `  HostName ${e.hostName}`,
        `  Port ${e.port}`,
        `  User ${e.user}`,
        ...(o.identity ? [`  IdentityFile ${sshQuote(o.identity)}`] : []),
        // A server that is recreated or moves to other hardware gets a new host key; accept a first one, refuse a change.
        "  StrictHostKeyChecking accept-new",
        "  ServerAliveInterval 60",
      ].join("\n")
    )
    .join("\n\n");
  return { entries, text };
}

/**
 * The config file with the marked block replaced by `block` (added at the end when there is none; removed when `block`
 * is empty). Everything outside the markers is kept as it was.
 * @param {string} current @param {string} block
 */
export function replaceBlock(current, block) {
  const start = current.indexOf(BLOCK_START);
  const end = start === -1 ? -1 : current.indexOf(BLOCK_END, start);
  const inner = block ? `${BLOCK_START}\n${block}\n${BLOCK_END}\n` : "";
  if (start === -1 || end === -1) {
    if (!inner) {
      return current;
    }
    const sep =
      current === "" || current.endsWith("\n\n")
        ? ""
        : current.endsWith("\n")
          ? "\n"
          : "\n\n";
    return `${current}${sep}${inner}`;
  }
  let after = current.slice(end + BLOCK_END.length);
  if (after.startsWith("\n")) {
    after = after.slice(1);
  }
  return `${current.slice(0, start)}${inner}${after}`;
}

/** @returns {Command} */
export function sshConfigCommand() {
  return {
    name: "ssh-config",
    summary:
      "Print SSH config entries for your running servers, or keep them in ~/.ssh/config (then `ssh ID` just works)",
    usage: [
      "apidly ssh-config [ID...] [-i KEYFILE]",
      "apidly ssh-config --write [--file PATH] [-i KEYFILE]",
    ],
    options: {
      identity: {
        type: "string",
        short: "i",
        description: "Private key file to add as IdentityFile",
      },
      write: {
        type: "boolean",
        description:
          "Keep the entries in a marked block of the SSH config file; a later run replaces only that block",
      },
      file: {
        type: "string",
        description: "--write: config file to update (default ~/.ssh/config)",
      },
    },
    async run(ctx, { values, positionals }) {
      if (values.file && !values.write) {
        throw new CliError("--file needs --write.");
      }
      if (values.write && positionals.length > 0) {
        throw new CliError(
          "--write keeps every running server in the block; leave out the IDs."
        );
      }
      const client = api(ctx);
      const servers =
        positionals.length > 0
          ? await Promise.all(
              positionals.map(async (sid) => (await client.server(sid)).server)
            )
          : (await client.servers({ status: "running" })).items;
      const without = servers.filter((s) => !s?.connection?.ssh?.host);
      if (positionals.length > 0 && without.length > 0) {
        throw new CliError(
          `${without.map((s) => s.id).join(", ")}: no SSH address (the server is not running, or its template has no SSH).`
        );
      }
      const { entries, text } = buildSshConfig(servers, {
        ...(values.identity ? { identity: values.identity } : {}),
      });
      if (!values.write) {
        return emit(ctx, { entries, config: text }, () =>
          entries.length
            ? text
            : "No running server answers SSH. Start one, then run this again."
        );
      }
      const file = expandHome(ctx, values.file ?? "~/.ssh/config");
      let current = "";
      try {
        current = await readFile(file, "utf8");
      } catch (e) {
        if (/** @type {any} */ (e)?.code !== "ENOENT") {
          throw e;
        }
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      }
      await writeFile(file, replaceBlock(current, text), { mode: 0o600 });
      return emit(ctx, { file, entries }, () =>
        entries.length
          ? `Wrote ${entries.length} server${entries.length === 1 ? "" : "s"} to ${file}. Connect with \`ssh ${entries[0]?.hosts.at(-1)}\`.\nRun this again after starting or stopping servers.`
          : `No running server answers SSH; removed the apidly block from ${file}.`
      );
    },
  };
}

/** An ssh_config value, quoted (inner quotes and backslashes escaped) so a path with spaces stays one value. @param {string} v */
export function sshQuote(v) {
  return `"${String(v).replace(/[\\"]/g, "\\$&")}"`;
}
