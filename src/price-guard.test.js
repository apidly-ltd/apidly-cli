import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { main } from "./cli.js";
import { listedPrice, needsOf, priceOf } from "./price-guard.js";

// Nobody pays more than the price a command showed: every command that starts something sends it, a higher price is asked
// about in a terminal (once per rise) and refused in a script, and --expected-price sets the limit in advance.

const plan = {
  id: "pln_1",
  slug: "rtx-4090-1x",
  name: "RTX 4090",
  gpuModel: "RTX 4090",
  gpuCount: 1,
  vramGb: 24,
  diskGb: 20,
  availability: "available",
  hourlyPriceMicros: "900000",
  hourlyPriceUsd: "0.900000",
  interruptibleHourlyPriceMicros: "400000",
  storageHourlyMicrosPerGb: "100",
  storageHourlyUsdPerGb: "0.000100",
  transferPriceMicrosPerGb: "20000",
  variants: [
    [0, 1, "1200000", 5],
    [1, 0, "950000", 5],
    [1, 1, "1000000", 5],
  ],
};
const template = {
  id: "tpl_1",
  slug: "pytorch",
  name: "PyTorch",
  launchMode: "app",
  defaultDiskGb: 100,
};
const server = {
  id: "ins_1",
  label: "a",
  status: "running",
  hourlyPriceMicros: "900000",
  storageHourlyMicros: "10000",
};
const rose = (/** @type {string} */ to) => ({
  status: 409,
  body: {
    error: {
      code: "price_changed",
      message: "The price changed. Review it and try again.",
      currentPrice: { hourlyMicros: to, maxHourlyMicros: to },
    },
  },
});
const started = { status: 201, body: { server, deployment: { id: "dep_2" } } };

/** @type {string} */ let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-price-"));
});

/** @param {Record<string, any>} routes @param {string[]} argv @param {string[]} [answers] a terminal that answers these */
async function run(routes, argv, answers) {
  /** @type {{ path: string, body: any, key: string | null }[]} */
  const calls = [];
  /** @type {Record<string, any>} */
  const all = {
    "GET /plans": { body: { plans: [plan] } },
    "GET /templates": { body: { templates: [template] } },
    "GET /servers/ins_1": { body: { server } },
    "GET /deployments/dep_1": {
      body: { deployment: { ...server, id: "dep_1" } },
    },
    ...routes,
  };
  /** @type {string[]} */ const err = [];
  const code = await main(argv, {
    out: () => undefined,
    err: (s) => err.push(s),
    interactive: answers !== undefined,
    tty: false,
    ask: async (q) => {
      err.push(q);
      return answers?.shift() ?? "n";
    },
    sleep: async () => undefined,
    env: { APIDLY_API_KEY: "apc_live_test", APIDLY_CONFIG_DIR: dir },
    fetch: /** @type {any} */ (
      async (/** @type {any} */ url, /** @type {any} */ init) => {
        const method = init?.method ?? "GET";
        const path = new URL(String(url)).pathname.replace("/api/v1", "");
        const r = all[`${method} ${path}`];
        if (method === "POST") {
          calls.push({
            path,
            body: JSON.parse(init.body),
            key: new Headers(init.headers).get("idempotency-key"),
          });
        }
        const one = Array.isArray(r) ? r.shift() : r;
        return new Response(
          JSON.stringify(
            one?.body ?? { error: { code: "not_found", message: path } }
          ),
          { status: one ? (one.status ?? 200) : 404 }
        );
      }
    ),
  });
  return { calls, code, err: err.join("\n") };
}

describe("listedPrice", () => {
  it("takes the price of the region and hosting asked for, as the API locks it", () => {
    expect(listedPrice(plan, 100)?.total).toBe(910_000n);
    expect(listedPrice(plan, 100, "on_demand", { region: "eu" })?.compute).toBe(
      950_000n
    );
    expect(
      listedPrice(plan, 100, "on_demand", { hosting: "enhanced" })?.compute
    ).toBe(1_000_000n);
    // A template stored before the rename may still say the old name.
    expect(
      listedPrice(plan, 100, "on_demand", { hosting: "datacenter" })?.compute
    ).toBe(1_000_000n);
    expect(listedPrice(plan, 100, "interruptible")?.compute).toBe(400_000n);
    expect(
      listedPrice(
        { ...plan, interruptibleHourlyPriceMicros: null },
        1,
        "interruptible"
      )
    ).toBeNull();
    expect(
      needsOf({ constraints: { hosting: "datacenter" } }, { region: "eu" })
    ).toEqual({ region: "eu", hosting: "datacenter" });
    expect(priceOf({})).toEqual({});
  });
});

describe("deploy", () => {
  const argv = ["deploy", "--plan", "rtx-4090-1x", "--template", "pytorch"];

  it("sends the price it showed and, when it rose, asks again and launches at the new one with the same key", async () => {
    const r = await run(
      { "POST /servers": [rose("950000"), rose("990000"), started] },
      argv,
      ["y", "y", "y"]
    );
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c.body.shownHourlyMicros)).toEqual([
      "910000",
      "950000",
      "990000",
    ]);
    expect(new Set(r.calls.map((c) => c.key)).size).toBe(1);
    expect(r.calls[0]?.body).toMatchObject({
      shownMaxHourlyMicros: "910000",
      shownStorageHourlyMicros: "10000",
      shownTransferMicrosPerGb: "20000",
    });
    expect(r.err).toContain("$0.91 per hour expected, $0.95 per hour now");
  });

  it("starts nothing when the person says no, or in a script, and names the way to agree", async () => {
    const no = await run({ "POST /servers": [rose("950000"), started] }, argv, [
      "y",
      "n",
    ]);
    expect(no.code).not.toBe(0);
    expect(no.calls).toHaveLength(1);
    const script = await run({ "POST /servers": [rose("950000"), started] }, [
      ...argv,
      "--yes",
    ]);
    expect(script.code).not.toBe(0);
    expect(script.calls).toHaveLength(1);
    expect(script.err).toContain("--expected-price 0.950000");
  });

  it("--expected-price is the limit that is sent", async () => {
    const r = await run({ "POST /servers": [started] }, [
      ...argv,
      "--yes",
      "--expected-price",
      "0.95",
    ]);
    expect(r.code).toBe(0);
    expect(r.calls[0]?.body).toMatchObject({
      shownHourlyMicros: "950000",
      shownMaxHourlyMicros: "950000",
    });
  });
});

describe("copies, groups and scheduled launches", () => {
  it.each([
    ["POST /servers/ins_1/clone", ["clone", "ins_1"]],
    ["POST /deployments/dep_1/launch-again", ["deployments", "again", "dep_1"]],
  ])("%s is agreed at the price of what it repeats", async (route, argv) => {
    const r = await run({ [route]: [rose("950000"), started] }, argv);
    expect(r.code).not.toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.body.shownHourlyMicros).toBe("910000");
  });

  it("a scheduled launch carries it to the time it runs; a scheduled stop has none", async () => {
    const at = ["--at", "+3h"];
    const answer = {
      status: 201,
      body: { scheduledAction: { id: "sch_1", runAt: "2026-12-05T00:00:00Z" } },
    };
    const launch = await run({ "POST /scheduled-actions": [answer] }, [
      "schedule",
      "launch",
      "dep_1",
      ...at,
    ]);
    expect(launch.calls[0]?.body.shownHourlyMicros).toBe("910000");
    const stop = await run({ "POST /scheduled-actions": [answer] }, [
      "schedule",
      "stop",
      "ins_1",
      ...at,
    ]);
    expect(stop.calls[0]?.body).not.toHaveProperty("shownHourlyMicros");
  });

  it("a group prints and sends what one server costs", async () => {
    const f = join(dir, "g.json");
    await writeFile(
      f,
      JSON.stringify({
        name: "g",
        planId: "pln_1",
        templateId: "tpl_1",
        diskGb: 100,
        constraints: { region: "eu" },
      })
    );
    const r = await run(
      { "POST /groups": { status: 201, body: { group: { id: "grp_1" } } } },
      ["groups", "create", "-f", f]
    );
    expect(r.calls[0]?.body.shownHourlyMicros).toBe("960000");
    expect(r.err).toContain("One server costs $0.96 per running hour");
  });
});
