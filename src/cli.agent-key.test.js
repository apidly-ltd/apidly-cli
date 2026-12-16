import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";

/*
 * `apidly api-keys create --save-profile NAME`: what the agent plugin's setup command runs. The secret goes straight into
 * the saved profile (file mode 600) and is never printed, in text or in --json.
 */
const SECRET = "apc_live_SECRETVALUE";

/** @param {string[]} argv */
async function run(argv) {
  const dir = await mkdtemp(join(tmpdir(), "apidly-cli-agentkey-"));
  /** @type {any[]} */ const bodies = [];
  const fetchFn = vi.fn(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body ?? "null")));
    return new Response(
      JSON.stringify({
        key: {
          id: "k2",
          name: "agent-1",
          scope: "servers",
          expiresAt: "2026-12-22T00:00:00.000Z",
          monthlyLimitMicros: "25000000",
          key: SECRET,
        },
      }),
      { status: 201 }
    );
  });
  /** @type {string[]} */ const out = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: () => undefined,
    interactive: false,
    tty: false,
    sleep: async () => undefined,
    fetch: /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchFn)),
    env: { APIDLY_CONFIG_DIR: dir, APIDLY_API_KEY: "apc_live_full" },
  });
  return { code, out: out.join("\n"), dir, bodies };
}

const base = [
  "api-keys",
  "create",
  "agent-1",
  "--scope",
  "servers",
  "--expires",
  "7d",
  "--monthly-limit",
  "25",
  "--save-profile",
  "agent",
];

describe("api-keys create --save-profile", () => {
  it("saves the secret as a 0600 profile and never prints it", async () => {
    const r = await run(base);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(SECRET);
    expect(r.out).toContain("Saved as profile");
    expect(r.out).toContain("monthly limit 25.000000 USD");
    expect(r.bodies[0]).toMatchObject({
      scope: "servers",
      monthlyLimitCents: 2500,
    });
    const file = join(r.dir, "config.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved.profiles.agent.apiKey).toBe(SECRET);
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
  });

  it("does not print the secret with --json either", async () => {
    const r = await run([...base, "--json"]);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(SECRET);
    expect(JSON.parse(r.out).savedProfile).toBe("agent");
  });

  it("rejects a bad profile name before creating anything", async () => {
    const r = await run([...base.slice(0, -1), "../x"]);
    expect(r.code).not.toBe(0);
    expect(r.bodies).toHaveLength(0);
  });

  it("without the option still prints the key once", async () => {
    const r = await run(base.slice(0, -2));
    expect(r.out).toContain(SECRET);
  });
});

describe("api-keys create --save-profile when the config cannot be written", () => {
  it("revokes the new key and says so, without printing the secret", async () => {
    const { mkdtemp: mk, writeFile: wf } = await import("node:fs/promises");
    const dir = await mk(join(tmpdir(), "apidly-cli-agentkey-bad-"));
    const blocker = join(dir, "file");
    await wf(blocker, "x");
    /** @type {string[]} */ const calls = [];
    const fetchFn = vi.fn(async (url, init) => {
      calls.push(`${init?.method} ${new URL(String(url)).pathname}`);
      return init?.method === "POST"
        ? new Response(
            JSON.stringify({
              key: { id: "k9", name: "a", scope: "servers", key: SECRET },
            }),
            { status: 201 }
          )
        : new Response("{}", { status: 200 });
    });
    /** @type {string[]} */ const err = [];
    /** @type {string[]} */ const out = [];
    const code = await main(
      ["api-keys", "create", "a", "--save-profile", "agent"],
      {
        out: (s) => out.push(s),
        err: (s) => err.push(s),
        interactive: false,
        tty: false,
        sleep: async () => undefined,
        fetch: /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchFn)),
        // A config dir below a regular file cannot be created.
        env: {
          APIDLY_CONFIG_DIR: join(blocker, "sub"),
          APIDLY_API_KEY: "apc_live_full",
        },
      }
    );
    expect(code).not.toBe(0);
    expect(calls.some((c) => c.includes("/api-keys/k9"))).toBe(true);
    expect(err.join("\n")).toContain("was revoked");
    expect((out.join("\n") + err.join("\n")).includes(SECRET)).toBe(false);
  });
});
