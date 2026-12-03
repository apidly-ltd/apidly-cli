import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";

/*
 * Parity sweep 2026-11-23: `ssh-keys import` (public keys of a code-hosting account), `avoided-machines`, and
 * `usage --by api-key`.
 */

const ED =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const RSA = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7";

/** @param {Record<string, any>} routes */
function stub(routes) {
  const calls = /** @type {{ method: string, url: URL, body: any }[]} */ ([]);
  const fn = vi.fn(async (url, init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url: u,
      body: init?.body ? JSON.parse(init.body) : undefined,
    });
    const key =
      u.host === "github.com" || u.host === "gitlab.com"
        ? `${u.host}${u.pathname}`
        : `${method} ${u.pathname.replace("/api/v1", "")}`;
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
    if (typeof r.text === "string") {
      return new Response(r.text, { status: r.status ?? 200 });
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
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-sweep-"));
});

/** @param {string[]} argv @param {any} [deps] */
async function run(argv, deps = {}) {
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

describe("ssh-keys import", () => {
  it("adds the published keys the account does not have yet", async () => {
    const s = stub({
      "github.com/ada.keys": { text: `${ED}\n${RSA} comment\nnot a key\n\n` },
      "GET /ssh-keys": {
        body: { keys: [{ id: "key_0", publicKey: `${RSA} old@laptop` }] },
      },
      "POST /ssh-keys": (/** @type {any} */ c) => ({
        status: 201,
        body: {
          key: { id: "key_1", name: c.body.name, fingerprint: "SHA256:x" },
        },
      }),
    });
    const r = await run(["ssh-keys", "import", "ada"], { fetch: s.fn });
    expect(r.code).toBe(0);
    const posts = s.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({ name: "ada-github-1", publicKey: ED });
    expect(r.out).toContain("Added ada-github-1");
    expect(r.out).toContain("1 already on your account");
  });

  it("reads GitLab with --site gitlab and refuses bad input", async () => {
    const s = stub({
      "gitlab.com/ada.keys": { text: "" },
      "GET /ssh-keys": { body: { keys: [] } },
    });
    const r = await run(["ssh-keys", "import", "ada", "--site", "gitlab"], {
      fetch: s.fn,
    });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("GitLab publishes no public keys for ada");
    expect(
      (await run(["ssh-keys", "import", "ada", "--site", "x"], { fetch: s.fn }))
        .code
    ).not.toBe(0);
    expect(
      (await run(["ssh-keys", "import", "../etc"], { fetch: s.fn })).code
    ).not.toBe(0);
    const missing = await run(["ssh-keys", "import", "nobody"], {
      fetch: s.fn,
    });
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain("no user called nobody");
  });
});

describe("ssh-keys import edge cases", () => {
  it("counts a key the API calls a duplicate as skipped and goes on", async () => {
    const s = stub({
      "github.com/ada.keys": { text: `${ED}\n${RSA}\n` },
      "GET /ssh-keys": { body: { keys: [] } },
      "POST /ssh-keys": (/** @type {any} */ c) =>
        c.body.publicKey === ED
          ? {
              status: 409,
              body: {
                error: { code: "key_duplicate", message: "already added" },
              },
            }
          : {
              status: 201,
              body: {
                key: {
                  id: "key_2",
                  name: c.body.name,
                  fingerprint: "SHA256:y",
                },
              },
            },
    });
    const r = await run(["ssh-keys", "import", "ada"], { fetch: s.fn });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Added ada-github-2");
    expect(r.out).toContain("1 already on your account");
  });

  it("reads at most 256 KB of the public list", async () => {
    const s = stub({
      "github.com/ada.keys": { text: `${"#".repeat(300 * 1024)}\n${ED}\n` },
      "GET /ssh-keys": { body: { keys: [] } },
    });
    const r = await run(["ssh-keys", "import", "ada"], { fetch: s.fn });
    expect(r.code).toBe(0);
    expect(s.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(r.out).toContain("publishes no public keys");
  });
});

describe("avoided-machines", () => {
  const entry = {
    id: "avh_1",
    serverId: "ins_1",
    serverLabel: "box",
    reason: "slow",
    createdAt: "2026-11-23T10:00:00.000Z",
  };

  it("marks, lists and removes", async () => {
    const s = stub({
      "POST /servers/ins_1/avoid-machine": {
        status: 201,
        body: { avoided: entry, created: true },
      },
      "GET /avoided-machines": { body: { avoided: [entry], max: 100 } },
      "DELETE /avoided-machines/avh_1": {
        body: { deleted: true, avoided: entry },
      },
    });
    const add = await run(
      ["avoided-machines", "add", "ins_1", "--reason", "slow"],
      { fetch: s.fn }
    );
    expect(add.code).toBe(0);
    expect(add.out).toContain("entry avh_1");
    expect(s.calls[0]?.body).toEqual({ reason: "slow" });
    const ls = await run(["avoided-machines"], { fetch: s.fn });
    expect(ls.out).toContain("avh_1");
    expect(ls.out).toContain("ins_1");
    const rm = await run(["avoided-machines", "rm", "avh_1", "--yes"], {
      fetch: s.fn,
    });
    expect(rm.code).toBe(0);
    expect(
      (await run(["avoided-machines", "rm", "avh_1"], { fetch: s.fn })).code
    ).not.toBe(0);
  });
});

describe("usage --by api-key", () => {
  it("asks for groupBy=apiKey and shows the key names", async () => {
    const s = stub({
      "GET /usage": {
        body: {
          from: "2026-11-01T00:00:00.000Z",
          to: "2026-11-24T00:00:00.000Z",
          groupBy: "apiKey",
          rows: [
            {
              key: "key_a",
              label: "ci",
              computeUsd: "1.50",
              storageUsd: "0.00",
              totalUsd: "1.50",
            },
          ],
          nextCursor: null,
          totalUsd: "1.50",
        },
      },
    });
    const r = await run(["usage", "--by", "api-key"], { fetch: s.fn });
    expect(r.code).toBe(0);
    expect(s.calls[0]?.url.searchParams.get("groupBy")).toBe("apiKey");
    expect(r.out).toContain("API KEY");
    expect(r.out).toContain("ci");
  });
});
