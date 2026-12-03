import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { ApiError, CliError, ExitStatus, UsageError } from "./errors.js";
import { toJson, toYaml } from "./format.js";
import {
  api,
  confirm,
  emit,
  expandHome,
  noExtra,
  readText,
  usdToMicros,
} from "./helpers.js";
import {
  computePlan,
  planData,
  renderPlan,
  runnable,
  showRate,
} from "./iac-plan.js";
import {
  constraintsToFile,
  loadSpec,
  problemsError,
  stackTag,
} from "./iac-validate.js";
import { atShownPrice } from "./price-guard.js";

/**
 * `apidly plan` and `apidly apply`: a small declarative file (apidly.yaml) for servers, volumes, SSH keys and serverless
 * endpoints, carried out with the public API only. The rules live in iac-plan.js (pure); this file reads the account,
 * asks, and sends the calls. `apidly export` (no subcommand) writes the current state as such a file.
 */

/** @typedef {import("./helpers.js").Ctx} Ctx */
/** @typedef {import("./helpers.js").Command} Command */
/** @typedef {import("./iac-validate.js").Spec} Spec */
/** @typedef {import("./iac-plan.js").State} State */
/** @typedef {import("./iac-plan.js").Action} Action */

export const DOCS_URL = "https://apidly.com/docs/infrastructure-as-code";
export const SCHEMA_URL = "https://apidly.com/schemas/apidly.schema.json";

/**
 * A call of a feature that may be switched off for this account: its 404 `feature_unavailable` keeps its code and gets
 * a sentence naming what is not available, before the API's own.
 * @template T @param {string} what "Serverless endpoints" @param {Promise<T>} p @returns {Promise<T>}
 */
export async function guard(what, p) {
  try {
    return await p;
  } catch (e) {
    if (e instanceof ApiError && e.code === "feature_unavailable") {
      const err = new ApiError({
        status: e.status,
        code: e.code,
        message: `${what} ${/s$/.test(what) ? "are" : "is"} not available on this account yet. ${e.message}`,
        requestId: e.requestId,
        docsUrl: e.docsUrl,
        raw: e.raw,
      });
      throw err;
    }
    throw e;
  }
}

/** A public key file's text, refusing a private key. @param {string} text @param {string} file */
export function publicKeyText(text, file) {
  const t = text.trim();
  if (/PRIVATE KEY/.test(t)) {
    throw new CliError(
      `${file} is a PRIVATE key. Point public_key_file at the .pub file next to it; the private key never leaves your computer. Nothing was changed.`
    );
  }
  if (
    !/^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-[\w-]+|sk-[\w@.-]+) [A-Za-z0-9+/=]+/.test(
      t
    )
  ) {
    return null;
  }
  return t.split("\n")[0]?.trim() ?? null;
}

/**
 * Read what the account holds, only for the kinds the file uses.
 * @param {Ctx} ctx @param {Spec} spec @param {string} baseDir folder of the file, for public_key_file
 * @returns {Promise<{ state: State, notes: string[] }>}
 */
export async function readState(ctx, spec, baseDir) {
  const client = api(ctx);
  /** @type {string[]} */
  const notes = [];
  const usesKeys =
    spec.sshKeys.length > 0 || spec.servers.some((s) => s.sshKeys !== null);
  const usesVolumes =
    spec.volumes.length > 0 || spec.servers.some((s) => s.volume !== null);
  const usesPlans =
    spec.servers.length + spec.volumes.length + spec.endpoints.length > 0;
  const secretNames = [
    ...spec.servers.flatMap((s) => s.secretNames),
    ...spec.endpoints.flatMap((e) => e.secretNames),
  ];
  const [servers, plans, templates, sshKeys] = await Promise.all([
    client.servers({}).then((r) => r.items),
    usesPlans ? client.plans({}).then((r) => r.items) : [],
    spec.servers.length + spec.endpoints.length > 0
      ? client.templates({}).then((r) => r.items)
      : [],
    usesKeys ? client.sshKeys({}).then((r) => r.items) : [],
  ]);
  /** @type {any[]} */
  let pending = [];
  if (
    spec.servers.length > 0 ||
    servers.some((s) => (s.tags ?? []).includes(spec.tag))
  ) {
    const lists = await Promise.all(
      ["pending_approval", "approved", "provisioning"].map((status) =>
        client.deployments({ status }).then((r) => r.items)
      )
    );
    pending = lists.flat().filter((d) => !d.instanceId);
  }
  /** @type {string[] | null} */
  let secrets = null;
  if (secretNames.length > 0) {
    try {
      secrets = (await client.secrets()).secrets.map(
        (/** @type {any} */ s) => s.name
      );
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 403)) {
        throw e;
      }
      notes.push(
        "this key may not list secret names, so the secrets the file names were not checked here (the API checks them when it creates)"
      );
    }
  }
  const volumes = usesVolumes
    ? (await guard("Volumes", client.volumes({}))).items
    : null;
  const endpoints =
    spec.endpoints.length > 0
      ? (await guard("Serverless endpoints", client.endpoints())).endpoints
      : null;

  /** @type {Record<string, any>} */
  const automation = {};
  const stopLabels = new Set(
    spec.servers.filter((s) => s.autoStop).map((s) => s.label)
  );
  for (const x of servers) {
    const stacked = (x.tags ?? []).some((/** @type {string} */ t) =>
      t.startsWith("apidly-stack:")
    );
    if (
      stopLabels.has(x.label) &&
      x.status !== "destroyed" &&
      (!stacked || (x.tags ?? []).includes(spec.tag))
    ) {
      try {
        automation[x.id] = (
          await guard("Automatic stop rules", client.automation(x.id))
        ).rules;
      } catch (e) {
        if (e instanceof ApiError && e.code === "feature_unavailable") {
          throw e;
        }
      }
    }
  }

  /** @type {Record<string, any | null>} */
  const volumeOffers = {};
  for (const v of spec.volumes) {
    if ((volumes ?? []).some((x) => x.name === v.name)) {
      continue;
    }
    const plan = plans.find((p) => p.slug === v.plan || p.id === v.plan);
    if (!plan) {
      continue;
    }
    try {
      volumeOffers[v.name] =
        (await guard("Volumes", client.volumeOptions(v.sizeGb, plan.id)))
          .offer ?? null;
    } catch (e) {
      if (e instanceof ApiError && e.code === "feature_unavailable") {
        throw e;
      }
      if (!(e instanceof ApiError && e.status < 500)) {
        throw e;
      }
      volumeOffers[v.name] = null;
    }
  }

  /** @type {Record<string, string>} */
  const publicKeys = {};
  for (const k of spec.sshKeys) {
    if (!k.publicKeyFile || sshKeys.some((x) => x.name === k.name)) {
      continue;
    }
    const raw = expandHome(ctx, k.publicKeyFile);
    const file = isAbsolute(raw) ? raw : join(baseDir, raw);
    let text;
    try {
      text = await readText(ctx, file);
    } catch {
      continue;
    }
    const key = publicKeyText(text, k.publicKeyFile);
    if (key === null) {
      throw problemsError(spec.file, spec.lines, [
        {
          path: `${k.path}.public_key_file`,
          message: `${k.publicKeyFile} is not an SSH public key (it should start with ssh-ed25519, ssh-rsa or ecdsa-)`,
        },
      ]);
    }
    publicKeys[k.name] = key;
  }

  return {
    state: {
      servers,
      pending,
      plans,
      templates,
      sshKeys,
      secrets,
      volumes,
      endpoints,
      automation,
      volumeOffers,
      publicKeys,
    },
    notes,
  };
}

/** @param {Ctx} ctx @param {string | undefined} given */
async function loadFile(ctx, given) {
  let file = given;
  if (!file) {
    file = ["apidly.yaml", "apidly.yml", "apidly.json"].find((f) =>
      existsSync(f)
    );
    if (!file) {
      throw new CliError(
        `No apidly.yaml in this folder. Write one (${DOCS_URL}), start from your account with \`apidly export > apidly.yaml\`, or pass -f FILE.`
      );
    }
  }
  const text = await readText(ctx, file);
  const name = file === "-" ? "stdin" : file;
  const spec = loadSpec(text, name);
  const baseDir = file === "-" ? process.cwd() : dirname(expandHome(ctx, file));
  return { spec, baseDir, name };
}

/** @param {Record<string, any>} values */
function ceilingOf(values) {
  const v = values["max-hourly-usd"];
  return v === undefined ? null : BigInt(usdToMicros(v, "--max-hourly-usd"));
}

/**
 * Load, read the account and plan. Problems found against the account (an unknown template, a missing secret ...) stop
 * here with their lines; nothing has been sent.
 * @param {Ctx} ctx @param {Record<string, any>} values
 */
async function makePlan(ctx, values) {
  const maxHourlyMicros = ceilingOf(values);
  const { spec, baseDir, name } = await loadFile(ctx, values.file);
  const { state, notes } = await readState(ctx, spec, baseDir);
  const plan = computePlan(spec, state, { prune: Boolean(values.prune) });
  plan.warnings.push(...notes);
  if (plan.problems.length) {
    throw problemsError(name, spec.lines, plan.problems);
  }
  return { spec, plan, name, maxHourlyMicros };
}

const ORDER = /** @type {Record<string, number>} */ ({
  ssh_key: 0,
  volume: 1,
  server: 2,
  endpoint: 3,
});

/** What to do after a price rose between the plan and its step. */
const AGAIN = () => "Run the command again to see and accept the new price.";

/**
 * Run the actions in a safe order: keys, volumes, servers, endpoints, and deletes last. Each creating call carries an
 * Idempotency-Key, so the client's own retries of a call that timed out cannot create twice. A delete reads the server
 * again first and goes ahead only while it still carries this stack's tag and its label is still absent from the file.
 * @param {Ctx} ctx @param {Spec} spec @param {Action[]} steps @param {{ yes?: boolean }} [values]
 * @returns {Promise<{ kind: string, op: string, name: string, id: string | null, result: string }[]>}
 */
export async function execute(ctx, spec, steps, values = {}) {
  const client = api(ctx);
  const run = randomUUID();
  /** @type {Map<string, string>} */
  const keyIds = new Map();
  /** @type {Map<string, string>} */
  const volIds = new Map();
  const labels = new Set(spec.servers.map((s) => s.label));
  /** @type {{ kind: string, op: string, name: string, id: string | null, result: string }[]} */
  const done = [];
  const ordered = [...steps].sort(
    (a, b) =>
      (a.op === "delete" ? 9 : (ORDER[a.kind] ?? 5)) -
      (b.op === "delete" ? 9 : (ORDER[b.kind] ?? 5))
  );
  let n = 0;
  for (const a of ordered) {
    n += 1;
    const key = `apidly-apply-${run}-${n}`;
    /** @param {string} result @param {string | null} [id] */
    const record = (result, id = a.id) => {
      done.push({ kind: a.kind, op: a.op, name: a.name, id, result });
      if (!ctx.quiet) {
        ctx.err(
          `[${n}/${ordered.length}] ${a.kind.replace("_", " ")} ${a.name}: ${result}`
        );
      }
    };
    try {
      if (a.kind === "ssh_key" && a.op === "create") {
        const { key: k } = await client.request("POST", "/ssh-keys", {
          body: a.call.body,
          idempotencyKey: key,
        });
        keyIds.set(a.name, k.id);
        record(`added ${k.id}`, k.id);
      } else if (a.kind === "volume" && a.op === "create") {
        const { volume } = await guard(
          "Volumes",
          client.request("POST", "/volumes", {
            body: a.call.body,
            idempotencyKey: key,
          })
        );
        volIds.set(a.name, volume.id);
        record(`created ${volume.id}`, volume.id);
      } else if (a.kind === "server" && a.op === "create") {
        /** @type {any} */
        const body = { ...a.call.body };
        if (a.call.keys !== null) {
          body.sshKeyIds = a.call.keys.map(
            (/** @type {any} */ r) => r.id ?? keyIds.get(r.create)
          );
        }
        if (a.call.volume) {
          body.volumeId = a.call.volume.id ?? volIds.get(a.call.volume.create);
        }
        const res = await guard(
          body.pricing === "interruptible"
            ? "Interruptible pricing"
            : "Servers",
          atShownPrice(
            ctx,
            values,
            { shownHourlyMicros: body.shownHourlyMicros },
            (price) => client.deploy({ ...body, ...price }, key),
            AGAIN
          )
        );
        const server = res.data?.server;
        const dep = res.data?.deployment;
        if (res.status === 202 || !server) {
          record(
            `requested (${dep?.id ?? "request"}), waiting for review; nothing is charged until it is approved`,
            dep?.id ?? null
          );
        } else {
          record(`created ${server.id} (${server.status})`, server.id);
        }
      } else if (a.kind === "server" && a.op === "change") {
        if (a.call.tags) {
          await client.tagServer(a.call.id, a.call.tags);
        }
        if (a.call.automation) {
          await guard(
            "Automatic stop rules",
            client.setAutomation(a.call.id, a.call.automation)
          );
        }
        record(a.changes.join("; "));
      } else if (a.kind === "server" && a.op === "delete") {
        const { server } = await client.server(a.call.id);
        if (
          !(server.tags ?? []).includes(spec.tag) ||
          labels.has(server.label) ||
          server.status === "destroyed"
        ) {
          record(
            "skipped: it no longer carries this stack's tag, or the file names it again"
          );
        } else {
          await client.destroy(a.call.id);
          record("destroyed");
        }
      } else if (a.kind === "endpoint" && a.op === "create") {
        const { endpoint } = await guard(
          "Serverless endpoints",
          atShownPrice(
            ctx,
            values,
            a.call.body.shownHourlyMicros
              ? { shownHourlyMicros: a.call.body.shownHourlyMicros }
              : {},
            (price) =>
              client.request("POST", "/endpoints", {
                body: { ...a.call.body, ...price },
                idempotencyKey: key,
              }),
            AGAIN
          )
        );
        record(`created ${endpoint.id}`, endpoint.id);
      } else if (a.kind === "endpoint" && a.op === "change") {
        await guard(
          "Serverless endpoints",
          client.updateEndpoint(a.call.id, a.call.body)
        );
        record(a.changes.join("; "));
      }
    } catch (e) {
      ctx.err(
        `Stopped at step ${n} of ${ordered.length} (${a.op} ${a.kind.replace("_", " ")} ${a.name}). ${done.length ? `The ${done.length} step(s) before it are done and stay done. ` : ""}Fix the cause and run \`apidly apply\` again: it finds what already exists and continues.`
      );
      throw e;
    }
  }
  return done;
}

const FILE_OPT = {
  type: /** @type {const} */ ("string"),
  short: "f",
  description: "The file (default apidly.yaml in this folder; - for stdin)",
};
const MAX_OPT = {
  type: /** @type {const} */ ("string"),
  description:
    "Refuse when what would be created costs more than this many US dollars per hour",
};

/** `apidly plan --detailed-exitcode` exits with this when apply would change something (2 is a typing mistake). */
export const PLAN_CHANGES_EXIT = 3;

/** @returns {Command[]} */
export function iacCommands() {
  return [
    {
      name: "plan",
      summary:
        "Show what `apidly apply` would create, change or leave for an apidly.yaml file, and the price; changes nothing",
      usage: [
        "apidly plan [-f apidly.yaml] [--max-hourly-usd USD] [--prune] [--detailed-exitcode]",
      ],
      options: {
        file: FILE_OPT,
        "max-hourly-usd": MAX_OPT,
        prune: {
          type: "boolean",
          description:
            "Show the servers of this stack that are no longer in the file as deleted",
        },
        "detailed-exitcode": {
          type: "boolean",
          description:
            "Exit with code 3 when apply would change something, 0 when it has nothing to do (1 is a failure, 2 a typing mistake)",
        },
      },
      async run(ctx, { values, positionals }) {
        noExtra(positionals, 0);
        const { plan, name, maxHourlyMicros } = await makePlan(ctx, values);
        const prune = Boolean(values.prune);
        const hasChanges = runnable(plan.actions, prune).length > 0;
        emit(
          ctx,
          {
            ...planData(plan, prune),
            hasChanges,
            ...(maxHourlyMicros === null
              ? {}
              : { overLimit: plan.ceilingMicros > maxHourlyMicros }),
          },
          () => renderPlan(plan, { file: name, prune, maxHourlyMicros })
        );
        if (values["detailed-exitcode"] && hasChanges) {
          throw new ExitStatus(PLAN_CHANGES_EXIT);
        }
      },
    },
    {
      name: "apply",
      summary:
        "Create and change what an apidly.yaml file describes, after showing the plan and asking",
      usage: [
        "apidly apply [-f apidly.yaml] [--max-hourly-usd USD] [--prune] [--yes]",
      ],
      options: {
        file: FILE_OPT,
        "max-hourly-usd": MAX_OPT,
        prune: {
          type: "boolean",
          description:
            "Also destroy the servers that carry this stack's tag but are no longer in the file",
        },
        yes: { type: "boolean", short: "y", description: "Do not ask" },
      },
      async run(ctx, { values, positionals }) {
        noExtra(positionals, 0);
        const prune = Boolean(values.prune);
        const { spec, plan, name, maxHourlyMicros } = await makePlan(
          ctx,
          values
        );
        if (ctx.output === "table") {
          ctx.out(renderPlan(plan, { file: name, prune, maxHourlyMicros }));
        }
        if (maxHourlyMicros !== null && plan.ceilingMicros > maxHourlyMicros) {
          throw new CliError(
            `This apply would add ${showRate(plan.ceilingMicros)} per hour, over --max-hourly-usd ${showRate(maxHourlyMicros)}. Nothing was changed.`
          );
        }
        const steps = runnable(plan.actions, prune);
        if (steps.length === 0) {
          return emit(
            ctx,
            { ...planData(plan, prune), applied: [] },
            () => "\nNothing to do: the account already matches the file."
          );
        }
        const deletes = steps.filter((a) => a.op === "delete").length;
        await confirm(
          ctx,
          values,
          `\nApply ${steps.length} step(s) to stack ${spec.stack}? What is created costs ${showRate(plan.createMicros)} per hour${deletes ? `, and ${deletes} server(s) will be DESTROYED with their disks` : ""}.`
        );
        const applied = await execute(ctx, spec, steps);
        emit(
          ctx,
          { ...planData(plan, prune), applied },
          () =>
            `Done: ${applied.length} step(s). Run \`apidly plan\` to compare again, \`apidly status\` to see the servers.`
        );
      },
    },
  ];
}

/** "rtx-4090-1x" for a plan id when the plan list has it. @param {any[]} list @param {string | null | undefined} id */
const slugOf = (list, id) => {
  const x = list.find((p) => p.id === id);
  return x?.slug ?? id ?? null;
};

/**
 * The account as an apidly.yaml document: the servers of the stack and the servers in no stack yet, every volume,
 * SSH key and endpoint. Values of variables and secrets cannot be read back, so they are not written.
 * @param {Ctx} ctx @param {Record<string, any>} values
 */
export async function exportStack(ctx, values) {
  const stack = values.stack ?? "main";
  if (!/^[a-z0-9][a-z0-9-]{0,18}$/.test(stack)) {
    throw new UsageError(
      "--stack: use 1 to 19 characters of a-z, 0-9 and -, the first one a letter or digit."
    );
  }
  const tag = stackTag(stack);
  const client = api(ctx);
  const [servers, plans, templates, sshKeys] = await Promise.all([
    client.servers({}).then((r) => r.items),
    client.plans({}).then((r) => r.items),
    client.templates({}).then((r) => r.items),
    client.sshKeys({}).then((r) => r.items),
  ]);
  /** @type {string[]} */
  const notes = [];
  /** @type {any[]} */
  let volumes = [];
  try {
    volumes = (await client.volumes({})).items;
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "feature_unavailable")) {
      throw e;
    }
  }
  /** @type {any[]} */
  let endpoints = [];
  try {
    endpoints = (await client.endpoints()).endpoints ?? [];
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "feature_unavailable")) {
      throw e;
    }
  }
  const mine = servers.filter(
    (s) =>
      s.status !== "destroyed" &&
      ((s.tags ?? []).includes(tag) ||
        !(s.tags ?? []).some((/** @type {string} */ t) =>
          t.startsWith("apidly-stack:")
        ))
  );
  const seen = new Set();
  /** @type {any[]} */
  const outServers = [];
  for (const s of mine) {
    if (seen.has(s.label)) {
      notes.push(
        `Two servers are labelled "${s.label}"; only the first is written. Relabel one (apidly servers rename ID LABEL) and export again.`
      );
      continue;
    }
    seen.add(s.label);
    /** @type {any} */
    let rules = null;
    try {
      rules = (await client.automation(s.id)).rules;
    } catch {
      rules = null;
    }
    const tags = (s.tags ?? []).filter((/** @type {string} */ t) => t !== tag);
    const auto =
      rules && (rules.maxRuntimeHours !== null || rules.idle)
        ? {
            ...(rules.maxRuntimeHours === null
              ? {}
              : { after_hours: rules.maxRuntimeHours }),
            ...(rules.idle
              ? {
                  idle_minutes: rules.idle.minutes,
                  idle_below_pct: rules.idle.thresholdPct,
                }
              : {}),
          }
        : null;
    outServers.push({
      label: s.label,
      template: slugOf(templates, s.templateId),
      plan: slugOf(plans, s.planId),
      ...(Number.isInteger(s.diskGb) ? { disk_gb: s.diskGb } : {}),
      ...(s.pricing === "interruptible" ? { pricing: "interruptible" } : {}),
      ...(constraintsToFile(s.constraints)
        ? { constraints: constraintsToFile(s.constraints) }
        : {}),
      ...(auto ? { auto_stop: auto } : {}),
      ...(tags.length ? { tags: tags.slice(0, 9) } : {}),
    });
  }
  const outVolumes = [];
  for (const v of volumes.filter(
    (x) => !["deleted", "deleting"].includes(x.status)
  )) {
    if (!v.planId) {
      notes.push(
        `Volume "${v.name}" has no plan on record and was not written.`
      );
      continue;
    }
    outVolumes.push({
      name: v.name,
      size_gb: v.sizeGb,
      plan: slugOf(plans, v.planId),
    });
  }
  const outEndpoints = endpoints.map((e) => ({
    name: e.name,
    plan: slugOf(plans, e.planId),
    template: slugOf(templates, e.templateId),
    ...(Number.isInteger(e.diskGb) ? { disk_gb: e.diskGb } : {}),
    ...(Number.isInteger(e.minWorkers) ? { min_workers: e.minWorkers } : {}),
    ...(Number.isInteger(e.maxWorkers) ? { max_workers: e.maxWorkers } : {}),
    ...(Number.isInteger(e.idleSeconds) ? { idle_seconds: e.idleSeconds } : {}),
    ...(e.maxHourlySpendUsd
      ? { max_hourly_spend_usd: Number(e.maxHourlySpendUsd) }
      : {}),
    ...(e.httpPort ? { http_port: e.httpPort } : {}),
    ...(e.healthPath ? { health_path: e.healthPath } : {}),
  }));
  for (const e of endpoints) {
    if ((e.envKeys ?? []).length) {
      notes.push(
        `Endpoint "${e.name}" has the variables ${e.envKeys.join(", ")}. Their values cannot be read back; while the file has no env or secrets for it, apply leaves them as they are.`
      );
    }
  }
  const doc = {
    version: 1,
    stack,
    ...(sshKeys.length
      ? { ssh_keys: sshKeys.map((k) => ({ name: k.name })) }
      : {}),
    ...(outVolumes.length ? { volumes: outVolumes } : {}),
    ...(outServers.length ? { servers: outServers } : {}),
    ...(outEndpoints.length ? { endpoints: outEndpoints } : {}),
  };
  if (ctx.output === "json") {
    return ctx.out(toJson(doc));
  }
  const text = [
    `# yaml-language-server: $schema=${SCHEMA_URL}`,
    `# Written by \`apidly export\` on ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. Check it with \`apidly plan\`.`,
    "# Variables and secrets of servers cannot be read back; add them to new servers by hand (secrets by NAME, never values).",
    ...notes.map((n) => `# ${n}`),
    toYaml(doc),
  ].join("\n");
  if (values.out && values.out !== "-") {
    await writeFile(values.out, `${text}\n`);
    return ctx.out(
      `Wrote ${values.out} (stack ${stack}). Next: apidly plan -f ${values.out}`
    );
  }
  ctx.out(text);
}
