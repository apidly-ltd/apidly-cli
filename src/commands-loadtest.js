import { CliError, ExitStatus, UsageError } from "./errors.js";
import { confirm, emit, readText } from "./helpers.js";

/** Hard caps of `endpoints loadtest`: a typo cannot run up a bill or hammer an endpoint for hours. */
export const LOADTEST_MAX_RPS = 50;
export const LOADTEST_MAX_SECONDS = 900;
/** Requests in flight at once; past this the tester stops adding more and counts them as skipped (`--max-inflight`). */
export const LOADTEST_DEFAULT_IN_FLIGHT = 200;
export const LOADTEST_MAX_IN_FLIGHT = 1000;
/** One request waits at most this long for its answer (`--timeout`, seconds). */
export const LOADTEST_DEFAULT_TIMEOUT = 30;
export const LOADTEST_MAX_TIMEOUT = 600;
const TICK_MS = 25;
const SCHEDULE_STEP = 0.1;
const REPORT_EVERY_MS = 5000;
const TERMINAL_JOB = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "expired",
  "cancelled",
]);

/** `60`, `60s`, `5m` or `1h` as seconds. @param {string | undefined} v @param {number} fallback */
export function parseDuration(v, fallback = 60) {
  if (v === undefined) {
    return fallback;
  }
  const m = /^(\d{1,6})(s|m|h)?$/.exec(String(v).trim());
  if (!m) {
    throw new UsageError("--duration must look like 60s, 5m or 90.");
  }
  const secs = Number(m[1]) * (m[2] === "h" ? 3600 : m[2] === "m" ? 60 : 1);
  if (secs < 5 || secs > LOADTEST_MAX_SECONDS) {
    throw new UsageError(
      `--duration must be 5 seconds to ${LOADTEST_MAX_SECONDS / 60} minutes.`
    );
  }
  return secs;
}

/** Wanted requests per second `t` seconds into a run: flat, or up to `rps` at the middle and back down. @param {string} ramp @param {number} rps @param {number} durationSeconds @param {number} t */
export function rateAt(ramp, rps, durationSeconds, t) {
  if (ramp === "steady") {
    return rps;
  }
  const x = Math.min(1, Math.max(0, t / durationSeconds));
  const tri = 1 - Math.abs(2 * x - 1);
  return Math.max(rps * 0.1, rps * tri);
}

/**
 * Requests planned by `t` seconds into the run: the area under the rate curve, in steps of 0.1 s. The sender compares it
 * with what it has issued, so the schedule follows the clock and never drifts (an open model: arrivals do not wait for
 * answers). @param {"up-down" | "steady"} ramp @param {number} rps @param {number} seconds
 */
export function buildSchedule(ramp, rps, seconds) {
  const n = Math.round(seconds / SCHEDULE_STEP);
  const cum = new Float64Array(n + 1);
  for (let i = 1; i <= n; i++) {
    const mid = (i - 0.5) * SCHEDULE_STEP;
    cum[i] =
      (cum[i - 1] ?? 0) + rateAt(ramp, rps, seconds, mid) * SCHEDULE_STEP;
  }
  return cum;
}

/** Cumulative planned requests at `t` seconds, interpolated. @param {Float64Array} cum @param {number} t */
export function plannedBy(cum, t) {
  const last = cum.length - 1;
  const x = Math.min(last, Math.max(0, t / SCHEDULE_STEP));
  const i = Math.floor(x);
  const a = cum[i] ?? 0;
  const b = cum[Math.min(last, i + 1)] ?? a;
  return a + (b - a) * (x - i);
}

/**
 * Sorts one failure into a stable kind: `http_503` (the server answered), `timeout`, `network` (no answer: refused,
 * reset, DNS), `cancelled` (Ctrl-C) or `job_failed` and the like (--async). @param {unknown} e
 * @returns {{ kind: string, cls: "http" | "timeout" | "network" | "cancelled" | "job" }}
 */
export function classifyFailure(e) {
  const x = /** @type {any} */ (e);
  if (x?.code === "cancelled" || x?.name === "AbortError") {
    return { kind: "cancelled", cls: "cancelled" };
  }
  if (x?.code === "timeout" || x?.name === "RequestTimeoutError") {
    return { kind: "timeout", cls: "timeout" };
  }
  if (typeof x?.code === "string" && x.code.startsWith("job_")) {
    return { kind: x.code, cls: "job" };
  }
  if (typeof x?.status === "number") {
    return { kind: `http_${x.status}`, cls: "http" };
  }
  return { kind: "network", cls: "network" };
}

/** Nearest-rank percentile of an ascending list; null when empty. @param {number[]} sorted @param {number} p */
export function percentile(sorted, p) {
  if (sorted.length === 0) {
    return null;
  }
  // The epsilon keeps 7% of 100 at rank 7: 0.07 * 100 is 7.000000000000001 in floating point.
  const i = Math.min(
    sorted.length - 1,
    Math.ceil((p * sorted.length) / 100 - 1e-9) - 1
  );
  return sorted[Math.max(0, i)] ?? null;
}

/**
 * Worst-case cost of the run from the endpoint's own settings: every worker up to `maxWorkers` busy the whole run plus
 * the idle seconds before the last one is released, capped by the hourly spend cap when one is set. An estimate.
 * @param {{ maxWorkers?: number, idleSeconds?: number, maxHourlySpendMicros?: string | number | null }} ep
 * @param {number | null} workerHourlyMicros @param {number} durationSeconds
 */
export function forecastCost(ep, workerHourlyMicros, durationSeconds) {
  const maxWorkers = ep.maxWorkers ?? 1;
  if (workerHourlyMicros === null || !Number.isFinite(workerHourlyMicros)) {
    return {
      maxWorkers,
      workerHourlyUsd: null,
      worstCaseUsd: null,
      capped: false,
    };
  }
  let hourly = maxWorkers * workerHourlyMicros;
  let capped = false;
  const cap =
    ep.maxHourlySpendMicros === null || ep.maxHourlySpendMicros === undefined
      ? null
      : Number(ep.maxHourlySpendMicros);
  if (cap !== null && Number.isFinite(cap) && cap > 0 && cap < hourly) {
    hourly = cap;
    capped = true;
  }
  const hours = (durationSeconds + (ep.idleSeconds ?? 0)) / 3600;
  return {
    maxWorkers,
    workerHourlyUsd: workerHourlyMicros / 1_000_000,
    worstCaseUsd: (hourly * hours) / 1_000_000,
    capped,
  };
}

const ms = (/** @type {number | null} */ v) =>
  v === null ? "-" : `${Math.round(v)} ms`;

/** A whole number option within bounds. @param {unknown} v @param {string} flag @param {number} lo @param {number} hi @param {number} fallback */
function intOption(v, flag, lo, hi, fallback) {
  if (v === undefined) {
    return fallback;
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) {
    throw new UsageError(`${flag} must be a whole number from ${lo} to ${hi}.`);
  }
  return n;
}

/**
 * `apidly endpoints loadtest`: paces calls to the endpoint's proxy (or its job queue with --async), reports as it goes
 * and prints the worker count over time. Needs only the public API.
 *
 * Open model: requests are issued on the clock's schedule whether or not earlier ones have answered, so a slow
 * endpoint shows as long latencies and a growing in-flight count instead of silently slowing the test down (which would
 * hide the slowness: "coordinated omission"). In-flight requests are capped by `--max-inflight`; a request that would
 * pass the cap is not sent and is counted as skipped, and the summary then says the latencies understate the real ones.
 * @param {import("./helpers.js").Ctx} ctx @param {any} client @param {string} eid @param {Record<string, any>} values
 */
export async function loadTest(ctx, client, eid, values) {
  const rps = values.rps === undefined ? 5 : Number(values.rps);
  if (!Number.isInteger(rps) || rps < 1 || rps > LOADTEST_MAX_RPS) {
    throw new UsageError(
      `--rps must be a whole number from 1 to ${LOADTEST_MAX_RPS}.`
    );
  }
  const seconds = parseDuration(values.duration);
  const ramp = values.ramp ?? "up-down";
  if (ramp !== "up-down" && ramp !== "steady") {
    throw new UsageError("--ramp must be up-down or steady.");
  }
  const maxInFlight = intOption(
    values["max-inflight"],
    "--max-inflight",
    1,
    LOADTEST_MAX_IN_FLIGHT,
    LOADTEST_DEFAULT_IN_FLIGHT
  );
  const timeoutSeconds = intOption(
    values.timeout,
    "--timeout",
    1,
    LOADTEST_MAX_TIMEOUT,
    LOADTEST_DEFAULT_TIMEOUT
  );
  const timeoutMs = timeoutSeconds * 1000;
  const useJobs = Boolean(values.async);
  const path = String(values.path ?? "/health");
  if (/^\/*(\?.*)?$/.test(path)) {
    throw new UsageError(
      "--path must be a path on the endpoint's server, like /health or /v1/models."
    );
  }
  const payload =
    values.payload === undefined
      ? undefined
      : await readText(ctx, values.payload);
  const method = payload === undefined ? "GET" : "POST";
  if (useJobs && payload === undefined) {
    throw new UsageError("--async needs --payload FILE (the job input).");
  }
  if (!(values.yes || ctx.interactive)) {
    // Fail before any call, and never wait for an answer nobody can give.
    throw new UsageError("Not a terminal. Pass --yes to continue.");
  }
  const clock = ctx.now ?? (() => performance.now());

  const { endpoint: ep, workers: firstWorkers } = await client.endpoint(eid);
  /** @type {number | null} */
  let workerHourly = null;
  let hasGroups = false;
  try {
    const presets = await client.endpointPresets(eid);
    if (presets?.workerHourlyMicros !== undefined) {
      workerHourly = Number(presets.workerHourlyMicros);
    }
    hasGroups = Boolean(presets?.hasGroups);
  } catch {
    // the forecast then says the price is unknown
  }
  const fc = forecastCost(ep, workerHourly, seconds);
  const schedule = buildSchedule(ramp, rps, seconds);
  const planned = Math.round(schedule.at(-1) ?? 0);
  const lines = [
    `Load test of ${ep.name ?? eid} (${eid}): ${useJobs ? "jobs" : `${method} ${path}`}, ${ramp} up to ${rps} requests/s for ${seconds} s, about ${planned} requests.`,
    fc.worstCaseUsd === null
      ? `Cost forecast: worker price not available. Up to ${fc.maxWorkers} workers can run; check the price with \`apidly endpoints presets ${eid}\`.`
      : `Cost forecast (an estimate, worst case): up to ${fc.maxWorkers} workers at $${fc.workerHourlyUsd?.toFixed(4)}/h each for the whole run plus ${ep.idleSeconds ?? 0} s idle = at most $${fc.worstCaseUsd.toFixed(4)}${fc.capped ? " (held down by the endpoint's hourly spend cap)" : ""}. What you are billed is what the workers actually run, usually less.${hasGroups ? " Worker groups set their own limits, so the real worst case can differ." : ""}`,
    "The test also feeds autoscaling and the warm-up check: the endpoint learns how many workers this load needs and how fast a new one answers.",
  ];
  // The question must always be preceded by what it costs, in --json mode too; with --yes it is a progress line.
  if (!values.yes || (ctx.output === "table" && !ctx.quiet)) {
    ctx.err(lines.join("\n"));
  }
  await confirm(ctx, values, "Start the load test?");

  /** @type {number[]} */
  const latencies = [];
  let sent = 0;
  let ok = 0;
  let failed = 0;
  let skipped = 0;
  let cancelled = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let interrupted = false;
  /** @type {Record<string, number>} */
  const errorKinds = {};
  /** @type {Record<string, number>} */
  const errorClasses = { http: 0, timeout: 0, network: 0, job: 0 };
  /** @type {Set<Promise<void>>} */
  const pending = new Set();
  /** @type {Set<AbortController>} */
  const live = new Set();
  /** @type {{ atSeconds: number, workers: number, ready: number, inFlight: number }[]} */
  const timeline = [];
  const countWorkers = (/** @type {any[]} */ w) => ({
    workers: w.length,
    ready: w.filter((x) => x.ready).length,
  });
  timeline.push({
    atSeconds: 0,
    ...countWorkers(firstWorkers ?? []),
    inFlight: 0,
  });

  /** @type {any} */
  let jobInput;
  if (useJobs) {
    try {
      jobInput = JSON.parse(/** @type {string} */ (payload));
    } catch {
      jobInput = undefined;
    }
  }
  const sentAt = (/** @type {number} */ t0) => Math.round(clock() - t0);

  /** Submits one job and waits for it to end, within the per-request timeout. @param {AbortSignal} signal @param {number} t0 */
  const runJob = async (signal, t0) => {
    const { job } = await client.submitJob(
      eid,
      jobInput === undefined
        ? {
            path,
            method: "POST",
            bodyBase64: Buffer.from(/** @type {string} */ (payload)).toString(
              "base64"
            ),
            contentType: "text/plain",
          }
        : { path, method: "POST", input: jobInput },
      { timeoutMs, signal }
    );
    let state = job;
    while (!TERMINAL_JOB.has(state.status)) {
      const left = timeoutMs - (clock() - t0);
      if (left <= 0) {
        throw Object.assign(new Error("timeout"), { code: "timeout" });
      }
      state = (
        await client.endpointJob(
          eid,
          job.id,
          Math.max(1, Math.min(20, Math.floor(left / 1000))),
          { noRetry: true, timeoutMs: left + 5000, signal }
        )
      ).job;
    }
    if (state.status !== "succeeded") {
      throw Object.assign(new Error(state.status), {
        code: `job_${state.status}`,
      });
    }
  };

  const one = async () => {
    const t0 = clock();
    const ctl = new AbortController();
    live.add(ctl);
    try {
      if (useJobs) {
        await runJob(ctl.signal, t0);
      } else {
        // No client retries: a refused or failed call is a result of the test, and a retry would add load unseen.
        await client.invoke(eid, path, {
          method,
          body: payload,
          contentType:
            payload === undefined
              ? undefined
              : (values["content-type"] ?? "application/json"),
          noRetry: true,
          timeoutMs,
          signal: ctl.signal,
        });
      }
      ok++;
      latencies.push(sentAt(t0));
    } catch (e) {
      const f = classifyFailure(e);
      if (f.cls === "cancelled") {
        cancelled++;
      } else {
        failed++;
        errorKinds[f.kind] = (errorKinds[f.kind] ?? 0) + 1;
        errorClasses[f.cls] = (errorClasses[f.cls] ?? 0) + 1;
      }
    } finally {
      live.delete(ctl);
      inFlight--;
    }
  };

  /** One worker-count reading at a time, off the sending path: a slow API must never slow the load. @type {Promise<void> | null} */
  let reading = null;
  const report = (/** @type {number} */ t, /** @type {boolean} */ final) => {
    if (reading) {
      return reading;
    }
    reading = (async () => {
      let w = { workers: 0, ready: 0 };
      try {
        w = countWorkers((await client.endpoint(eid)).workers ?? []);
      } catch {
        // keep the last good reading out of the timeline rather than invent one
        return;
      }
      timeline.push({ atSeconds: t, ...w, inFlight });
      if (ctx.output === "table" && !final && !ctx.quiet) {
        const s = [...latencies].sort((a, b) => a - b);
        ctx.err(
          `t=${t}s sent=${sent} ok=${ok} err=${failed} p50=${ms(percentile(s, 50))} p95=${ms(percentile(s, 95))} inflight=${inFlight}${skipped ? ` skipped=${skipped}` : ""} workers=${w.workers} (${w.ready} ready)`
        );
      }
    })().finally(() => {
      reading = null;
    });
    return reading;
  };

  const off = ctx.onInterrupt?.(() => {
    interrupted = true;
    for (const c of live) {
      c.abort();
    }
  });
  const start = clock();
  let issued = 0;
  let nextReport = REPORT_EVERY_MS;
  let lastSendAt = 0;
  let slept = 0;
  try {
    while (!interrupted) {
      // The larger of the clock and the time slept: identical with a real sleep, and a stub sleep cannot make the run endless.
      const elapsed = Math.max(clock() - start, slept);
      const end = elapsed >= seconds * 1000;
      // On the clock's schedule, not by counting ticks: a late tick sends what it owes, so the run neither drifts nor
      // stretches past its duration.
      const due = end
        ? planned
        : Math.floor(plannedBy(schedule, elapsed / 1000));
      while (issued < due && !interrupted) {
        issued++;
        if (inFlight >= maxInFlight) {
          skipped++;
          continue;
        }
        sent++;
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        lastSendAt = elapsed;
        const p = one().then(() => {
          pending.delete(p);
        });
        pending.add(p);
      }
      if (end) {
        break;
      }
      if (elapsed >= nextReport) {
        nextReport += REPORT_EVERY_MS;
        report(Math.round(elapsed / 1000), false);
      }
      const nap = Math.min(TICK_MS, seconds * 1000 - elapsed);
      await ctx.sleep(nap);
      slept = elapsed + nap;
    }
    await Promise.allSettled([...pending]);
    await report(Math.round((clock() - start) / 1000), true);
  } finally {
    off?.();
  }

  const elapsedSeconds = Math.max(0.001, (clock() - start) / 1000);
  const sendSeconds = Math.max(0.001, Math.min(seconds, lastSendAt / 1000));
  const sorted = [...latencies].sort((a, b) => a - b);
  const mean =
    sorted.length === 0
      ? null
      : Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length);
  /** @type {string[]} */
  const warnings = [];
  if (skipped > 0) {
    warnings.push(
      `${skipped} requests were not sent because ${maxInFlight} were already waiting for an answer. The endpoint could not keep up with ${rps} requests/s, so the latencies below understate what users would see (coordinated omission). Lower --rps, or raise --max-inflight if this machine, not the endpoint, was the limit.`
    );
  }
  if (!interrupted && skipped === 0 && sent < planned * 0.95) {
    warnings.push(
      `Only ${sent} of ${planned} planned requests were sent: this machine could not keep the pace.`
    );
  }
  const result = {
    schemaVersion: 1,
    endpointId: eid,
    path: useJobs ? "jobs" : path,
    method: useJobs ? "JOB" : method,
    ramp,
    rps,
    durationSeconds: seconds,
    timeoutSeconds,
    maxInFlight,
    planned,
    sent,
    ok,
    errors: failed,
    skipped,
    cancelled,
    interrupted,
    peakInFlight,
    elapsedSeconds: Math.round(elapsedSeconds * 10) / 10,
    achievedRps: Math.round((sent / sendSeconds) * 10) / 10,
    errorKinds,
    errorClasses,
    latencyMs: {
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      mean,
      max: sorted.at(-1) ?? null,
    },
    forecast: {
      estimate: true,
      worstCaseUsd: fc.worstCaseUsd,
      maxWorkers: fc.maxWorkers,
    },
    warnings,
    workers: timeline,
  };
  if (sent === 0 && !interrupted) {
    throw new CliError("No request was sent.");
  }
  await emit(ctx, result, () =>
    [
      `${interrupted ? "Interrupted" : "Done"}: ${sent} sent of ${planned} planned (${result.achievedRps} requests/s achieved, ${rps} at peak), ${ok} ok, ${failed} errors${skipped ? `, ${skipped} skipped (too many in flight)` : ""}${cancelled ? `, ${cancelled} cancelled` : ""}.`,
      `Latency of the ${ok} successful requests, p50/p95/p99/max: ${ms(result.latencyMs.p50)} / ${ms(result.latencyMs.p95)} / ${ms(result.latencyMs.p99)} / ${ms(result.latencyMs.max)}`,
      ...(failed
        ? [
            `Errors: ${Object.entries(errorKinds)
              .map(([k, n]) => `${k} x${n}`)
              .join(", ")}`,
          ]
        : []),
      ...warnings.map((w) => `Warning: ${w}`),
      ...(interrupted && useJobs
        ? [
            `Jobs already submitted keep running and are billed; cancel the waiting ones with \`apidly endpoints purge ${eid}\`.`,
          ]
        : []),
      "Workers over time (seconds: total, ready, in flight):",
      ...timeline.map(
        (p) =>
          `  ${String(p.atSeconds).padStart(4)} s: ${p.workers} (${p.ready} ready), ${p.inFlight} in flight`
      ),
      `Forecast was an estimate (worst case ${fc.worstCaseUsd === null ? "unknown" : `$${fc.worstCaseUsd.toFixed(4)}`}); see the real figure with \`apidly endpoints metrics ${eid}\`.`,
    ].join("\n")
  );
  if (interrupted) {
    throw new ExitStatus(130);
  }
}
