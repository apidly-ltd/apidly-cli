import { BENCH_SCRIPT } from "./bench-script.js";
import { CliError, UsageError } from "./errors.js";
import { renderTable } from "./format.js";
import {
  api,
  assertSafeSshTarget,
  emit,
  noSshMessage,
  shellQuote,
  toNumber,
} from "./helpers.js";

/*
 * `apidly servers benchmark ID`: runs our open GPU benchmark script (the one behind the measured figures on the site) on
 * a running server over the customer's own SSH, then records the result with `POST /servers/{id}/benchmarks`, which
 * answers with each figure next to our measured median of the same GPU class. The platform cannot run it itself (its
 * command runner only works on a stopped server). `apidly servers benchmarks ID` lists the recorded runs.
 */

/** Seconds the script may spend on tests (it stops starting new ones after that). */
const DEFAULT_BUDGET = 240;

/** @param {number} budget */
export function remoteCommand(budget) {
  const b64 = Buffer.from(BENCH_SCRIPT, "utf8").toString("base64");
  // One line for the remote shell: base64 needs no quoting. python3, else python; the file is removed afterwards.
  return [
    'f="/tmp/gpu-bench-$$.py"',
    `echo ${b64} | base64 -d > "$f"`,
    'PY="$(command -v python3 || command -v python)"',
    'if [ -z "$PY" ]; then echo "python3 not found" >&2; rm -f "$f"; exit 127; fi',
    `"$PY" "$f" --budget ${budget} --skip-internal; rc=$?`,
    'rm -f "$f"',
    "exit $rc",
  ].join("; ");
}

/** The last line of `stdout` that parses as the script's JSON document, or null. @param {string} stdout */
export function parseBenchOutput(stdout) {
  const lines = stdout.split("\n").map((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] ?? "";
    if (!l.startsWith("{")) {
      continue;
    }
    try {
      const doc = JSON.parse(l);
      if (doc && doc.suite === "gpu-bench") {
        return doc;
      }
    } catch {
      // not the document
    }
  }
  return null;
}

/** What is sent to the API: only the fields it reads. @param {any} doc */
export function toRecordBody(doc) {
  const env = doc.environment ?? {};
  return {
    suite: doc.suite,
    version: String(doc.version ?? ""),
    startedAt: doc.startedAt,
    ...(doc.finishedAt ? { finishedAt: doc.finishedAt } : {}),
    ...(typeof doc.wallSeconds === "number"
      ? { wallSeconds: doc.wallSeconds }
      : {}),
    environment: {
      ...(env.gpuName ? { gpuName: String(env.gpuName).slice(0, 80) } : {}),
      ...(typeof env.gpuCountVisible === "number"
        ? { gpuCountVisible: env.gpuCountVisible }
        : {}),
      ...(typeof env.vramMb === "number" ? { vramMb: env.vramMb } : {}),
      ...(env.driver ? { driver: String(env.driver).slice(0, 40) } : {}),
      ...(env.cuda ? { cuda: String(env.cuda).slice(0, 20) } : {}),
      ...(env.torch ? { torch: String(env.torch).slice(0, 40) } : {}),
    },
    results: (doc.results ?? []).map((/** @type {any} */ r) => ({
      benchmark: r.benchmark,
      metric: r.metric,
      unit: r.unit,
      value: r.value,
      sampleCount: r.sampleCount,
    })),
    errors: (doc.errors ?? []).map((/** @type {unknown} */ e) =>
      String(e).slice(0, 2000)
    ),
  };
}

const NAMES = /** @type {Record<string, string>} */ ({
  fp16: "Matrix multiply FP16",
  fp32: "Matrix multiply FP32",
  resnet: "ResNet-50 inference",
  transformer: "Transformer forward",
  vram: "GPU memory copy",
});

/** @param {number} n */
const fig = (n) =>
  n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2);

/** Text of one recorded run. @param {any} run */
export function runText(run) {
  const rows = run.results.map((/** @type {any} */ r) => [
    NAMES[r.id] ?? r.benchmark,
    `${fig(r.value)} ${r.unit}`,
    r.reference ? `${fig(r.reference.median)} ${r.unit}` : "-",
    r.percentOfReference === null ? "-" : `${r.percentOfReference}%`,
  ]);
  const out = [
    `${run.id}  ${run.measuredAt}${run.gpuName ? `  ${run.gpuName}` : ""}`,
  ];
  if (rows.length) {
    out.push(renderTable(["TEST", "RESULT", "OUR MEDIAN", "SHARE"], rows));
  }
  for (const e of run.errors ?? []) {
    out.push(`Not measured: ${e}`);
  }
  return out.join("\n");
}

/** Shared with every other ssh and scp command (helpers.js); re-exported for the benchmark's own tests. */
export { assertSafeSshTarget };

/**
 * @param {import("./helpers.js").Ctx} ctx
 * @param {string} id
 * @param {Record<string, any>} values
 */
export async function runBenchmark(ctx, id, values) {
  let budget = DEFAULT_BUDGET;
  if (values.budget !== undefined) {
    budget = toNumber(values.budget, "--budget");
    if (!(Number.isInteger(budget) && budget >= 60 && budget <= 900)) {
      throw new UsageError(
        "--budget must be a whole number of seconds from 60 to 900."
      );
    }
  }
  const client = api(ctx);
  const { server } = await client.server(id);
  const ssh = server.connection?.ssh;
  if (!ssh) {
    throw new CliError(noSshMessage(server, "the benchmark"));
  }
  assertSafeSshTarget(ssh, "the benchmark");
  const args = [
    "-p",
    String(ssh.port),
    ...(values.identity ? ["-i", values.identity] : []),
    `${ssh.user}@${ssh.host}`,
    remoteCommand(budget),
  ];
  if (values.print) {
    return emit(
      ctx,
      { command: "ssh", args },
      () => `ssh ${args.map(shellQuote).join(" ")}`
    );
  }
  ctx.err(
    `Running the GPU benchmark on ${server.id} over SSH (up to ${Math.ceil((budget + 60) / 60)} minutes; the server keeps billing as usual)...`
  );
  const r = await ctx.captureProcess("ssh", args);
  const doc = parseBenchOutput(r.stdout);
  if (!doc) {
    const why = r.stderr.trim().split("\n").slice(-3).join("\n");
    throw Object.assign(
      new CliError(
        `The benchmark printed no result (ssh exit code ${r.code}). It needs python3 and PyTorch with CUDA on the server.${why ? `\n${why}` : ""}`
      ),
      { exitCode: r.code === 0 ? 1 : r.code }
    );
  }
  const body = toRecordBody(doc);
  if (values["no-save"]) {
    return emit(ctx, { saved: false, result: body }, () =>
      [
        `Not saved (--no-save). ${body.results.length} tests measured:`,
        ...body.results.map(
          (/** @type {any} */ x) =>
            `  ${x.benchmark}: ${fig(x.value)} ${x.unit}`
        ),
        ...body.errors.map((/** @type {string} */ e) => `Not measured: ${e}`),
      ].join("\n")
    );
  }
  const { run } = await client.recordServerBenchmark(id, body);
  return emit(ctx, { saved: true, run }, () => runText(run));
}

/** @param {import("./helpers.js").Ctx} ctx @param {string} id */
export async function listBenchmarks(ctx, id) {
  const res = await api(ctx).serverBenchmarks(id);
  return emit(ctx, res, () =>
    res.runs.length
      ? res.runs.map(runText).join("\n\n")
      : `No benchmarks recorded for ${id}. Run one with: apidly servers benchmark ${id}`
  );
}
