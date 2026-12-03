import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";

/*
 * `apidly servers export ID` (GET /servers/{id}/launch-file) and `apidly deploy -f FILE`: the file is a POST /servers
 * body; options on the command line win over it, variables are merged, automation rules ride along. Also
 * `apidly gateway allow` (the inbound IP allowlist of an HTTPS address).
 */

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
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-launch-"));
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

const plan = {
  id: "pln_1",
  slug: "rtx-4090-1x",
  gpuCount: 1,
  gpuModel: "RTX 4090",
  diskGb: 20,
  hourlyPriceUsd: "0.50",
  storageHourlyUsdPerGb: "0.0001",
  availability: "available",
};
const plan2 = { ...plan, id: "pln_2", slug: "rtx-5090-1x" };
const template = {
  id: "tpl_1",
  slug: "pytorch",
  name: "PyTorch",
  launchMode: "jupyter",
  defaultDiskGb: 20,
};
const exported = {
  launchFile: {
    planId: "pln_1",
    templateId: "tpl_1",
    label: "trainer",
    diskGb: 80,
    sshKeyIds: ["ssh_1"],
    env: { EPOCHS: "3" },
    pricing: "interruptible",
    fallbackPlanIds: [],
    allowSelfStop: false,
    webTerminal: false,
    tags: ["team-a"],
    automation: { maxRuntimeHours: 4 },
  },
  sourceServerId: "ins_abc",
  secretsToFill: ["HF_TOKEN"],
  secretRefs: [],
  valuesCopied: true,
  notCopied: ["volume"],
};
const created = {
  status: 201,
  body: {
    deployment: { id: "dep_1", status: "provisioning", label: "trainer" },
    server: { id: "ins_new", status: "provisioning" },
    automation: null,
  },
};

describe("servers export", () => {
  it("writes the launch file and names what must be sent again", async () => {
    const s = stub({ "GET /servers/ins_abc/launch-file": { body: exported } });
    const file = join(dir, "trainer.json");
    const r = await run(["servers", "export", "ins_abc", "-f", file], {
      fetch: s.fn,
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(
      exported.launchFile
    );
    expect(r.out).toContain("HF_TOKEN");
    expect(r.out).toContain("the volume");
  });

  it("prints the file to stdout and the notes to stderr", async () => {
    const s = stub({ "GET /servers/ins_abc/launch-file": { body: exported } });
    const r = await run(["servers", "export", "ins_abc"], { fetch: s.fn });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual(exported.launchFile);
    expect(r.err).toContain("HF_TOKEN");
  });
});

describe("deploy -f", () => {
  const routes = (/** @type {any[]} */ bodies) => ({
    "GET /plans": { body: { plans: [plan, plan2], nextCursor: null } },
    "GET /templates": { body: { templates: [template], nextCursor: null } },
    "POST /servers": (/** @type {any} */ c) => {
      bodies.push(c.body);
      return created;
    },
  });

  it("sends the file as the request, with command-line options winning", async () => {
    const bodies = /** @type {any[]} */ ([]);
    const s = stub(routes(bodies));
    const file = join(dir, "trainer.json");
    await writeFile(file, JSON.stringify(exported.launchFile));
    const r = await run(
      [
        "deploy",
        "-f",
        file,
        "--plan",
        "rtx-5090-1x",
        "--env",
        "HF_TOKEN=abc",
        "--label",
        "second",
        "--yes",
      ],
      { fetch: s.fn }
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(bodies[0]).toMatchObject({
      planId: "pln_2",
      templateId: "tpl_1",
      label: "second",
      diskGb: 80,
      sshKeyIds: ["ssh_1"],
      env: { EPOCHS: "3", HF_TOKEN: "abc" },
      tags: ["team-a"],
      pricing: "interruptible",
      automation: { maxRuntimeHours: 4 },
    });
  });

  it("accepts the whole export answer and --on-demand overrides the file's pricing", async () => {
    const bodies = /** @type {any[]} */ ([]);
    const s = stub(routes(bodies));
    const file = join(dir, "answer.json");
    await writeFile(file, JSON.stringify(exported));
    const r = await run(["deploy", "-f", file, "--on-demand", "--yes"], {
      fetch: s.fn,
    });
    expect(r.code).toBe(0);
    expect(bodies[0].pricing).toBeUndefined();
    expect(bodies[0].label).toBe("trainer");
  });

  it("refuses a file that is not a launch file", async () => {
    const s = stub(routes([]));
    const file = join(dir, "bad.json");
    await writeFile(file, JSON.stringify({ hello: 1 }));
    const r = await run(["deploy", "-f", file, "--yes"], { fetch: s.fn });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("not a launch file");
  });
});

describe("gateway allow", () => {
  const route = (/** @type {string[] | null} */ allowedIps) => ({
    id: "prt_1",
    port: 8000,
    host: "gabc.gw.test",
    url: "https://gabc.gw.test",
    access: "public",
    allowedIps,
    isApp: false,
    domains: [],
  });

  it("sends the blocks and clears them with --clear", async () => {
    const bodies = /** @type {any[]} */ ([]);
    const s = stub({
      "PATCH /servers/ins_abc/gateway/8000": (/** @type {any} */ c) => {
        bodies.push(c.body);
        return { body: route(c.body.allowedIps) };
      },
    });
    const r = await run(
      ["gateway", "allow", "ins_abc", "8000", "203.0.113.0/24", "198.51.100.7"],
      { fetch: s.fn }
    );
    expect(r.code).toBe(0);
    expect(bodies[0]).toEqual({
      allowedIps: ["203.0.113.0/24", "198.51.100.7"],
    });
    expect(r.out).toContain("only from 203.0.113.0/24, 198.51.100.7");
    const cleared = await run(
      ["gateway", "allow", "ins_abc", "8000", "--clear"],
      { fetch: s.fn }
    );
    expect(cleared.code).toBe(0);
    expect(bodies[1]).toEqual({ allowedIps: null });
    expect(cleared.out).toContain("any network");
  });

  it("refuses no blocks without --clear, and blocks with --clear", async () => {
    const s = stub({});
    expect(
      (await run(["gateway", "allow", "ins_abc", "8000"], { fetch: s.fn })).code
    ).not.toBe(0);
    expect(
      (
        await run(
          ["gateway", "allow", "ins_abc", "8000", "10.0.0.0/8", "--clear"],
          { fetch: s.fn }
        )
      ).code
    ).not.toBe(0);
    expect(s.calls).toHaveLength(0);
  });
});

describe("team limit", () => {
  it("sets a limit in dollars and clears it", async () => {
    const bodies = /** @type {any[]} */ ([]);
    const s = stub({
      "PUT /team/members/usr_1/spending-limit": (/** @type {any} */ c) => {
        bodies.push(c.body);
        const cents = c.body.monthlyLimitCents;
        return {
          body: {
            userId: "usr_1",
            spendingLimit: {
              monthlyLimitMicros:
                cents === null ? null : String(cents * 10_000),
              monthlyLimitUsd: cents === null ? null : (cents / 100).toFixed(2),
              monthToDateMicros: "1500000",
              monthToDateUsd: "1.50",
            },
          },
        };
      },
    });
    const r = await run(["team", "limit", "usr_1", "200.50"], { fetch: s.fn });
    expect(r.code).toBe(0);
    expect(bodies[0]).toEqual({ monthlyLimitCents: 20_050 });
    expect(r.out).toContain("limit $200.50 a month, $1.50 used");
    const c = await run(["team", "limit", "usr_1", "--clear"], { fetch: s.fn });
    expect(c.code).toBe(0);
    expect(bodies[1]).toEqual({ monthlyLimitCents: null });
    expect(c.out).toContain("no spending limit");
    expect(
      (await run(["team", "limit", "usr_1"], { fetch: s.fn })).code
    ).not.toBe(0);
    expect(
      (await run(["team", "limit", "usr_1", "abc"], { fetch: s.fn })).code
    ).not.toBe(0);
  });
});
