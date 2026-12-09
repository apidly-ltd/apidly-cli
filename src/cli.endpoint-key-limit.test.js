import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";

/*
 * An endpoint whose API key reached its monthly limit starts no new workers (r52). `apidly endpoints` and
 * `apidly endpoints show` say so in plain words and point at the spending-limits docs.
 */

const ep = (/** @type {Record<string, any>} */ over) => ({
  id: "ep_1",
  name: "llm",
  status: "active",
  pausedReason: null,
  minWorkers: 0,
  maxWorkers: 2,
  url: "https://apidly.com/e/ep_1/proxy",
  ...over,
});

/** @param {Record<string, any>} routes @param {string[]} argv */
async function run(routes, argv) {
  const dir = await mkdtemp(join(tmpdir(), "apidly-cli-keylimit-"));
  const fetchFn = vi.fn(async (url, init) => {
    const u = new URL(String(url));
    const body =
      routes[`${init?.method ?? "GET"} ${u.pathname.replace("/api/v1", "")}`];
    return new Response(JSON.stringify(body ?? {}), {
      status: body ? 200 : 404,
    });
  });
  /** @type {string[]} */ const out = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: () => undefined,
    interactive: false,
    tty: false,
    sleep: async () => undefined,
    fetch: /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchFn)),
    env: { APIDLY_CONFIG_DIR: dir, APIDLY_API_KEY: "apc_live_test" },
  });
  return { code, out: out.join("\n") };
}

describe("apidly endpoints and a key limit", () => {
  it("marks the limited endpoint in the list and explains it under the table", async () => {
    const r = await run(
      {
        "GET /endpoints": {
          endpoints: [
            ep({ keyLimit: { keyId: "key_1", reached: true } }),
            ep({
              id: "ep_2",
              name: "other",
              keyLimit: { keyId: "k", reached: false },
            }),
          ],
        },
      },
      ["endpoints"]
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain("active (key limit reached)");
    expect(r.out).toContain("no new workers");
    expect(r.out).toContain("https://apidly.com/docs/spending-limits");
    expect(r.out.match(/key limit reached/g)).toHaveLength(1);
  });

  it("adds nothing when no key limit is reached", async () => {
    const r = await run(
      { "GET /endpoints": { endpoints: [ep({ keyLimit: null })] } },
      ["endpoints"]
    );
    expect(r.out).not.toContain("key limit");
    expect(r.out).not.toContain("spending-limits");
  });

  it("says it on the show line too", async () => {
    const r = await run(
      {
        "GET /endpoints/ep_1": {
          endpoint: ep({ keyLimit: { keyId: "key_1", reached: true } }),
          workers: [],
          events: [],
        },
      },
      ["endpoints", "show", "ep_1"]
    );
    expect(r.out).toContain(
      "no new workers: its API key reached its monthly limit"
    );
  });
});
