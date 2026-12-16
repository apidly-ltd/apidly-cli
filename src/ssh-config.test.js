import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import {
  BLOCK_END,
  BLOCK_START,
  buildSshConfig,
  hostAlias,
  replaceBlock,
} from "./commands-ssh-config.js";

const srv = (
  /** @type {string} */ id,
  /** @type {string} */ label,
  /** @type {any} */ ssh = { host: "203.0.113.7", port: 40_022, user: "root" }
) => ({ id, label, status: "running", connection: ssh ? { ssh } : null });

/** @param {any[]} servers */
async function run(/** @type {string[]} */ argv, servers, home = "") {
  const calls = /** @type {string[]} */ ([]);
  const fetch = vi.fn(async (/** @type {any} */ url) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api/v1", "");
    calls.push(`${path}${u.search}`);
    const one = servers.find((s) => path === `/servers/${s.id}`);
    const body =
      path === "/servers"
        ? { servers, nextCursor: null }
        : one
          ? { server: one }
          : null;
    return new Response(
      JSON.stringify(
        body ?? { error: { code: "not_found", message: "no such server" } }
      ),
      { status: body ? 200 : 404 }
    );
  });
  const dir = await mkdtemp(join(tmpdir(), "apidly-sshcfg-"));
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    tty: false,
    sleep: async () => undefined,
    fetch: /** @type {any} */ (fetch),
    env: {
      APIDLY_CONFIG_DIR: dir,
      APIDLY_API_KEY: "apc_live_test",
      HOME: home || dir,
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n"), calls, dir };
}

describe("ssh-config", () => {
  it("builds Host entries by id, and by label when the label is unique", () => {
    const { entries, text } = buildSshConfig(
      [
        srv("ins_a", "Trainer One"),
        srv("ins_b", "dup"),
        srv("ins_c", "dup"),
        srv("ins_d", "no ssh", null),
      ],
      { identity: "~/.ssh/id_ed25519" }
    );
    expect(entries.map((e) => e.hosts)).toEqual([
      ["ins_a", "trainer-one"],
      ["ins_b"],
      ["ins_c"],
    ]);
    expect(text).toContain(
      'Host ins_a trainer-one\n  HostName 203.0.113.7\n  Port 40022\n  User root\n  IdentityFile "~/.ssh/id_ed25519"'
    );
    expect(hostAlias("  My GPU #1 ")).toBe("my-gpu-1");
  });

  it("replaces only its own block and keeps the rest of the file", () => {
    const mine = "Host work\n  HostName example.org\n";
    const first = replaceBlock(mine, "Host ins_a\n  Port 1");
    expect(first.startsWith(mine)).toBe(true);
    expect(first).toContain(
      `${BLOCK_START}\nHost ins_a\n  Port 1\n${BLOCK_END}\n`
    );
    const second = replaceBlock(`${first}Host after\n`, "Host ins_b\n  Port 2");
    expect(second).not.toContain("ins_a");
    expect(second).toContain("ins_b");
    expect(second.startsWith(mine)).toBe(true);
    expect(second.endsWith("Host after\n")).toBe(true);
    expect(replaceBlock(second, "")).toBe(`${mine}\nHost after\n`);
  });

  it("prints the running servers' entries, or one server's", async () => {
    const all = await run(["ssh-config"], [srv("ins_a", "train")]);
    expect(all.code).toBe(0);
    expect(all.calls[0]).toContain("status=running");
    expect(all.out).toContain("Host ins_a train");
    const json = await run(["ssh-config", "--json"], [srv("ins_a", "train")]);
    expect(JSON.parse(json.out).entries[0].port).toBe(40_022);
    const one = await run(["ssh-config", "ins_a"], [srv("ins_a", "train")]);
    expect(one.calls).toEqual(["/servers/ins_a"]);
    const none = await run(["ssh-config", "ins_d"], [srv("ins_d", "x", null)]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("no SSH address");
  });

  it("--write creates ~/.ssh/config with mode 600 and keeps the user's own entries on a rerun", async () => {
    const first = await run(["ssh-config", "--write"], [srv("ins_a", "train")]);
    expect(first.code).toBe(0);
    const file = join(first.dir, ".ssh", "config");
    expect(await readFile(file, "utf8")).toContain("Host ins_a train");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await writeFile(
      file,
      `Host work\n  HostName example.org\n\n${await readFile(file, "utf8")}`
    );
    const second = await run(
      ["ssh-config", "--write"],
      [srv("ins_b", "eval")],
      first.dir
    );
    expect(second.code).toBe(0);
    const text = await readFile(file, "utf8");
    expect(text).toContain("Host work");
    expect(text).toContain("Host ins_b eval");
    expect(text).not.toContain("ins_a");
    expect((await run(["ssh-config", "--write", "ins_a"], [])).code).not.toBe(
      0
    );
    expect((await run(["ssh-config", "--file", "x"], [])).code).not.toBe(0);
  });
});
