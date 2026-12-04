import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { usdToCents } from "./commands-more.js";
import { toYaml } from "./format.js";

/**
 * Fetch stub. A route value may be a function of the call (to answer pages differently) or an array (one entry per call).
 * @param {Record<string, any>} routes
 */
function stub(routes) {
  const calls =
    /** @type {{ method: string, url: URL, body: any, headers: Record<string,string> }[]} */ ([]);
  const counts = /** @type {Record<string, number>} */ ({});
  const fn = vi.fn(async (url, init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const call = {
      method,
      url: u,
      body: init?.body ? JSON.parse(init.body) : undefined,
      headers: init?.headers ?? {},
    };
    calls.push(call);
    const key = `${method} ${u.pathname.replace("/api/v1", "")}`;
    let r = routes[key];
    if (Array.isArray(r)) {
      counts[key] = (counts[key] ?? 0) + 1;
      r = r[Math.min(counts[key] - 1, r.length - 1)];
    }
    if (typeof r === "function") {
      r = r(call);
    }
    if (!r) {
      return new Response(
        JSON.stringify({
          error: { code: "not_found", message: `no route ${key}` },
        }),
        { status: 404 }
      );
    }
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status ?? 200,
      headers: r.headers,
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
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-more-"));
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
    env: {
      APIDLY_CONFIG_DIR: dir,
      APIDLY_API_KEY: "apc_live_test",
      ...(deps.env ?? {}),
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const srv = (/** @type {any} */ o = {}) => ({
  id: "ins_1",
  label: "train",
  status: "running",
  gpuCount: 1,
  gpuModel: "RTX 4090",
  hourlyPriceUsd: "0.940000",
  createdAt: "2026-11-20T10:00:00.000Z",
  connection: {
    ssh: {
      host: "1.2.3.4",
      port: 2222,
      user: "root",
      command: "ssh -p 2222 root@1.2.3.4",
    },
  },
  ...o,
});

describe("pagination", () => {
  it("follows nextCursor with --all and sends cursor + limit", async () => {
    const { fn, calls } = stub({
      "GET /servers": [
        { body: { servers: [srv({ id: "a" })], nextCursor: "c1" } },
        { body: { servers: [srv({ id: "b" })], nextCursor: null } },
      ],
    });
    const r = await run(["servers", "--all", "--json"], { fetch: fn });
    expect(r.code).toBe(0);
    expect(
      JSON.parse(r.out).servers.map((/** @type {any} */ s) => s.id)
    ).toEqual(["a", "b"]);
    expect(calls[0]?.url.searchParams.get("limit")).toBe("200");
    expect(calls[1]?.url.searchParams.get("cursor")).toBe("c1");
  });

  it("stops at --limit and prints the cursor hint on stderr only", async () => {
    const { fn, calls } = stub({
      "GET /servers": {
        body: {
          servers: [srv({ id: "a" }), srv({ id: "b" })],
          nextCursor: "c9",
        },
      },
    });
    const r = await run(["servers", "--limit", "2"], { fetch: fn });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.searchParams.get("limit")).toBe("2");
    expect(r.err).toContain("--cursor c9");
    expect(r.out).not.toContain("c9");
  });

  it("pages credit transfers with --limit and --cursor", async () => {
    const page = {
      transfers: [],
      nextCursor: "ct9",
      available: { paidUsd: "1.00", promoUsd: "0.00", transferableUsd: "1.00" },
      limits: {
        minUsd: "1.00",
        maxUsd: "100.00",
        dailyUsedUsd: "0.00",
        dailyCapUsd: "500.00",
      },
    };
    const { fn, calls } = stub({ "GET /credit-transfers": { body: page } });
    const r = await run(
      ["credit-transfers", "--limit", "10", "--cursor", "ct1"],
      { fetch: fn }
    );
    expect(r.code).toBe(0);
    expect(calls[0]?.url.searchParams.get("limit")).toBe("10");
    expect(calls[0]?.url.searchParams.get("cursor")).toBe("ct1");
    expect(r.err).toContain("--cursor ct9");
    const plain = await run(["credit-transfers"], { fetch: fn });
    expect(plain.code).toBe(0);
    expect(calls[1]?.url.searchParams.has("limit")).toBe(false);
    expect(
      (await run(["credit-transfers", "--limit", "500"], { fetch: fn })).code
    ).not.toBe(0);
  });

  it("rejects --all with --limit and a bad limit", async () => {
    expect(
      (await run(["servers", "--all", "--limit", "3"], { fetch: stub({}).fn }))
        .code
    ).toBe(2);
    expect(
      (await run(["servers", "--limit", "x"], { fetch: stub({}).fn })).code
    ).toBe(2);
  });

  it("keeps the old --all meaning under --include-destroyed", async () => {
    const { fn, calls } = stub({
      "GET /servers": { body: { servers: [], nextCursor: null } },
    });
    await run(["servers", "--include-destroyed"], { fetch: fn });
    expect(calls[0]?.url.searchParams.get("includeDestroyed")).toBe("1");
  });

  it("sends the ledger and invoice filters to the API", async () => {
    const { fn, calls } = stub({
      "GET /ledger": { body: { entries: [], nextCursor: null } },
      "GET /invoices": { body: { invoices: [], nextCursor: null } },
    });
    await run(
      [
        "ledger",
        "--server",
        "ins_1",
        "--from",
        "2026-11-01",
        "--to",
        "2026-12-01",
      ],
      { fetch: fn }
    );
    await run(["invoices", "--kind", "topup", "--from", "2026-11-01"], {
      fetch: fn,
    });
    expect(calls[0]?.url.searchParams.get("serverId")).toBe("ins_1");
    expect(calls[0]?.url.searchParams.get("from")).toBe("2026-11-01");
    expect(calls[0]?.url.searchParams.get("to")).toBe("2026-12-01");
    expect(calls[1]?.url.searchParams.get("kind")).toBe("topup");
    expect(calls[1]?.url.searchParams.get("from")).toBe("2026-11-01");
  });

  it("sends the status, pricing and search filters to the API", async () => {
    const { fn, calls } = stub({
      "GET /servers": { body: { servers: [], nextCursor: null } },
    });
    await run(
      [
        "servers",
        "--status",
        "running,stopped",
        "--pricing",
        "on_demand",
        "--search",
        "train",
      ],
      { fetch: fn }
    );
    const sp = calls[0]?.url.searchParams;
    expect(sp?.get("status")).toBe("running,stopped");
    expect(sp?.get("pricing")).toBe("on_demand");
    expect(sp?.get("q")).toBe("train");
  });
});

describe("endpoints invoke --session and endpoints stop", () => {
  it("sends X-Session-Id only when asked, and posts the stop action", async () => {
    const { fn, calls } = stub({
      "GET /endpoints/ep_1/proxy/v1/models": { body: { data: [] } },
      "POST /endpoints/ep_1/stop": {
        body: { endpoint: { id: "ep_1", name: "llm", status: "stopped" } },
      },
    });
    await run(
      ["endpoints", "invoke", "ep_1", "/v1/models", "--session", "chat-42"],
      {
        fetch: fn,
      }
    );
    await run(["endpoints", "invoke", "ep_1", "/v1/models"], { fetch: fn });
    expect(calls[0]?.headers["x-session-id"]).toBe("chat-42");
    expect(calls[1]?.headers["x-session-id"]).toBeUndefined();
    const r = await run(["endpoints", "stop", "ep_1"], { fetch: fn });
    expect(r.code).toBe(0);
    expect(calls[2]?.method).toBe("POST");
    expect(calls[2]?.url.pathname).toBe("/api/v1/endpoints/ep_1/stop");
  });
});

describe("output formats", () => {
  it("prints yaml", async () => {
    const { fn } = stub({
      "GET /balance": {
        body: {
          balance: { balanceUsd: "1.000000", state: "ok", graceUntil: null },
        },
      },
    });
    const r = await run(["balance", "--output", "yaml"], { fetch: fn });
    expect(r.out).toBe(
      'balance:\n  balanceUsd: "1.000000"\n  state: ok\n  graceUntil: null'
    );
  });
  it("rejects an unknown format", async () => {
    expect(
      (await run(["balance", "-o", "xml"], { fetch: stub({}).fn })).code
    ).toBe(2);
  });
  it("toYaml handles lists, nesting and quoting", () => {
    expect(toYaml({ a: [], b: [{ x: 1, y: "true" }, "s p"], c: {} })).toBe(
      'a: []\nb:\n  - x: 1\n    y: "true"\n  - "s p"\nc: {}'
    );
  });
});

describe("ssh keys and templates", () => {
  it("adds a key from a file, naming it from the comment", async () => {
    const f = join(dir, "id.pub");
    await writeFile(f, "ssh-ed25519 AAAAC3 me@laptop\n");
    const { fn, calls } = stub({
      "POST /ssh-keys": {
        status: 201,
        body: {
          key: { id: "ssh_1", name: "me@laptop", fingerprint: "SHA256:x" },
        },
      },
    });
    const r = await run(["ssh-keys", "add", f], { fetch: fn });
    expect(r.code).toBe(0);
    expect(calls[0]?.body).toEqual({
      name: "me@laptop",
      publicKey: "ssh-ed25519 AAAAC3 me@laptop",
    });
  });
  it("refuses a private key", async () => {
    const f = join(dir, "id");
    await writeFile(f, "-----BEGIN OPENSSH PRIVATE KEY-----\nabc");
    const { fn, calls } = stub({});
    const r = await run(["ssh-keys", "add", f], { fetch: fn });
    expect(r.code).toBe(1);
    expect(calls).toHaveLength(0);
  });
  it("removes a key only with --yes when not a terminal", async () => {
    const { fn, calls } = stub({
      "DELETE /ssh-keys/ssh_1": { body: { deleted: true } },
    });
    expect((await run(["ssh-keys", "rm", "ssh_1"], { fetch: fn })).code).toBe(
      2
    );
    expect(calls).toHaveLength(0);
    expect(
      (await run(["ssh-keys", "rm", "ssh_1", "--yes"], { fetch: fn })).code
    ).toBe(0);
    expect(calls).toHaveLength(1);
  });
  it("creates and updates templates from JSON, and reads stdin", async () => {
    const f = join(dir, "t.json");
    await writeFile(
      f,
      JSON.stringify({ name: "X", image: "a/b", launchMode: "ssh" })
    );
    const { fn, calls } = stub({
      "POST /templates": {
        status: 201,
        body: { template: { id: "tpl_9", slug: "x" } },
      },
      "PATCH /templates/tpl_9": { body: { template: { id: "tpl_9" } } },
      "GET /templates/tpl_9": {
        body: {
          template: {
            id: "tpl_9",
            slug: "x",
            name: "X",
            image: "a/b",
            launchMode: "ssh",
            ports: [{ port: 22 }],
          },
        },
      },
      "DELETE /templates/tpl_9": { body: { deleted: true, hidden: false } },
    });
    expect(
      (await run(["templates", "create", "-f", f], { fetch: fn })).code
    ).toBe(0);
    expect(calls[0]?.body.name).toBe("X");
    const u = await run(["templates", "update", "tpl_9", "-f", "-"], {
      fetch: fn,
      readStdin: async () => '{"name":"Y"}',
    });
    expect(u.code).toBe(0);
    expect(calls[1]?.method).toBe("PATCH");
    expect(calls[1]?.body).toEqual({ name: "Y" });
    expect(
      (await run(["templates", "show", "tpl_9"], { fetch: fn })).out
    ).toContain("a/b:latest");
    expect(
      (await run(["templates", "rm", "tpl_9", "-y"], { fetch: fn })).out
    ).toContain("deleted");
  });
  it("reports invalid JSON input", async () => {
    const f = join(dir, "bad.json");
    await writeFile(f, "{nope");
    expect(
      (await run(["templates", "create", "-f", f], { fetch: stub({}).fn })).err
    ).toContain("not valid JSON");
  });
});

describe("servers, deployments and billing", () => {
  it("renames a server and lists events", async () => {
    const { fn, calls } = stub({
      "PATCH /servers/ins_1": { body: { server: srv({ label: "new" }) } },
      "GET /servers/ins_1/events": {
        body: {
          events: [
            {
              createdAt: "2026-11-20T10:00:00Z",
              type: "running",
              actorType: "system",
              message: "up",
            },
          ],
          nextCursor: null,
        },
      },
    });
    expect(
      (await run(["servers", "rename", "ins_1", "new"], { fetch: fn })).out
    ).toContain('"new"');
    expect(calls[0]?.body).toEqual({ label: "new" });
    expect(
      (await run(["servers", "events", "ins_1"], { fetch: fn })).out
    ).toContain("running");
  });
  it("sends the secure-host acknowledgement only when asked", async () => {
    const { fn, calls } = stub({
      "POST /transfers": { status: 201, body: { transfer: { id: "tr_1" } } },
    });
    await run(["transfers", "backup", "ins_1:/w", "cc_1:b"], { fetch: fn });
    await run(
      [
        "transfers",
        "restore",
        "cc_1:b",
        "ins_1:/w",
        "--acknowledge-insecure-host",
      ],
      { fetch: fn }
    );
    expect(calls[0]?.body).not.toHaveProperty("acknowledgeInsecureHost");
    expect(calls[1]?.body).toMatchObject({
      kind: "restore",
      acknowledgeInsecureHost: true,
    });
  });
  it("schedules a weekly backup with UTC timing and rejects bad flags", async () => {
    const { fn, calls } = stub({
      "POST /transfers/schedules": {
        status: 201,
        body: { schedule: { id: "bks_1", frequency: "weekly" } },
      },
    });
    const ok = await run(
      [
        "transfers",
        "schedule",
        "ins_1:/w",
        "cc_1:b",
        "--frequency",
        "weekly",
        "--weekday",
        "Monday",
        "--hour",
        "2",
        "--ends",
        "2030-01-01T00:00:00Z",
      ],
      { fetch: fn }
    );
    expect(ok.code).toBe(0);
    expect(calls[0]?.body).toMatchObject({
      frequency: "weekly",
      weekday: 1,
      hourUtc: 2,
      endsAt: "2030-01-01T00:00:00.000Z",
    });
    const plain = await run(["transfers", "schedule", "ins_1:/w", "cc_1:b"], {
      fetch: fn,
    });
    expect(plain.code).toBe(0);
    expect(calls[1]?.body).not.toHaveProperty("frequency");
    for (const bad of [
      ["--frequency", "monthly"],
      ["--frequency", "weekly", "--hour", "2"],
      ["--frequency", "weekly", "--weekday", "1"],
      ["--frequency", "daily", "--weekday", "1"],
      ["--hour", "24"],
      ["--ends", "soon"],
    ]) {
      const r = await run(
        ["transfers", "schedule", "ins_1:/w", "cc_1:b", ...bad],
        { fetch: fn }
      );
      expect(r.code, bad.join(" ")).not.toBe(0);
    }
    expect(calls).toHaveLength(2);
  });
  it("restores a backup run onto its own or another server", async () => {
    const { fn, calls } = stub({
      "POST /transfers/tr_1/restore": {
        status: 201,
        body: { transfer: { id: "tr_2", kind: "restore", status: "running" } },
      },
    });
    const a = await run(["transfers", "restore-backup", "tr_1", "--yes"], {
      fetch: fn,
    });
    const b = await run(
      ["transfers", "restore-backup", "tr_1", "--target", "ins_2", "--yes"],
      { fetch: fn }
    );
    expect([a.code, b.code]).toEqual([0, 0]);
    expect(calls[0]?.body).toEqual({});
    expect(calls[1]?.body).toEqual({ instanceId: "ins_2" });
  });
  it("switches the automatic move on and off", async () => {
    const { fn, calls } = stub({
      "PATCH /servers/ins_1": {
        body: { server: srv({ autoExtend: true }) },
      },
    });
    const on = await run(["servers", "auto-extend", "ins_1", "on"], {
      fetch: fn,
    });
    expect(on.out).toContain("automatic move is on");
    expect(calls[0]?.body).toEqual({ autoExtend: true });
    await run(["servers", "auto-extend", "ins_1", "off"], { fetch: fn });
    expect(calls[1]?.body).toEqual({ autoExtend: false });
    expect(
      (await run(["servers", "auto-extend", "ins_1", "maybe"], { fetch: fn }))
        .err
    ).toContain("on or off");
  });
  it("switches keep-on-start-error on and off", async () => {
    const { fn, calls } = stub({
      "PATCH /servers/ins_1": [
        { body: { server: srv({ keepOnStartError: true }) } },
        { body: { server: srv() } },
      ],
    });
    const on = await run(["servers", "keep-on-error", "ins_1", "on"], {
      fetch: fn,
    });
    expect(on.code).toBe(0);
    expect(on.out).toContain("keeps running");
    expect(calls[0]?.body).toEqual({ keepOnStartError: true });
    const off = await run(["servers", "keep-on-error", "ins_1", "off"], {
      fetch: fn,
    });
    expect(off.out).toContain("closes this server again");
    expect(calls[1]?.body).toEqual({ keepOnStartError: false });
    expect(
      (await run(["servers", "keep-on-error", "ins_1"], { fetch: fn })).code
    ).not.toBe(0);
  });
  it("redraws the server list with --watch until stopped, and refuses --watch with --json", async () => {
    const { fn, calls } = stub({
      "GET /servers": {
        body: {
          servers: [{ id: "ins_1", label: "a", status: "running" }],
          nextCursor: null,
        },
      },
    });
    let naps = 0;
    const sleep = async () => {
      naps += 1;
      if (naps === 2) {
        throw new Error("stop watching");
      }
    };
    const res = await run(["servers", "--status", "running", "--watch"], {
      fetch: fn,
      sleep,
    });
    expect(res.code).not.toBe(0);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
    expect(res.out.match(/refreshed every 5 seconds/g)).toHaveLength(2);
    expect(res.out).toContain("ins_1");
    const json = await run(["servers", "--watch", "--json"], { fetch: fn });
    expect(json.code).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it("prices a deploy with --dry-run and creates nothing", async () => {
    const quote = {
      planId: "pln_1",
      templateId: "tpl_1",
      diskGb: 100,
      pricing: "on_demand",
      hourlyPriceUsd: "0.940000",
      storageHourlyUsd: "0.040000",
      totalHourlyUsd: "0.980000",
      consentHourlyUsd: null,
      balanceUsd: "0.000000",
      requiredBalanceUsd: "1.000000",
      blockers: [
        { code: "insufficient_balance", message: "Add credit first." },
      ],
    };
    const { fn, calls } = stub({
      "GET /plans": {
        body: {
          plans: [
            {
              id: "pln_1",
              slug: "rtx-4090-1x",
              gpuCount: 1,
              gpuModel: "RTX 4090",
              diskGb: 50,
              hourlyPriceUsd: "0.940000",
              storageHourlyUsdPerGb: "0.000400",
            },
          ],
          nextCursor: null,
        },
      },
      "GET /templates": {
        body: {
          templates: [
            {
              id: "tpl_1",
              slug: "pytorch",
              name: "PyTorch",
              launchMode: "jupyter",
            },
          ],
          nextCursor: null,
        },
      },
      "GET /organization/defaults": { body: { defaults: { sshKeyIds: [] } } },
      "POST /servers": { body: { dryRun: true, quote } },
    });
    const argv = [
      "deploy",
      "--plan",
      "rtx-4090-1x",
      "--template",
      "pytorch",
      "--disk",
      "100",
      "--dry-run",
    ];
    // No --yes and no terminal: a dry run never asks.
    const res = await run(argv, { fetch: fn });
    expect(res.code).toBe(0);
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url.searchParams.get("dryRun")).toBe("1");
    expect(post?.body).toMatchObject({ planId: "pln_1", diskGb: 100 });
    expect(post?.headers["idempotency-key"]).toBeUndefined();
    expect(res.out).toContain("$0.98");
    expect(res.out).toContain("insufficient_balance");
    expect(res.out).toContain("Nothing was created");
    const json = await run([...argv, "--json"], { fetch: fn });
    expect(JSON.parse(json.out).quote.totalHourlyUsd).toBe("0.980000");
  });
  it("runs one bulk action for many servers and reports each result", async () => {
    const { fn, calls } = stub({
      "POST /servers/bulk": {
        body: {
          action: "stop",
          results: [
            { id: "ins_1", ok: true, status: "stopping" },
            {
              id: "ins_2",
              ok: false,
              error: { code: "invalid_state", message: "Already stopped." },
            },
          ],
          changed: 1,
          failed: 1,
        },
      },
    });
    const res = await run(
      ["servers", "bulk", "stop", "ins_1", "ins_2", "ins_1", "--force"],
      { fetch: fn }
    );
    expect(calls[0]?.body).toEqual({
      action: "stop",
      serverIds: ["ins_1", "ins_2"],
      force: true,
    });
    expect(res.out).toContain("ins_1: stopping.");
    expect(res.out).toContain("ins_2: not changed. Already stopped.");
    expect(res.code).not.toBe(0);
    // An unknown action and a destroy without --yes outside a terminal send nothing.
    expect(
      (await run(["servers", "bulk", "pause", "ins_1"], { fetch: fn })).code
    ).not.toBe(0);
    const destroy = await run(["servers", "bulk", "destroy", "ins_1"], {
      fetch: fn,
    });
    expect(destroy.code).not.toBe(0);
    expect(calls).toHaveLength(1);
  });
  it("keeps stored endpoint variables on update", async () => {
    const { fn, calls } = stub({
      "GET /endpoints/ep_1": {
        body: {
          endpoint: { id: "ep_1", envKeys: ["HF_TOKEN", "MODEL", "MODE"] },
        },
      },
      "PATCH /endpoints/ep_1": {
        body: { endpoint: { id: "ep_1", name: "e" } },
      },
    });
    const named = await run(
      [
        "endpoints",
        "update",
        "ep_1",
        "--env",
        "MODE=fast",
        "--keep-env",
        "HF_TOKEN",
      ],
      { fetch: fn }
    );
    expect(named.code).toBe(0);
    expect(calls[0]?.body).toEqual({
      env: { MODE: "fast" },
      envKeep: ["HF_TOKEN"],
    });
    const others = await run(
      ["endpoints", "update", "ep_1", "--env", "MODE=fast", "--keep-other-env"],
      { fetch: fn }
    );
    expect(others.code).toBe(0);
    const patch = calls.filter((c) => c.method === "PATCH")[1];
    expect(patch?.body.env).toEqual({ MODE: "fast" });
    expect([...(patch?.body.envKeep ?? [])].sort()).toEqual([
      "HF_TOKEN",
      "MODEL",
    ]);
    await run(["endpoints", "update", "ep_1", "--env", "MODE=x"], {
      fetch: fn,
    });
    const plain = calls.filter((c) => c.method === "PATCH")[2];
    expect(plain?.body.envKeep).toBeUndefined();
  });
  it("sends the model cache on endpoint update, off removes it, a bad size sends nothing", async () => {
    const { fn, calls } = stub({
      "PATCH /endpoints/ep_1": {
        body: { endpoint: { id: "ep_1", name: "e" } },
      },
    });
    const on = await run(
      ["endpoints", "update", "ep_1", "--model-cache", "50"],
      { fetch: fn }
    );
    expect(on.code).toBe(0);
    expect(calls[0]?.body).toEqual({
      modelCache: { enabled: true, sizeGb: 50 },
    });
    await run(["endpoints", "update", "ep_1", "--model-cache", "off"], {
      fetch: fn,
    });
    expect(calls[1]?.body).toEqual({ modelCache: { enabled: false } });
    const bad = await run(
      ["endpoints", "update", "ep_1", "--model-cache", "5"],
      { fetch: fn }
    );
    expect(bad.code).not.toBe(0);
    expect(calls).toHaveLength(2);
  });
  it("tags a server, filters the list by tag and deploys with tags", async () => {
    const { fn, calls } = stub({
      "PATCH /servers/ins_1": {
        body: { server: srv({ tags: ["a", "b"] }) },
      },
      "GET /servers": { body: { servers: [], nextCursor: null } },
    });
    const tagged = await run(
      ["servers", "tag", "ins_1", "--add", "A,b", "--remove", "old"],
      { fetch: fn }
    );
    expect(tagged.out).toContain("a, b");
    expect(calls[0]?.body).toEqual({
      addTags: ["a", "b"],
      removeTags: ["old"],
    });
    await run(["servers", "--tag", "team-a", "--tag", "batch"], { fetch: fn });
    expect(calls[1]?.url.search).toContain("tag=team-a%2Cbatch");
    expect(
      (await run(["servers", "tag", "ins_1"], { fetch: fn })).err
    ).toContain("--add");
    expect(
      (
        await run(["servers", "tag", "ins_1", "--add", "bad tag"], {
          fetch: fn,
        })
      ).err
    ).toContain("is not a tag");
  });
  it("shows and cancels deployments", async () => {
    const d = {
      id: "dep_1",
      status: "cancelled",
      label: "x",
      planId: "p",
      templateId: "t",
      diskGb: 50,
      hourlyPriceUsd: "1.000000",
      createdAt: "2026-11-20T10:00:00Z",
    };
    const { fn, calls } = stub({
      "GET /deployments": { body: { deployments: [d], nextCursor: null } },
      "GET /deployments/dep_1": { body: { deployment: d } },
      "POST /deployments/dep_1/cancel": { body: { deployment: d } },
    });
    expect(
      (await run(["deployments", "--status", "failed"], { fetch: fn })).out
    ).toContain("dep_1");
    expect(calls[0]?.url.searchParams.get("status")).toBe("failed");
    expect(
      (await run(["deployments", "show", "dep_1"], { fetch: fn })).out
    ).toContain("cancelled");
    await run(["deployments", "cancel", "dep_1"], { fetch: fn });
    expect(calls.at(-1)?.method).toBe("POST");
  });
  it("shows balance, ledger, invoices and team", async () => {
    const { fn } = stub({
      "GET /balance": {
        body: {
          balance: {
            balanceUsd: "12.500000",
            burnPerHourUsd: "1.000000",
            runwayHours: 12.5,
            monthToDateUsd: "3.000000",
            state: "ok",
            graceUntil: null,
          },
        },
      },
      "GET /ledger": {
        body: {
          entries: [
            {
              createdAt: "2026-11-20T10:00:00Z",
              type: "usage",
              amountUsd: "-1.000000",
              balanceAfterUsd: "11.500000",
              description: "ins_1",
            },
          ],
          nextCursor: null,
        },
      },
      "GET /invoices": {
        body: {
          invoices: [
            {
              id: "inv_1",
              number: "A-1",
              kind: "topup",
              amountCents: 2500,
              currency: "usd",
              status: "paid",
              createdAt: "2026-11-20T10:00:00Z",
              hostedUrl: "https://x",
            },
          ],
          nextCursor: null,
        },
      },
      "GET /team/members": {
        body: {
          members: [
            {
              name: "Ada",
              email: "a@x.io",
              role: "owner",
              joinedAt: "2026-11-01T00:00:00Z",
            },
            // The owner hides addresses from this key: email is null.
            {
              name: "Bo",
              email: null,
              role: "member",
              joinedAt: "2026-11-02T00:00:00Z",
            },
          ],
          nextCursor: null,
        },
      },
      "GET /gpus": {
        body: {
          gpus: [
            {
              gpuModel: "RTX 4090",
              vramGb: 24,
              fromHourlyPriceUsd: "0.940000",
              availability: "available",
              gpuCounts: [1, 2],
              plans: 2,
            },
          ],
          nextCursor: null,
        },
      },
    });
    expect((await run(["balance"], { fetch: fn })).out).toContain("$12.50");
    expect(
      (await run(["ledger", "--type", "usage"], { fetch: fn })).out
    ).toContain("-$1.00");
    expect((await run(["invoices"], { fetch: fn })).out).toContain("25.00 USD");
    const team = (await run(["team"], { fetch: fn })).out;
    expect(team).toContain("Ada");
    expect(team).toMatch(/Bo\s+\(hidden\)\s+member/);
    expect(team).not.toContain("null");
    expect((await run(["gpus"], { fetch: fn })).out).toContain("1,2");
    const bench = stub({
      "GET /benchmarks": {
        body: {
          benchmarks: [
            {
              gpuModel: "RTX 3060",
              gpuCount: 1,
              runs: 2,
              metrics: [{ id: "fp16", median: 24.5 }],
            },
          ],
          nextCursor: null,
        },
      },
    });
    const out = (await run(["benchmarks"], { fetch: bench.fn })).out;
    expect(out).toContain("RTX 3060");
    expect(out).toContain("24.5");
    expect(out).toContain("-");
  });
  it("converts topup amounts and needs --accept-terms", async () => {
    expect(usdToCents("25")).toBe(2500);
    expect(usdToCents("25.5")).toBe(2550);
    expect(() => usdToCents("2.555")).toThrow();
    const { fn, calls } = stub({
      "POST /topups": {
        status: 201,
        body: {
          topup: { amountCents: 2500, checkoutUrl: "https://pay.example/c" },
        },
      },
    });
    expect((await run(["topup", "25"], { fetch: fn })).code).toBe(2);
    expect(calls).toHaveLength(0);
    const r = await run(
      ["topup", "25", "--accept-terms", "--idempotency-key", "k1"],
      { fetch: fn }
    );
    expect(r.out).toContain("https://pay.example/c");
    expect(calls[0]?.body).toEqual({ amountCents: 2500, acceptTerms: true });
    expect(calls[0]?.headers["idempotency-key"]).toBe("k1");
    expect(
      (await run(["topup", "9999", "--accept-terms"], { fetch: fn })).code
    ).toBe(2);
  });
});

describe("idempotency and retry", () => {
  const plan = {
    id: "pln_1",
    slug: "p",
    gpuCount: 1,
    gpuModel: "G",
    hourlyPriceUsd: "1.000000",
    storageHourlyUsdPerGb: "0.0004",
    diskGb: 50,
    availability: "available",
  };
  const tpl = {
    id: "tpl_1",
    slug: "t",
    name: "T",
    launchMode: "app",
    defaultDiskGb: 50,
  };
  const base = {
    "GET /plans": { body: { plans: [plan], nextCursor: null } },
    "GET /templates": { body: { templates: [tpl], nextCursor: null } },
  };
  it("sends a generated Idempotency-Key on deploy, or the given one", async () => {
    const { fn, calls } = stub({
      ...base,
      "POST /servers": {
        status: 201,
        body: { deployment: { id: "d" }, server: srv() },
      },
    });
    await run(["deploy", "--plan", "p", "--template", "t", "--yes"], {
      fetch: fn,
    });
    const key = calls.find((c) => c.method === "POST")?.headers[
      "idempotency-key"
    ];
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    await run(
      [
        "deploy",
        "--plan",
        "p",
        "--template",
        "t",
        "--yes",
        "--idempotency-key",
        "mine",
        "--interruptible",
      ],
      { fetch: fn }
    );
    const last = calls.filter((c) => c.method === "POST").at(-1);
    expect(last?.headers["idempotency-key"]).toBe("mine");
    expect(last?.body.pricing).toBe("interruptible");
  });
  it("retries a 503 with the same key", async () => {
    const { fn, calls } = stub({
      ...base,
      "POST /servers": [
        { status: 503, body: { error: { code: "no_capacity", message: "x" } } },
        { status: 201, body: { deployment: { id: "d" }, server: srv() } },
      ],
    });
    const r = await run(["deploy", "--plan", "p", "--template", "t", "--yes"], {
      fetch: fn,
    });
    expect(r.code).toBe(0);
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[0]?.headers["idempotency-key"]).toBe(
      posts[1]?.headers["idempotency-key"]
    );
  });
});

describe("--wait", () => {
  it("polls until running and keeps stdout clean", async () => {
    const { fn, calls } = stub({
      "POST /servers/ins_1/start": {
        body: { server: srv({ status: "starting" }) },
      },
      "GET /servers/ins_1": [
        { body: { server: srv({ status: "starting" }) } },
        { body: { server: srv({ status: "running" }) } },
      ],
    });
    const sleep = vi.fn(async () => undefined);
    const r = await run(["start", "ins_1", "--wait"], { fetch: fn, sleep });
    expect(r.code).toBe(0);
    expect(r.out).toBe("ins_1: running");
    expect(r.err).toContain("ins_1: starting");
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
  });
  it("fails when the server errors and times out", async () => {
    const bad = stub({
      "POST /servers/ins_1/stop": {
        body: { server: srv({ status: "stopping" }) },
      },
      "GET /servers/ins_1": {
        body: { server: srv({ status: "error", statusMessage: "boom" }) },
      },
    });
    const r = await run(["stop", "ins_1", "--wait"], { fetch: bad.fn });
    expect(r.code).toBe(1);
    expect(r.err).toContain("boom");
    const slow = stub({
      "POST /servers/ins_1/stop": {
        body: { server: srv({ status: "stopping" }) },
      },
      "GET /servers/ins_1": { body: { server: srv({ status: "stopping" }) } },
    });
    const t = await run(["stop", "ins_1", "--wait", "--timeout", "6"], {
      fetch: slow.fn,
    });
    expect(t.err).toContain("Timed out after 6 seconds");
  });
  it("deploy --wait waits for running", async () => {
    const { fn } = stub({
      "GET /plans": {
        body: {
          plans: [
            {
              id: "p1",
              slug: "p",
              gpuCount: 1,
              gpuModel: "G",
              hourlyPriceUsd: "1",
              storageHourlyUsdPerGb: "0",
              diskGb: 50,
              availability: "available",
            },
          ],
        },
      },
      "GET /templates": {
        body: {
          templates: [
            {
              id: "t1",
              slug: "t",
              name: "T",
              launchMode: "app",
              defaultDiskGb: 50,
            },
          ],
        },
      },
      "POST /servers": {
        status: 201,
        body: {
          deployment: { id: "d" },
          server: srv({ status: "provisioning" }),
        },
      },
      "GET /servers/ins_1": { body: { server: srv({ status: "running" }) } },
    });
    const r = await run(
      ["deploy", "--plan", "p", "--template", "t", "-y", "--wait", "--json"],
      { fetch: fn }
    );
    expect(JSON.parse(r.out).server.status).toBe("running");
  });
});

describe("webhooks and groups", () => {
  it("lists, adds, deletes webhooks and shows the secret once", async () => {
    const { fn, calls } = stub({
      "GET /webhooks": {
        body: {
          webhooks: [
            {
              id: "whk_1",
              url: "https://h.io",
              events: ["server.running"],
              active: true,
            },
          ],
          events: ["server.running", "balance.low"],
          max: 5,
        },
      },
      "POST /webhooks": {
        status: 201,
        body: { endpoint: { id: "whk_2" }, secret: "whsec_abc" },
      },
      "DELETE /webhooks/whk_1": { body: { ok: true } },
      "GET /webhooks/whk_1/deliveries": {
        body: {
          deliveries: [
            {
              createdAt: "2026-11-20T10:00:00Z",
              type: "server.running",
              status: "delivered",
              responseCode: 200,
              attempts: 1,
              durationMs: 40,
            },
          ],
        },
      },
    });
    expect((await run(["webhooks"], { fetch: fn })).out).toContain(
      "balance.low"
    );
    const add = await run(
      [
        "webhooks",
        "add",
        "https://h.io",
        "--events",
        "server.running, balance.low",
      ],
      { fetch: fn }
    );
    expect(add.out).toContain("whsec_abc");
    expect(calls[1]?.body).toEqual({
      url: "https://h.io",
      events: ["server.running", "balance.low"],
    });
    expect(
      (await run(["webhooks", "add", "https://h.io"], { fetch: fn })).code
    ).toBe(2);
    // A chat-app webhook: `--format` is sent, a wrong value is a usage error before any call.
    const n = calls.length;
    await run(
      [
        "webhooks",
        "add",
        "https://hooks.slack.com/services/T1/B1/x",
        "--events",
        "server.running",
        "--format",
        "Slack",
      ],
      { fetch: fn }
    );
    expect(calls[n]?.body).toEqual({
      url: "https://hooks.slack.com/services/T1/B1/x",
      events: ["server.running"],
      format: "slack",
    });
    expect(
      (
        await run(
          [
            "webhooks",
            "add",
            "https://h.io",
            "--events",
            "x",
            "--format",
            "irc",
          ],
          { fetch: fn }
        )
      ).code
    ).toBe(2);
    expect(calls.length).toBe(n + 1);
    expect(
      (
        await run(["webhooks", "deliveries", "whk_1", "--limit", "5"], {
          fetch: fn,
        })
      ).out
    ).toContain("delivered");
    expect(calls.at(-1)?.url.searchParams.get("limit")).toBe("5");
    expect(
      (await run(["webhooks", "rm", "whk_1", "--yes"], { fetch: fn })).out
    ).toContain("deleted");
  });
  it("runs the group lifecycle", async () => {
    const g = { id: "grp_1", name: "pool", desiredCount: 2, status: "active" };
    const { fn, calls } = stub({
      "GET /groups": { body: { groups: [g] } },
      "POST /groups": { status: 201, body: { group: g } },
      "GET /groups/grp_1": {
        body: {
          group: g,
          effectiveDesired: 2,
          members: [
            {
              id: "ins_1",
              label: "a",
              status: "running",
              hourlyPriceUsd: "1.000000",
            },
          ],
        },
      },
      "PATCH /groups/grp_1": { body: { group: { ...g, desiredCount: 5 } } },
      "POST /groups/grp_1/pause": {
        body: { group: { ...g, status: "paused" } },
      },
      "POST /groups/grp_1/resume": { body: { group: g } },
      "DELETE /groups/grp_1": { body: { deleted: true } },
    });
    expect((await run(["groups"], { fetch: fn })).out).toContain("pool");
    const f = join(dir, "g.json");
    await writeFile(f, '{"name":"pool"}');
    await run(["groups", "create", "-f", f], { fetch: fn });
    expect(
      (await run(["groups", "show", "grp_1"], { fetch: fn })).out
    ).toContain("ins_1");
    expect(
      (await run(["groups", "scale", "grp_1", "5"], { fetch: fn })).out
    ).toContain("desired 5");
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
      desiredCount: 5,
    });
    expect(
      (await run(["groups", "pause", "grp_1"], { fetch: fn })).out
    ).toContain("paused");
    await run(["groups", "resume", "grp_1"], { fetch: fn });
    expect(
      (await run(["groups", "scale", "grp_1", "-1"], { fetch: fn })).code
    ).toBe(2);
    expect(
      (await run(["groups", "rm", "grp_1", "-y"], { fetch: fn })).out
    ).toContain("deleted");
  });
  it("sends hardware flags as the group's constraints and shows them", async () => {
    const g = {
      id: "grp_1",
      name: "pool",
      desiredCount: 1,
      status: "active",
      diskGb: 50,
      constraints: { cpuFamily: "amd-epyc", staticIp: true },
    };
    const { fn, calls } = stub({
      "GET /plans": { body: { plans: [] } },
      "GET /templates": { body: { templates: [] } },
      "POST /groups": { status: 201, body: { group: g } },
      "PATCH /groups/grp_1": { body: { group: g } },
      "GET /groups/grp_1": {
        body: { group: g, effectiveDesired: 1, members: [] },
      },
    });
    const f = join(dir, "gh.json");
    await writeFile(
      f,
      '{"name":"pool","constraints":{"minRamGb":64,"cpuFamily":"intel-xeon"}}'
    );
    await run(
      ["groups", "create", "-f", f, "--cpu", "amd-epyc", "--min-pcie", "12.5"],
      { fetch: fn }
    );
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({
      name: "pool",
      constraints: {
        minRamGb: 64,
        cpuFamily: "amd-epyc",
        minPcieBandwidthGBps: 12.5,
      },
    });
    await run(["groups", "update", "grp_1", "--static-ip"], { fetch: fn });
    expect(calls.filter((c) => c.method === "PATCH").at(-1)?.body).toEqual({
      constraints: { staticIp: true },
    });
    await run(["groups", "update", "grp_1", "--clear-constraints"], {
      fetch: fn,
    });
    expect(calls.filter((c) => c.method === "PATCH").at(-1)?.body).toEqual({
      constraints: null,
    });
    const n = calls.length;
    expect(
      (
        await run(
          ["groups", "update", "grp_1", "--clear-constraints", "--static-ip"],
          { fetch: fn }
        )
      ).code
    ).toBe(2);
    expect((await run(["groups", "update", "grp_1"], { fetch: fn })).code).toBe(
      2
    );
    expect(
      (await run(["groups", "update", "grp_1", "--cpu", "arm"], { fetch: fn }))
        .code
    ).toBe(2);
    expect(calls.length).toBe(n);
    expect(
      (await run(["groups", "show", "grp_1"], { fetch: fn })).out
    ).toContain("cpuFamily=amd-epyc, staticIp");
  });
});

describe("scp, openapi, config, completion", () => {
  it("builds the scp command for upload and download", async () => {
    const { fn } = stub({ "GET /servers/ins_1": { body: { server: srv() } } });
    const runProcess = vi.fn(async () => 0);
    await run(["scp", "ins_1", "./a.tar", ":/workspace/", "-i", "k"], {
      fetch: fn,
      runProcess,
    });
    expect(runProcess).toHaveBeenLastCalledWith("scp", [
      "-P",
      "2222",
      "-i",
      "k",
      "./a.tar",
      "root@1.2.3.4:/workspace/",
    ]);
    await run(["scp", "ins_1", ":/workspace/out", "./out", "-r"], {
      fetch: fn,
      runProcess,
    });
    expect(runProcess).toHaveBeenLastCalledWith("scp", [
      "-P",
      "2222",
      "-r",
      "root@1.2.3.4:/workspace/out",
      "./out",
    ]);
    expect(
      (await run(["scp", "ins_1", "a", "b"], { fetch: fn, runProcess })).code
    ).toBe(2);
    expect(
      (await run(["scp", "ins_1", ":a", ":b"], { fetch: fn, runProcess })).code
    ).toBe(2);
  });
  it("prints the spec URL without a key", async () => {
    const r = await run(["openapi"], {
      env: { APIDLY_API_KEY: "", APIDLY_API_URL: "https://apidly.com" },
    });
    expect(r.out).toBe("https://apidly.com/api/v1/openapi.json");
  });
  it("gets and sets api-url", async () => {
    const env = { APIDLY_API_KEY: "" };
    expect(
      (
        await run(
          ["config", "set", "api-url", "https://example.test/api/v1/"],
          { env }
        )
      ).code
    ).toBe(0);
    expect(
      JSON.parse(await readFile(join(dir, "config.json"), "utf8")).apiUrl
    ).toBe("https://example.test");
    expect((await run(["config", "get", "api-url"], { env })).out).toBe(
      "https://example.test"
    );
    expect(
      (await run(["config", "set", "api-url", "nope"], { env })).code
    ).toBe(2);
    expect((await run(["config", "set", "color", "x"], { env })).code).toBe(2);
  });
  for (const shell of ["bash", "zsh", "fish"]) {
    it(`prints a ${shell} completion script`, async () => {
      const r = await run(["completion", shell], {
        env: { APIDLY_API_KEY: "" },
      });
      expect(r.code).toBe(0);
      expect(r.out).toContain("apidly");
      expect(r.out).toContain("webhooks");
      expect(r.out).toContain("idempotency-key");
    });
  }
  it("rejects an unknown shell", async () => {
    expect(
      (await run(["completion", "pwsh"], { env: { APIDLY_API_KEY: "" } })).code
    ).toBe(2);
  });
});

describe("notification reminder", () => {
  it("sends runningReminderHours, null for off, and rejects out-of-range values", async () => {
    const { fn, calls } = stub({
      "PUT /notification-preferences": { body: { ok: true } },
      "GET /notification-preferences": {
        body: {
          categories: [],
          runningReminderHours: 12,
          canEditWebhooks: false,
        },
      },
    });
    const r = await run(["notifications", "reminder", "12"], { fetch: fn });
    expect(calls[0]?.body).toEqual({ runningReminderHours: 12 });
    expect(r.out).toContain("after 12 h");
    await run(["notifications", "reminder", "off"], { fetch: fn });
    expect(calls[2]?.body).toEqual({ runningReminderHours: null });
    expect(
      (await run(["notifications", "reminder", "999"], { fetch: fn })).code
    ).toBe(2);
  });
});

describe("exec and secrets", () => {
  const stopped = {
    server: { id: "ins_1", status: "stopped", connection: null },
  };
  const running = {
    server: {
      id: "ins_1",
      status: "running",
      connection: { ssh: { host: "h", port: 2222, user: "root" } },
    },
  };
  it("runs a command on a stopped server through the API", async () => {
    const { fn, calls } = stub({
      "GET /servers/ins_1": { body: stopped },
      "POST /servers/ins_1/exec": {
        body: { output: "hello\n", truncated: false, timedOut: false },
      },
    });
    const r = await run(["exec", "ins_1", "--", "echo", "hello"], {
      fetch: fn,
    });
    expect(r.out).toBe("hello");
    expect(calls[1]?.body).toEqual({ command: "echo hello" });
    expect((await run(["exec", "ins_1"], { fetch: fn })).code).toBe(2);
  });
  it("runs a command on a running server over the local ssh", async () => {
    const { fn, calls } = stub({ "GET /servers/ins_1": { body: running } });
    const runProcess = vi.fn(async () => 0);
    const r = await run(["exec", "ins_1", "-i", "/k", "--", "echo", "a b"], {
      fetch: fn,
      runProcess,
    });
    expect(r.code).toBe(0);
    expect(runProcess).toHaveBeenCalledWith("ssh", [
      "-p",
      "2222",
      "-i",
      "/k",
      "root@h",
      "echo",
      "'a b'",
    ]);
    expect(calls.some((c) => c.url.pathname.endsWith("/exec"))).toBe(false);
  });
  it("passes the ssh exit code through and can print the command", async () => {
    const { fn } = stub({ "GET /servers/ins_1": { body: running } });
    const runProcess = vi.fn(async () => 7);
    const bad = await run(["exec", "ins_1", "--", "false"], {
      fetch: fn,
      runProcess,
    });
    expect(bad.code).toBe(7);
    const p = await run(["exec", "ins_1", "--print", "--", "ls"], {
      fetch: fn,
      runProcess,
    });
    expect(p.out).toContain("ssh -p 2222 root@h ls");
    expect(runProcess).toHaveBeenCalledTimes(1);
  });
  it("captures the output of the ssh run in JSON mode", async () => {
    const { fn } = stub({ "GET /servers/ins_1": { body: running } });
    const captureProcess = vi.fn(async () => ({
      code: 0,
      stdout: "hi\n",
      stderr: "",
    }));
    const r = await run(["exec", "ins_1", "--json", "--", "echo", "hi"], {
      fetch: fn,
      captureProcess,
    });
    expect(JSON.parse(r.out)).toMatchObject({ via: "ssh", output: "hi\n" });
  });
  it("fails when the command timed out", async () => {
    const { fn } = stub({
      "GET /servers/ins_1": { body: stopped },
      "POST /servers/ins_1/exec": {
        body: { output: "", truncated: false, timedOut: true },
      },
    });
    const r = await run(["exec", "ins_1", "--", "sleep", "99"], { fetch: fn });
    expect(r.code).toBe(1);
    expect(r.err).toContain("may still be running");
  });
  it("sets a secret from stdin, never from an argument", async () => {
    const { fn, calls } = stub({
      "PUT /secrets": { body: { name: "HF_TOKEN", created: true } },
    });
    const r = await run(["secrets", "set", "HF_TOKEN"], {
      fetch: fn,
      readStdin: async () => "hf_abc\n",
    });
    expect(r.out).toBe("HF_TOKEN: created.");
    expect(calls[0]?.body).toEqual({ name: "HF_TOKEN", value: "hf_abc" });
    expect(
      (
        await run(["secrets", "set", "A", "value"], {
          fetch: fn,
          readStdin: async () => "x",
        })
      ).code
    ).toBe(2);
    expect(
      (
        await run(["secrets", "set", "A"], {
          fetch: fn,
          readStdin: async () => "",
        })
      ).code
    ).toBe(1);
  });
  it("lists and deletes secrets", async () => {
    const { fn, calls } = stub({
      "GET /secrets": {
        body: {
          secrets: [
            {
              name: "HF_TOKEN",
              last4: "abcd",
              updatedAt: "2026-11-20T10:00:00Z",
            },
          ],
        },
      },
      "DELETE /secrets": { body: { deleted: true } },
    });
    expect((await run(["secrets", "ls"], { fetch: fn })).out).toContain("abcd");
    expect(
      (await run(["secrets", "rm", "HF_TOKEN", "-y"], { fetch: fn })).out
    ).toContain("deleted");
    expect(calls.at(-1)?.url.searchParams.get("name")).toBe("HF_TOKEN");
  });
});

describe("hard reboot, server usage, template history and webhook changes", () => {
  it("reboot --hard calls the hard-reboot route, plain reboot keeps restarting", async () => {
    const { fn, calls } = stub({
      "POST /servers/ins_1/hard-reboot": { body: { server: srv() } },
      "POST /servers/ins_1/restart": { body: { server: srv() } },
    });
    await run(["reboot", "ins_1", "--hard"], { fetch: fn });
    expect(calls.at(-1)?.url.pathname).toBe(
      "/api/v1/servers/ins_1/hard-reboot"
    );
    await run(["reboot", "ins_1"], { fetch: fn });
    expect(calls.at(-1)?.url.pathname).toBe("/api/v1/servers/ins_1/restart");
  });
  it("servers usage passes the range and prints the totals", async () => {
    const { fn, calls } = stub({
      "GET /servers/ins_1/usage": {
        body: {
          usage: [
            {
              kind: "compute",
              periodStart: "2026-11-01T10:00:00.000Z",
              seconds: 3600,
              priceUsd: "0.940000",
            },
          ],
          totals: {
            computeUsd: "0.940000",
            storageUsd: "0.000000",
            transferUsd: "0.020000",
            totalUsd: "0.960000",
          },
        },
      },
    });
    const r = await run(
      [
        "servers",
        "usage",
        "ins_1",
        "--from",
        "2026-11-01",
        "--to",
        "2026-11-02",
      ],
      { fetch: fn }
    );
    expect(calls[0]?.url.searchParams.get("from")).toBe("2026-11-01");
    expect(calls[0]?.url.searchParams.get("to")).toBe("2026-11-02");
    expect(r.out).toContain("2026-11-01 10:00");
    expect(r.out).toContain("data transfer $0.02");
    expect(r.out).toContain("total $0.96");
  });
  it("cost shows the data transfer charge", async () => {
    const { fn } = stub({
      "GET /servers/ins_1/billing": {
        body: {
          billing: {
            computeUsd: "1.000000",
            storageUsd: "0.100000",
            transferUsd: "0.040000",
            totalUsd: "1.140000",
            monthTotalUsd: "1.140000",
          },
        },
      },
    });
    const r = await run(["cost", "ins_1"], { fetch: fn });
    expect(r.out).toContain("Data transfer");
    expect(r.out).toContain("$0.04");
  });
  it("templates restore needs a whole revision number", async () => {
    const { fn, calls } = stub({
      "POST /templates/tpl_1/revisions/2/restore": {
        body: { ok: true, revision: 5 },
      },
    });
    const bad = await run(["templates", "restore", "tpl_1", "x"], {
      fetch: fn,
    });
    expect(bad.code).not.toBe(0);
    expect(calls).toHaveLength(0);
    const good = await run(["templates", "restore", "tpl_1", "2"], {
      fetch: fn,
    });
    expect(good.out).toContain("revision 5");
  });
  it("webhooks update sends only the fields given and refuses an empty change", async () => {
    const { fn, calls } = stub({
      "PATCH /webhooks/wh_1": { body: { webhook: { id: "wh_1" } } },
    });
    const none = await run(["webhooks", "update", "wh_1"], { fetch: fn });
    expect(none.code).not.toBe(0);
    expect(calls).toHaveLength(0);
    await run(
      ["webhooks", "update", "wh_1", "--active", "off", "--events", "a, b"],
      { fetch: fn }
    );
    expect(calls[0]?.method).toBe("PATCH");
    expect(calls[0]?.body).toEqual({ active: false, events: ["a", "b"] });
  });
  it("webhooks rotate-secret prints the secret once", async () => {
    const { fn } = stub({
      "POST /webhooks/wh_1/rotate-secret": {
        body: { endpoint: { id: "wh_1" }, secret: "whsec_new" },
      },
    });
    expect(
      (await run(["webhooks", "rotate-secret", "wh_1"], { fetch: fn })).out
    ).toContain("whsec_new");
  });
});

describe("template filters, one server's usage, balance watch and auto top-up off", () => {
  it("sends the template filters and refuses --own with --builtin", async () => {
    const { fn, calls } = stub({
      "GET /templates": { body: { templates: [], nextCursor: null } },
    });
    const res = await run(
      [
        "templates",
        "--search",
        "llama",
        "--category",
        "llm",
        "--builtin",
        "--vram",
        "24",
      ],
      { fetch: fn }
    );
    expect(res.code).toBe(0);
    const q = calls[0]?.url.searchParams;
    expect(q?.get("q")).toBe("llama");
    expect(q?.get("category")).toBe("llm");
    expect(q?.get("source")).toBe("builtin");
    expect(q?.get("vramGb")).toBe("24");
    expect(
      (await run(["templates", "--own", "--builtin"], { fetch: fn })).code
    ).toBe(2);
    expect((await run(["templates", "--vram", "0"], { fetch: fn })).code).toBe(
      2
    );
    expect(calls).toHaveLength(1);
  });

  it("asks for one server's usage per day", async () => {
    const { fn, calls } = stub({
      "GET /usage": {
        body: {
          from: "2026-11-01T00:00:00.000Z",
          to: "2026-12-01T00:00:00.000Z",
          groupBy: "day",
          serverId: "ins_1",
          rows: [
            {
              key: "2026-11-02",
              computeUsd: "1.000000",
              storageUsd: "0.100000",
              totalUsd: "1.100000",
            },
          ],
          nextCursor: null,
          totalUsd: "1.100000",
        },
      },
    });
    const res = await run(["usage", "--server", "ins_1", "--by-day"], {
      fetch: fn,
    });
    expect(res.code).toBe(0);
    expect(calls[0]?.url.searchParams.get("serverId")).toBe("ins_1");
    expect(calls[0]?.url.searchParams.get("groupBy")).toBe("day");
    expect(res.out).toContain("2026-11-02");
  });

  it("exits 3 when the balance is below --below, 0 when it is not, and watches until it falls", async () => {
    const bal = (/** @type {string} */ usd) => ({
      body: {
        balance: {
          balanceUsd: usd,
          burnPerHourUsd: "1.000000",
          runwayHours: 5,
          monthToDateUsd: "0",
          state: "ok",
          graceUntil: null,
        },
      },
    });
    const low = stub({ "GET /balance": bal("4.500000") });
    expect(
      (await run(["balance", "--below", "5"], { fetch: low.fn })).code
    ).toBe(3);
    const fine = stub({ "GET /balance": bal("50.000000") });
    const ok = await run(["balance", "--below", "5", "--json"], {
      fetch: fine.fn,
    });
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out).below).toBe(false);

    const falling = stub({
      "GET /balance": [bal("9.000000"), bal("7.000000"), bal("4.000000")],
    });
    /** @type {number[]} */
    const naps = [];
    const res = await run(
      ["balance", "--watch", "--interval", "30", "--below", "5"],
      {
        fetch: falling.fn,
        sleep: async (/** @type {number} */ ms) => {
          naps.push(ms);
        },
      }
    );
    expect(res.code).toBe(3);
    expect(falling.calls).toHaveLength(3);
    expect(naps).toEqual([30_000, 30_000]);
    expect(
      (await run(["balance", "--interval", "30"], { fetch: fine.fn })).code
    ).toBe(2);
    expect(
      (await run(["balance", "--watch", "--interval", "5"], { fetch: fine.fn }))
        .code
    ).toBe(2);
  });

  it("turns auto top-up off and never on", async () => {
    const { fn, calls } = stub({
      "PATCH /billing/auto-topup": {
        body: {
          autoTopup: {
            enabled: false,
            thresholdMicros: "5000000",
            thresholdUsd: "5.000000",
            amountCents: 2000,
          },
        },
      },
    });
    const res = await run(["billing", "auto-topup", "off", "--yes"], {
      fetch: fn,
    });
    expect(res.code).toBe(0);
    expect(res.out).toContain("Auto top-up is off");
    expect(calls[0]?.method).toBe("PATCH");
    expect(calls[0]?.body).toEqual({ enabled: false });
    const on = await run(["billing", "auto-topup", "on", "--yes"], {
      fetch: fn,
    });
    expect(on.code).toBe(2);
    expect(on.err).toContain("console");
    expect(calls).toHaveLength(1);
  });
});
