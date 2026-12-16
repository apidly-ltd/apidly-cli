import { openLines, reviewLines, waitRunning } from "./commands-guided.js";
import { ApiError, CliError, NO_CAPACITY, UsageError } from "./errors.js";
import { money, rate, renderKv, toMicros } from "./format.js";
import {
  api,
  confirm,
  emit,
  idempotencyKey,
  microsToUsd,
  noExtra,
  toNumber,
  usdToMicros,
} from "./helpers.js";
import {
  atShownPrice,
  EXPECTED_PRICE,
  listedPrice,
  needsOf,
  shownOf,
} from "./price-guard.js";

/** @typedef {import("./helpers.js").Ctx} Ctx */
/** @typedef {import("./helpers.js").Command} Command */

const KIND = {
  chat: "chat model",
  embeddings: "embeddings model",
  image: "image model",
  speech: "speech-to-text model",
  unsupported: "model",
};

/** Why a model is not started by `apidly run`, one sentence per `unsupportedReason`. */
const UNSUPPORTED = {
  pipeline:
    "This kind of model is not something Run a model starts (it serves chat, embeddings, image and speech-to-text models).",
  no_weights: "The model has no weight files we can load.",
  speech_format:
    "This speech model has no build the speech server loads (a faster-whisper version).",
  tts: "Text-to-speech models are not started by name.",
  image_format:
    "This image model does not ship a single checkpoint file the image template loads (or it needs a license accepted first).",
  too_new:
    "This model is newer than the serving software in our templates, so it would fail to start.",
};

/** Lines that suggest what to do instead (alternatives, or a template to use by hand). @param {any} r */
function insteadLines(r) {
  const lines = [];
  for (const a of r.alternatives ?? []) {
    const what =
      a.kind === "quantization"
        ? "the same model in fewer bits"
        : a.kind === "similar"
          ? "a model of the same kind and size"
          : "a smaller model";
    lines.push(
      `  apidly run ${a.model}   (${what}: about ${a.gpuMemoryGb} GB GPU memory, ${rate(a.hourlyUsd)}/h)`
    );
  }
  if (r.useTemplate) {
    lines.push(
      `  apidly deploy --template ${r.useTemplate}   (set the model up by hand)`
    );
  }
  return lines.length > 0 ? ["Try instead:", ...lines] : [];
}

/** @param {any} r @param {string} model */
function refusal(r, model) {
  switch (r.status) {
    case "not_found":
      return `No public model named ${model} was found. Check the spelling (organization/name) on the model's page; private models cannot be run by name.`;
    case "unavailable":
      return `The public model catalogue could not be reached, and ${model} is not among the popular picks. Try again in a minute.`;
    case "needs_token":
      return [
        `${model} is gated: accept its license on the model's page (${r.model?.page ?? ""}) and add an access token.`,
        'Store the token as a secret named HF_TOKEN: printf %s "$TOKEN" | apidly secrets set HF_TOKEN',
        `Then run again: apidly run ${model}`,
      ].join("\n");
    case "no_capacity":
      return `No server that fits ${model} (about ${r.estimate?.gpuMemoryGb ?? "?"} GB of GPU memory) is in stock right now. Nothing was started or charged.`;
    default:
      return `${UNSUPPORTED[/** @type {keyof typeof UNSUPPORTED} */ (r.unsupportedReason)] ?? "This model cannot be run by name."} Nothing was started.`;
  }
}

/** An hourly USD amount times hours (hundredths of an hour, exact in micros), as a USD string. @param {string} usd @param {number} hours */
export function forHours(usd, hours) {
  const m = toMicros(usd) ?? 0n;
  const total = (m * BigInt(Math.round(hours * 100))) / 100n;
  return `${total / 1_000_000n}.${String(total % 1_000_000n).padStart(6, "0")}`;
}

/** @returns {Command} */
export function runCommand() {
  return {
    name: "run",
    summary:
      "Run an open model by name: we pick the template, the GPU and the disk, show the price, then start it",
    usage: [
      "apidly run MODEL [--budget USD_PER_HOUR] [--hours H] [--no-auto-stop] [--label L] [--detach] [--timeout SECONDS] [--yes]",
      "  MODEL: a Hub id (Qwen/Qwen2.5-7B-Instruct, org/repo-GGUF:Q4_K_M), a model page address or an Ollama tag (llama3.2:3b)",
    ],
    options: {
      budget: {
        type: "string",
        description:
          "Most to pay per running hour, USD, disk included (for example 0.50)",
      },
      hours: {
        type: "string",
        description:
          "How long you need it: priced up front and the automatic stop (default 2, 0.25 to 720)",
      },
      "no-auto-stop": {
        type: "boolean",
        description:
          "Do not set the automatic stop (it runs until you stop it)",
      },
      label: { type: "string", description: "Server label" },
      detach: {
        type: "boolean",
        description: "Do not wait for the server to run",
      },
      timeout: {
        type: "string",
        description: "Seconds to wait for the server (default 900)",
      },
      "expected-price": EXPECTED_PRICE,
      yes: {
        type: "boolean",
        short: "y",
        description: "Do not ask for confirmation",
      },
    },
    async run(ctx, { values, positionals }) {
      noExtra(positionals, 1);
      const model = positionals[0];
      if (!model) {
        throw new UsageError(
          "Name a model, for example: apidly run Qwen/Qwen2.5-7B-Instruct (or llama3.2:3b)."
        );
      }
      if (
        values.budget !== undefined &&
        !/^\d{1,7}(\.\d{1,6})?$/.test(values.budget)
      ) {
        throw new UsageError(
          `--budget needs US dollars per hour like 0.50, got "${values.budget}".`
        );
      }
      const hours =
        values.hours === undefined ? 2 : toNumber(values.hours, "--hours");
      if (hours < 0.25 || hours > 720) {
        throw new UsageError("--hours must be between 0.25 and 720.");
      }
      const timeout =
        values.timeout === undefined
          ? 900
          : toNumber(values.timeout, "--timeout");
      const autoStop = !values["no-auto-stop"];
      const client = api(ctx);
      const r = await client
        .resolveModel(
          model,
          values.budget === undefined ? {} : { maxHourlyUsd: values.budget }
        )
        .catch((/** @type {unknown} */ e) => {
          if (e instanceof ApiError && e.code === "feature_unavailable") {
            throw new CliError(
              "Run a model is not switched on for this service yet. Use `apidly up api` or `apidly deploy`."
            );
          }
          throw e;
        });
      if (r.status !== "ok" || !r.launch || !r.plan) {
        if (ctx.output !== "table") {
          emit(ctx, { model, resolved: r, server: null }, () => "");
        }
        throw new CliError(
          [refusal(r, r.input ?? model), ...insteadLines(r)].join("\n"),
          r.status === "no_capacity" ? NO_CAPACITY : undefined
        );
      }
      const e = r.estimate;
      const plan = r.plan;
      const pricePerHour = listedPrice(
        plan,
        r.launch.diskGb,
        "on_demand",
        needsOf(r.template, null)
      );
      const hourlyUsd = pricePerHour
        ? microsToUsd(String(pricePerHour.total))
        : r.hourlyUsd;
      const shown = pricePerHour
        ? shownOf(pricePerHour)
        : { shownHourlyMicros: usdToMicros(r.hourlyUsd, "price") };
      const summary = renderKv([
        [
          "Model",
          `${r.model.id}, ${KIND[/** @type {keyof typeof KIND} */ (r.model.kind)] ?? "model"}${r.model.parametersB ? `, ${r.model.parametersB}B parameters` : ""}${r.model.precision ? ` (${r.model.precision})` : ""}`,
        ],
        ...(r.model.license
          ? /** @type {[string, unknown][]} */ ([
              ["License", `${r.model.license.name}: ${r.model.license.url}`],
            ])
          : []),
        ["App", `${r.template.name} (${r.template.slug})`],
        [
          "GPU memory",
          `about ${e.gpuMemoryGb} GB needed (an estimate: weights ${e.weightsGb} GB, cache ${e.kvCacheGb} GB, overhead ${e.overheadGb} GB)`,
        ],
        [
          "Server",
          `${plan.gpuCount}x ${plan.gpuModel}, ${plan.vramGb} GB GPU memory (${plan.slug})`,
        ],
        [
          "Price",
          `${rate(hourlyUsd)} per hour while running (disk ${r.launch.diskGb} GB included)`,
        ],
        [
          "For your hours",
          `${money(forHours(hourlyUsd, hours))} for ${hours} hour${hours === 1 ? "" : "s"}`,
        ],
        [
          "Ready in",
          `about ${e.readyMinutes} minutes after launch (an estimate; the first start downloads the model)`,
        ],
        [
          "Automatic stop",
          autoStop
            ? `after ${hours} hour${hours === 1 ? "" : "s"} of running (the disk is kept)`
            : "off: it runs until you stop it",
        ],
        ...(r.compat === "unverified"
          ? /** @type {[string, unknown][]} */ ([
              [
                "Note",
                "this model's architecture has not been checked with the template's serving software; it may fail to start",
              ],
            ])
          : []),
        ...(r.budget === "over"
          ? /** @type {[string, unknown][]} */ ([
              [
                "Budget",
                `nothing fits within $${values.budget}/h; this is the cheapest that fits`,
              ],
            ])
          : []),
      ]);
      if (ctx.output === "table" || (ctx.interactive && !values.yes)) {
        ctx.err(summary);
      }
      // `--budget` is a hard ceiling ("at most $X per running hour"). When nothing fits under it, only an interactive
      // confirmation may accept the higher price: `--yes` or a non-interactive run must not silently launch over budget.
      if (r.budget === "over" && (values.yes || !ctx.interactive)) {
        throw new CliError(
          `Nothing fits within the --budget of $${values.budget}/h. The cheapest that fits is ${rate(hourlyUsd)}. Raise --budget to at least that, or drop --budget to accept the shown price.`
        );
      }
      await confirm(ctx, values, "Start this server?", "--yes", {
        permission: "servers.deploy",
        what: "start servers",
      });
      const key = idempotencyKey(undefined);
      const { status, data } = await atShownPrice(ctx, values, shown, (price) =>
        client.deploy(
          {
            ...price,
            planId: plan.id,
            templateId: r.launch.templateId,
            label: String(values.label ?? r.launch.label).slice(0, 60),
            diskGb: r.launch.diskGb,
            env: r.launch.env,
            tags: ["quick-start"],
            automation: autoStop ? { maxRuntimeHours: hours } : {},
          },
          key
        )
      );
      if (data.deployment?.status === "failed") {
        throw new CliError(
          `The launch failed (${data.deployment.reason ?? "no_capacity"}). No server was created and nothing is charged. Try again in a few minutes: apidly run ${r.input}`
        );
      }
      const usage = r.usage;
      const howTo = usage?.curl
        ? [
            "",
            `Once it runs, send requests to the address shown for port ${usage.port} (apidly servers get SERVER_ID), for example:`,
            usage.curl,
            usage.auth.kind === "generated"
              ? "API_KEY: the server writes it to /workspace/credentials.txt (see the Connect tab)."
              : `API_KEY: any text, unless you set ${usage.auth.variable} at launch.`,
          ]
        : [];
      if (
        status === 202 ||
        data.deployment?.status === "pending_approval" ||
        !data.server
      ) {
        emit(
          ctx,
          { model, resolved: r, deployment: data.deployment, server: null },
          () =>
            [...reviewLines(data.deployment?.id, data.review), ...howTo].join(
              "\n"
            )
        );
        return;
      }
      let server = data.server;
      // Older APIs ignore `automation` on the request: set the stop on the new server then.
      if (autoStop && data.automation?.saved !== true) {
        try {
          await client.setAutomation(server.id, { maxRuntimeHours: hours });
        } catch {
          ctx.err(
            `Warning: the automatic stop could not be set. The server runs until you stop it. Set it with: apidly automation set ${server.id} --max-runtime-hours ${hours}`
          );
        }
      }
      if (!values.detach) {
        if (ctx.output === "table") {
          ctx.err(
            `Starting ${server.id}. The first start downloads the model: about ${e.readyMinutes} minutes.`
          );
        }
        server = await waitRunning(
          ctx,
          server.id,
          timeout,
          `Stopped waiting. Server ${server.id} keeps starting. Stop it: apidly stop ${server.id}`
        );
      }
      const running = server.status === "running";
      emit(
        ctx,
        { model, resolved: r, deployment: data.deployment ?? null, server },
        () =>
          [
            running
              ? `Server ${server.id} is running ${r.model.id}.`
              : `Server ${server.id} is starting (${server.status}). Follow it with \`apidly status\`.`,
            ...(running ? [renderKv(openLines(server))] : []),
            ...howTo,
            "",
            `Stop it: apidly stop ${server.id}   Delete it and its disk: apidly destroy ${server.id}`,
          ].join("\n")
      );
    },
  };
}
