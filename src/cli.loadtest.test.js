import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import {
  buildSchedule,
  classifyFailure,
  forecastCost,
  parseDuration,
  percentile,
  plannedBy,
  rateAt,
} from "./commands-loadtest.js";

const endpoint = {
  id: "ep_1",
  name: "llm",
  status: "active",
  minWorkers: 0,
  maxWorkers: 4,
  idleSeconds: 60,
  maxHourlySpendMicros: null,
};

/** A fake API: GET endpoint, presets, proxy and the job queue. @param {string[]} argv @param {{ interactive?: boolean, answer?: string, fail?: boolean, endpoint?: any, hang?: boolean, netError?: boolean, overshoot?: number, presets?: any, interruptAfterTicks?: number }} [o] */
async function run(argv, o = {}) {
  /** @type {{ method: string, path: string, body: any }[]} */
  const calls = [];
  let workers = 0;
  let clock = 0;
  let ticks = 0;
  /** @type {(() => void)[]} */
  const interrupts = [];
  const fetch = /** @type {typeof globalThis.fetch} */ (
    /** @type {unknown} */ (
      vi.fn(async (/** @type {any} */ url, /** @type {any} */ init) => {
        const u = new URL(String(url));
        const path = u.pathname.replace("/api/v1", "");
        const method = init?.method ?? "GET";
        let body = init?.body;
        try {
          body = body ? JSON.parse(body) : undefined;
        } catch {
          // plain text body
        }
        calls.push({ method, path, body });
        const ok = (/** @type {unknown} */ b, status = 200) =>
          new Response(JSON.stringify(b), { status });
        if (path === "/endpoints/ep_1" && method === "GET") {
          workers = Math.min(4, workers + 1);
          return ok({
            endpoint: o.endpoint ?? endpoint,
            workers: Array.from({ length: workers }, (_, i) => ({
              id: `w${i}`,
              ready: true,
            })),
            events: [],
          });
        }
        if (path === "/endpoints/ep_1/presets") {
          return ok(o.presets ?? { presets: [], workerHourlyMicros: "900000" });
        }
        if (path.startsWith("/endpoints/ep_1/proxy/")) {
          if (o.netError) {
            throw new TypeError("fetch failed");
          }
          if (o.hang) {
            return new Promise((_, reject) => {
              init.signal.addEventListener("abort", () =>
                reject(new Error("aborted"))
              );
            });
          }
          return o.fail
            ? ok({ error: { code: "upstream_error", message: "no" } }, 502)
            : new Response("ok", {
                status: 200,
                headers: { "content-type": "text/plain" },
              });
        }
        if (path === "/endpoints/ep_1/jobs" && method === "POST") {
          return ok({ job: { id: "job_1", status: "queued" } }, 201);
        }
        if (path === "/endpoints/ep_1/jobs/job_1") {
          return ok({ job: { id: "job_1", status: "succeeded" } });
        }
        return ok({ error: { code: "not_found", message: path } }, 404);
      })
    )
  );
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const dir = await mkdtemp(join(tmpdir(), "apidly-lt-"));
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: o.interactive ?? false,
    ask: async () => o.answer ?? "y",
    fetch,
    readStdin: async () => "",
    runProcess: async () => 0,
    sleep: async (/** @type {number} */ ms) => {
      clock += ms + (o.overshoot ?? 0);
      ticks++;
      if (o.interruptAfterTicks && ticks === o.interruptAfterTicks) {
        for (const cb of interrupts) {
          cb();
        }
      }
    },
    now: () => clock,
    onInterrupt: (/** @type {() => void} */ cb) => {
      interrupts.push(cb);
      return () => {};
    },
    env: { APIDLY_CONFIG_DIR: dir, APIDLY_API_KEY: "apc_live_test" },
  });
  return { code, out: out.join("\n"), err: err.join("\n"), calls, clock };
}

describe("loadtest helpers", () => {
  it("parses durations and enforces the 15 minute cap", () => {
    expect(parseDuration("60s")).toBe(60);
    expect(parseDuration("5m")).toBe(300);
    expect(parseDuration("15m")).toBe(900);
    expect(parseDuration(undefined)).toBe(60);
    expect(() => parseDuration("16m")).toThrow();
    expect(() => parseDuration("1h")).toThrow();
    expect(() => parseDuration("soon")).toThrow();
  });
  it("ramps up and down, or stays flat", () => {
    expect(rateAt("steady", 10, 60, 0)).toBe(10);
    expect(rateAt("up-down", 10, 60, 30)).toBe(10);
    expect(rateAt("up-down", 10, 60, 15)).toBeCloseTo(5);
    expect(rateAt("up-down", 10, 60, 0)).toBeGreaterThan(0);
  });
  it("takes nearest-rank percentiles", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([1, 2, 3, 4], 95)).toBe(4);
  });
  it("keeps ranks exact where floating point would round up", () => {
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    for (const p of [7, 14, 28, 29, 57, 58]) {
      expect(percentile(hundred, p)).toBe(p);
    }
    expect(percentile(hundred, 99)).toBe(99);
    expect(percentile([5], 99)).toBe(5);
  });
  it("plans the area under the rate curve", () => {
    const steady = buildSchedule("steady", 10, 60);
    expect(plannedBy(steady, 60)).toBeCloseTo(600);
    expect(plannedBy(steady, 30)).toBeCloseTo(300);
    const ud = buildSchedule("up-down", 10, 60);
    expect(plannedBy(ud, 60)).toBeGreaterThan(290);
    expect(plannedBy(ud, 60)).toBeLessThan(320);
    expect(plannedBy(ud, 30)).toBeCloseTo(plannedBy(ud, 60) / 2, 0);
  });
  it("sorts failures into http, timeout, network, job and cancelled", () => {
    expect(classifyFailure({ status: 503 })).toEqual({
      kind: "http_503",
      cls: "http",
    });
    expect(classifyFailure({ code: "timeout" }).cls).toBe("timeout");
    expect(classifyFailure(new TypeError("fetch failed")).cls).toBe("network");
    expect(classifyFailure({ code: "job_failed" })).toEqual({
      kind: "job_failed",
      cls: "job",
    });
    expect(classifyFailure({ code: "cancelled" }).cls).toBe("cancelled");
  });
  it("forecasts the worst case at max workers and honors the spend cap", () => {
    const f = forecastCost({ maxWorkers: 4, idleSeconds: 60 }, 900_000, 60);
    expect(f.worstCaseUsd).toBeCloseTo((4 * 0.9 * 120) / 3600);
    const c = forecastCost(
      { maxWorkers: 4, idleSeconds: 0, maxHourlySpendMicros: "1800000" },
      900_000,
      3600
    );
    expect(c.capped).toBe(true);
    expect(c.worstCaseUsd).toBeCloseTo(1.8);
    expect(forecastCost({ maxWorkers: 2 }, null, 60).worstCaseUsd).toBeNull();
  });
});

describe("endpoints loadtest", () => {
  it("sends the forecast before anything and stops when the user says no", async () => {
    const r = await run(
      ["endpoints", "loadtest", "ep_1", "--duration", "10s"],
      {
        interactive: true,
        answer: "n",
      }
    );
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("Cost forecast (an estimate, worst case)");
    expect(r.err).toContain("4 workers at $0.9000/h");
    expect(r.calls.some((c) => c.path.includes("/proxy/"))).toBe(false);
  });

  it("refuses without --yes when there is no terminal", async () => {
    const r = await run(["endpoints", "loadtest", "ep_1"]);
    expect(r.code).toBe(2);
    expect(r.calls.some((c) => c.path.includes("/proxy/"))).toBe(false);
  });

  it("runs, counts every call and prints the summary with workers over time", async () => {
    const r = await run([
      "endpoints",
      "loadtest",
      "ep_1",
      "--rps",
      "10",
      "--duration",
      "10s",
      "--ramp",
      "steady",
      "--yes",
    ]);
    expect(r.code).toBe(0);
    const proxy = r.calls.filter(
      (c) => c.path === "/endpoints/ep_1/proxy/health"
    );
    expect(proxy.length).toBeGreaterThanOrEqual(99);
    expect(proxy.length).toBeLessThanOrEqual(101);
    expect(r.out).toContain(
      `Done: ${proxy.length} sent of ${proxy.length} planned`
    );
    expect(r.out).toContain("Workers over time");
    expect(r.err).toMatch(
      /t=5s sent=\d+ ok=\d+ err=0 p50=.* p95=.* inflight=\d+ workers=\d+/
    );
  });

  it("prints one JSON document with --json and counts errors", async () => {
    const r = await run(
      [
        "endpoints",
        "loadtest",
        "ep_1",
        "--rps",
        "2",
        "--duration",
        "5s",
        "--ramp",
        "steady",
        "--yes",
        "--json",
      ],
      { fail: true }
    );
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    const doc = JSON.parse(r.out);
    expect(doc.sent).toBe(doc.errors);
    expect(doc.ok).toBe(0);
    expect(doc.forecast.estimate).toBe(true);
    expect(doc.workers.length).toBeGreaterThan(1);
  });

  it("posts the payload file, and --async submits jobs and waits for each", async () => {
    const dir = await mkdtemp(join(tmpdir(), "apidly-lt-p-"));
    const file = join(dir, "p.json");
    await writeFile(file, '{"prompt":"hi"}');
    const sync = await run([
      "endpoints",
      "loadtest",
      "ep_1",
      "--rps",
      "1",
      "--duration",
      "5s",
      "--ramp",
      "steady",
      "--payload",
      file,
      "--path",
      "/v1/run",
      "--yes",
    ]);
    expect(
      sync.calls.find((c) => c.path === "/endpoints/ep_1/proxy/v1/run")?.method
    ).toBe("POST");
    const jobs = await run([
      "endpoints",
      "loadtest",
      "ep_1",
      "--rps",
      "1",
      "--duration",
      "5s",
      "--ramp",
      "steady",
      "--payload",
      file,
      "--path",
      "/run",
      "--async",
      "--yes",
      "--json",
    ]);
    const doc = JSON.parse(jobs.out);
    expect(doc.ok).toBe(doc.sent);
    expect(
      jobs.calls.find((c) => c.path === "/endpoints/ep_1/jobs")?.body
    ).toMatchObject({
      path: "/run",
      input: { prompt: "hi" },
    });
  });

  it("rejects values past the hard caps with exit 2 before any call", async () => {
    for (const bad of [["--rps", "51"], ["--duration", "16m"], ["--async"]]) {
      const r = await run(["endpoints", "loadtest", "ep_1", "--yes", ...bad]);
      expect(r.code, bad.join(" ")).toBe(2);
      expect(
        r.calls.some(
          (c) => c.path.includes("/proxy/") || c.path.endsWith("/jobs")
        )
      ).toBe(false);
    }
  });

  it("does not drift: late ticks send what they owe and the run keeps its length", async () => {
    const r = await run(
      [
        "endpoints",
        "loadtest",
        "ep_1",
        "--rps",
        "10",
        "--duration",
        "10s",
        "--ramp",
        "steady",
        "--yes",
        "--json",
      ],
      { overshoot: 40 }
    );
    const doc = JSON.parse(r.out);
    expect(doc.sent).toBe(100);
    expect(doc.planned).toBe(100);
    expect(doc.achievedRps).toBeGreaterThan(9);
    expect(doc.elapsedSeconds).toBeLessThan(11);
    expect(doc.schemaVersion).toBe(1);
  });

  it("caps requests in flight, counts the skipped and warns about coordinated omission", async () => {
    const r = await run(
      [
        "endpoints",
        "loadtest",
        "ep_1",
        "--rps",
        "10",
        "--duration",
        "5s",
        "--ramp",
        "steady",
        "--max-inflight",
        "3",
        "--timeout",
        "1",
        "--yes",
        "--json",
      ],
      { hang: true }
    );
    const doc = JSON.parse(r.out);
    expect(doc.sent).toBe(3);
    expect(doc.skipped).toBe(47);
    expect(doc.peakInFlight).toBe(3);
    expect(doc.errorKinds).toEqual({ timeout: 3 });
    expect(doc.errorClasses.timeout).toBe(3);
    expect(doc.warnings.join(" ")).toContain("coordinated omission");
    expect(r.calls.filter((c) => c.path.includes("/proxy/")).length).toBe(3);
  });

  it("stops on Ctrl-C, cancels waiting calls, prints the summary and exits 130", async () => {
    const r = await run(
      [
        "endpoints",
        "loadtest",
        "ep_1",
        "--rps",
        "10",
        "--duration",
        "60s",
        "--ramp",
        "steady",
        "--yes",
        "--json",
      ],
      { hang: true, interruptAfterTicks: 40 }
    );
    expect(r.code).toBe(130);
    const doc = JSON.parse(r.out);
    expect(doc.interrupted).toBe(true);
    expect(doc.sent).toBeGreaterThan(5);
    expect(doc.sent).toBeLessThan(15);
    expect(doc.cancelled).toBe(doc.sent);
    expect(doc.errors).toBe(0);
  });

  it("names HTTP failures by status and never retries a call", async () => {
    const r = await run(
      [
        "endpoints",
        "loadtest",
        "ep_1",
        "--rps",
        "2",
        "--duration",
        "5s",
        "--ramp",
        "steady",
        "--yes",
        "--json",
      ],
      { fail: true }
    );
    const doc = JSON.parse(r.out);
    expect(doc.errorKinds).toEqual({ http_502: doc.sent });
    expect(doc.errorClasses.http).toBe(doc.sent);
    expect(r.calls.filter((c) => c.path.includes("/proxy/")).length).toBe(
      doc.sent
    );
  });

  it("tells network failures from HTTP ones", async () => {
    const r = await run(
      [
        "endpoints",
        "loadtest",
        "ep_1",
        "--rps",
        "1",
        "--duration",
        "5s",
        "--ramp",
        "steady",
        "--yes",
        "--json",
      ],
      { netError: true }
    );
    const doc = JSON.parse(r.out);
    expect(doc.errorKinds).toEqual({ network: doc.sent });
    expect(doc.errors).toBe(doc.sent);
  });

  it("makes no call at all without --yes and no terminal, and never prints the key", async () => {
    const r = await run(["endpoints", "loadtest", "ep_1"]);
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
    expect(r.err).toContain("--yes");
    const ok = await run([
      "endpoints",
      "loadtest",
      "ep_1",
      "--duration",
      "5s",
      "--yes",
    ]);
    expect(ok.out + ok.err).not.toContain("apc_live_test");
  });

  it("shows the forecast before asking, in --json mode too", async () => {
    const r = await run(
      ["endpoints", "loadtest", "ep_1", "--duration", "5s", "--json"],
      { interactive: true, answer: "n" }
    );
    expect(r.err).toContain("Cost forecast (an estimate, worst case)");
    expect(r.calls.some((c) => c.path.includes("/proxy/"))).toBe(false);
  });

  it("notes that worker groups can change the worst case", async () => {
    const r = await run(
      ["endpoints", "loadtest", "ep_1", "--duration", "5s", "--yes"],
      {
        presets: { presets: [], workerHourlyMicros: "900000", hasGroups: true },
      }
    );
    expect(r.err).toContain("Worker groups set their own limits");
  });

  it("rejects bad --max-inflight and --timeout with exit 2 before any call", async () => {
    for (const bad of [
      ["--max-inflight", "0"],
      ["--max-inflight", "1001"],
      ["--timeout", "0"],
      ["--timeout", "601"],
      ["--timeout", "x"],
    ]) {
      const r = await run(["endpoints", "loadtest", "ep_1", "--yes", ...bad]);
      expect(r.code, bad.join(" ")).toBe(2);
      expect(r.calls).toHaveLength(0);
    }
  });
});
