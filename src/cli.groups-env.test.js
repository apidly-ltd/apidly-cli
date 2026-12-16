import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";

/*
 * `apidly groups env`: the distributed block of a group as export lines or JSON.
 */

/** @param {Record<string, any>} routes */
function stub(routes) {
  const calls =
    /** @type {{ method: string, url: URL, body: any, auth: string | null }[]} */ ([]);
  const fn = vi.fn(async (url, init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url: u,
      body: init?.body ? JSON.parse(init.body) : undefined,
      auth: new Headers(init?.headers).get("authorization"),
    });
    const key = `${method} ${u.pathname.replace("/api/v1", "")}`;
    let r = routes[key];
    if (typeof r === "function") {
      r = r(calls.at(-1));
    }
    if (!r) {
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: key } }),
        { status: 404 }
      );
    }
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status ?? 200,
    });
  });
  return {
    fn: /** @type {typeof fetch} */ (/** @type {unknown} */ (fn)),
    calls,
  };
}

/** @type {string} */
let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-genv-"));
});

/** @param {string[]} argv @param {any} [deps] @param {Record<string, string>} [env] */
async function run(argv, deps = {}, env = { APIDLY_API_KEY: "apc_live_test" }) {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    tty: false,
    sleep: async () => undefined,
    ...deps,
    env: { APIDLY_CONFIG_DIR: dir, ...env },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const distributed = {
  common: { MASTER_ADDR: "h0", WORLD_SIZE: "2" },
  ready: true,
  note: null,
  nodes: [0, 1].map((rank) => ({
    id: `srv_${rank}`,
    label: `n${rank}`,
    status: "running",
    host: `h${rank}`,
    rank,
    env: { MASTER_ADDR: "h0", NODE_RANK: String(rank) },
  })),
};
const routes = {
  "GET /groups/grp_1": { body: { group: { id: "grp_1" }, distributed } },
};

describe("groups env", () => {
  it("prints export lines per rank", async () => {
    const r = await run(["groups", "env", "grp_1"], { fetch: stub(routes).fn });
    expect(r.code).toBe(0);
    expect(r.out).toContain("# rank 0: n0 (srv_0) h0");
    expect(r.out).toContain("export NODE_RANK=1");
  });
  it("keeps one rank with --node and refuses an unknown one", async () => {
    const one = await run(["groups", "env", "grp_1", "--node", "1"], {
      fetch: stub(routes).fn,
    });
    expect(one.out).toContain("export NODE_RANK=1");
    expect(one.out).not.toContain("NODE_RANK=0");
    const bad = await run(["groups", "env", "grp_1", "--node", "7"], {
      fetch: stub(routes).fn,
    });
    expect(bad.code).not.toBe(0);
  });
  it("emits the block as JSON", async () => {
    const r = await run(["groups", "env", "grp_1", "--json"], {
      fetch: stub(routes).fn,
    });
    expect(JSON.parse(r.out).distributed.nodes).toHaveLength(2);
  });
});
