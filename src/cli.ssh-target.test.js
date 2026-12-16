import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { buildSshConfig } from "./commands-ssh-config.js";
import { assertSafeSshTarget, isSafeSshTarget } from "./helpers.js";

/*
 * Security review 0.1.34, F3: every CLI path that turns the SSH address from an API answer into an ssh or scp command
 * line (or an ssh config file) checks it first with the one shared helper. A host or user starting with "-" would be
 * read by ssh as an option such as `-oProxyCommand=...`, which runs a local command on the customer's computer.
 */

const BAD = [
  { host: "-oProxyCommand=touch /tmp/x", port: 22, user: "root" },
  { host: "203.0.113.5", port: 22, user: "-oProxyCommand=touch /tmp/x" },
  { host: "203.0.113.5 -oX", port: 22, user: "root" },
  { host: "203.0.113.5\n  ProxyCommand touch /tmp/x", port: 22, user: "root" },
  { host: "203.0.113.5", port: "22 -oX", user: "root" },
  { host: "203.0.113.5", port: 0, user: "root" },
  { host: "203.0.113.5", port: 70_000, user: "root" },
  { host: "", port: 22, user: "root" },
  { host: 5, port: 22, user: "root" },
];
const GOOD = { host: "203.0.113.5", port: 40_022, user: "root" };

/** @param {Record<string, any>} routes */
function stub(routes) {
  const fn = vi.fn(async (url, init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const path = u.pathname.replace("/api/v1", "");
    const r = routes[`${method} ${path}`];
    if (!r) {
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: path } }),
        { status: 404 }
      );
    }
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status ?? 200,
    });
  });
  return /** @type {typeof fetch} */ (/** @type {unknown} */ (fn));
}

/** @type {string} */
let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-ssh-"));
});

/** @param {string[]} argv @param {any} deps */
async function run(argv, deps) {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    tty: false,
    sleep: async () => undefined,
    ...deps,
    env: { APIDLY_CONFIG_DIR: dir, APIDLY_API_KEY: "apc_live_test" },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const serverWith = (/** @type {any} */ ssh) => ({
  id: "ins_1",
  status: "running",
  label: "a",
  connection: { ssh },
});

describe("the shared SSH address check", () => {
  it("accepts a plain host, user and port, refuses anything else", () => {
    expect(isSafeSshTarget(GOOD)).toBe(true);
    expect(isSafeSshTarget({ ...GOOD, host: "gpu-1.example.com" })).toBe(true);
    expect(isSafeSshTarget({ ...GOOD, host: "2001:db8::1" })).toBe(true);
    expect(isSafeSshTarget(null)).toBe(false);
    for (const ssh of BAD) {
      expect(isSafeSshTarget(ssh), JSON.stringify(ssh)).toBe(false);
      expect(() => assertSafeSshTarget(ssh, "ssh")).toThrow(
        "SSH address looks wrong"
      );
    }
  });

  for (const [name, argv] of /** @type {[string, string[]][]} */ ([
    ["ssh", ["ssh", "ins_1"]],
    ["ssh --print", ["ssh", "ins_1", "--print"]],
    ["exec", ["exec", "ins_1", "--", "ls"]],
    ["exec --print", ["exec", "ins_1", "--print", "--", "ls"]],
    ["scp", ["scp", "ins_1", ":/workspace/a", "./a"]],
    ["tunnel", ["tunnel", "ins_1", "6006"]],
    ["tunnel --print", ["tunnel", "ins_1", "6006", "--print"]],
  ])) {
    it(`${name}: never runs or prints ssh/scp with an unsafe address from the API`, async () => {
      for (const ssh of BAD) {
        const runProcess = vi.fn(async () => 0);
        const captureProcess = vi.fn(async () => ({
          code: 0,
          stdout: "",
          stderr: "",
        }));
        const r = await run(argv, {
          fetch: stub({
            "GET /servers/ins_1": { body: { server: serverWith(ssh) } },
          }),
          runProcess,
          captureProcess,
        });
        expect(r.code, JSON.stringify(ssh)).not.toBe(0);
        expect(r.err).toContain("SSH address looks wrong");
        expect(r.out).not.toContain("ProxyCommand");
        expect(runProcess).not.toHaveBeenCalled();
        expect(captureProcess).not.toHaveBeenCalled();
      }
    });
  }

  it("scp: an IPv6 address is bracketed in the remote target", async () => {
    const runProcess = vi.fn(async () => 0);
    const r = await run(["scp", "ins_1", "./f", ":/workspace/"], {
      fetch: stub({
        "GET /servers/ins_1": {
          body: { server: serverWith({ ...GOOD, host: "2001:db8::1" }) },
        },
      }),
      runProcess,
    });
    expect(r.code).toBe(0);
    const args = /** @type {string[]} */ (
      /** @type {any} */ (runProcess).mock.calls[0][1]
    );
    expect(args).toContain("root@[2001:db8::1]:/workspace/");
  });

  it("ssh: a plain address still works", async () => {
    const runProcess = vi.fn(async () => 0);
    const r = await run(["ssh", "ins_1"], {
      fetch: stub({
        "GET /servers/ins_1": { body: { server: serverWith(GOOD) } },
      }),
      runProcess,
    });
    expect(r.code).toBe(0);
    expect(runProcess).toHaveBeenCalledWith("ssh", [
      "-p",
      "40022",
      "root@203.0.113.5",
    ]);
  });

  it("tunnel: forwards any port on 127.0.0.1 of this computer, refuses a port that is not one", async () => {
    const runProcess = vi.fn(async () => 0);
    const fetch = stub({
      "GET /servers/ins_1": { body: { server: serverWith(GOOD) } },
    });
    const r = await run(["tunnel", "ins_1", "6006"], { fetch, runProcess });
    expect(r.code).toBe(0);
    expect(r.err).toContain("http://localhost:6006");
    expect(runProcess).toHaveBeenCalledWith("ssh", [
      "-N",
      "-L",
      "127.0.0.1:6006:localhost:6006",
      "-p",
      "40022",
      "root@203.0.113.5",
    ]);
    const printed = await run(
      ["tunnel", "ins_1", "8888", "--local", "9999", "-i", "k", "--json"],
      { fetch, runProcess }
    );
    expect(JSON.parse(printed.out)).toMatchObject({
      port: 8888,
      localPort: 9999,
      address: "http://localhost:9999",
      args: [
        "-N",
        "-L",
        "127.0.0.1:9999:localhost:8888",
        "-p",
        "40022",
        "-i",
        "k",
        "root@203.0.113.5",
      ],
    });
    for (const argv of [
      ["tunnel", "ins_1", "0"],
      ["tunnel", "ins_1", "70000"],
      ["tunnel", "ins_1", "80:x"],
      ["tunnel", "ins_1", "6006", "--local", "99999"],
    ]) {
      const bad = await run(argv, { fetch, runProcess: vi.fn() });
      expect(bad.code, argv.join(" ")).not.toBe(0);
      expect(bad.err).toContain("port from 1 to 65535");
    }
    expect(runProcess).toHaveBeenCalledTimes(1);
  });

  it("ssh-config: a server with an unsafe address is left out of the config", () => {
    const { entries, text } = buildSshConfig([
      serverWith(GOOD),
      ...BAD.map((ssh, i) => ({ ...serverWith(ssh), id: `ins_bad${i}` })),
    ]);
    expect(entries.map((e) => e.id)).toEqual(["ins_1"]);
    expect(text).not.toContain("ProxyCommand");
    expect(text).not.toContain("-o");
  });
});
