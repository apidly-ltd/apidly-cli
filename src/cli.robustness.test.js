import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { main } from "./cli.js";
import { ask } from "./io.js";

async function run(/** @type {string[]} */ argv, /** @type {any} */ deps = {}) {
  const dir = await mkdtemp(join(tmpdir(), "apidly-cli-rob-"));
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    ...deps,
    env: { APIDLY_CONFIG_DIR: dir, APIDLY_API_KEY: "apc_live_test" },
  });
  return { code, out: out.join("\n"), err: err.join("\n"), dir };
}

describe("robustness", () => {
  it("a network failure is machine-readable JSON with code network_error and exit 8", async () => {
    const fetch = async () => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: { code: "ECONNREFUSED" },
      });
    };
    const r = await run(["servers", "--json"], { fetch });
    expect(r.code).toBe(8);
    expect(r.out).toBe("");
    expect(JSON.parse(r.err).error.code).toBe("network_error");
    expect(r.err).not.toContain("    at ");
  });

  it("an API error in --json keeps the API code on stderr and exits 4 for 401", async () => {
    const fetch = async () =>
      new Response(
        JSON.stringify({
          error: { code: "unauthenticated", message: "Bad key" },
        }),
        { status: 401, headers: { "content-type": "application/json" } }
      );
    const r = await run(["servers", "--json"], { fetch });
    expect(r.code).toBe(4);
    expect(JSON.parse(r.err).error.code).toBe("unauthenticated");
    expect(r.out).toBe("");
  });

  it("destroy refuses without a terminal unless --yes is given", async () => {
    const r = await run(["destroy", "srv_1"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("--yes");
  });

  it("the saved config holds the key readable only by the owner", async () => {
    const r = await run(["login", "--key", "apc_live_secret"], {
      fetch: async () =>
        new Response(
          JSON.stringify({ org: { id: "o", name: "Org", slug: "org" } }),
          { status: 200, headers: { "content-type": "application/json" } }
        ),
    });
    expect(r.out + r.err).not.toContain("apc_live_secret");
    const mode = (await stat(join(r.dir, "config.json"))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("Ctrl-C at a hidden prompt rejects with exit code 130", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = new PassThrough();
    const p = ask("key: ", { secret: true, input, output });
    input.write("\x03");
    await expect(p).rejects.toMatchObject({ exitCode: 130 });
  });
});
