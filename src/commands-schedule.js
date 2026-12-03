import { CliError, UsageError } from "./errors.js";
import { localTime, renderTable } from "./format.js";
import {
  api,
  confirm,
  emit,
  idempotencyKey,
  need,
  noExtra,
  parseEnvFile,
  readText,
  secretInput,
  unknownSub,
} from "./helpers.js";
import { atShownPrice, EXPECTED_PRICE, priceOf } from "./price-guard.js";

/*
 * One-off scheduled actions (`apidly schedule`, behind `schedules.oneOff`) and secrets limited to one template or
 * endpoint (`apidly scoped-secrets`, behind `secrets.scoped`), and saved variable sets (`apidly variable-sets`, behind
 * `launch.variableSets`).
 */

/** @typedef {import("./helpers.js").Command} Command */

const YES = /** @type {const} */ ({
  type: "boolean",
  short: "y",
  description: "Do not ask",
});

const RELATIVE = /^\+(\d{1,5})(m|h|d)$/;
const UNIT_MS = /** @type {const} */ ({
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
});

/**
 * `--at`: an ISO 8601 time with a zone (`2026-12-01T22:00:00Z`, `...+01:00`) or a relative one (`+30m`, `+3h`, `+2d`).
 * Returns the ISO string in UTC.
 * @param {string | undefined} at @param {number} now
 */
export function parseAt(at, now = Date.now()) {
  if (!at) {
    throw new UsageError(
      "--at is required: a time like 2026-12-01T22:00:00Z, or +30m, +3h, +2d."
    );
  }
  const rel = RELATIVE.exec(at.trim());
  if (rel) {
    const unit = /** @type {"m" | "h" | "d"} */ (rel[2]);
    return new Date(now + Number(rel[1]) * UNIT_MS[unit]).toISOString();
  }
  // A time without a zone would silently mean the computer's zone: ask for one.
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(at.trim())) {
    throw new UsageError(
      `--at needs a time zone, like 2026-12-01T22:00:00Z or 2026-12-01T23:00:00+01:00 (got "${at}").`
    );
  }
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) {
    throw new UsageError(`--at is not a time: "${at}".`);
  }
  return new Date(ms).toISOString();
}

/** The computer's zone, for showing the time back the way it was typed. */
const localZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

/** @param {any} a */
const targetOf = (a) =>
  a.server
    ? `${a.server.name || a.server.id}`
    : a.deployment
      ? `${a.deployment.label || a.deployment.id}`
      : "-";

/** @returns {Command[]} */
export function scheduleCommands() {
  return [
    {
      name: "schedule",
      summary:
        "Schedule one action for a set time: start, stop or delete a server, or launch a saved request again",
      usage: [
        "apidly schedule ls [--server ID] [--status pending|running|done|failed|cancelled]",
        "apidly schedule stop ID --at +3h",
        "apidly schedule start ID --at 2026-12-01T08:00:00+01:00 [--tz Europe/Berlin]",
        "apidly schedule destroy ID --at TIME [--yes]",
        'apidly schedule launch REQUEST_ID --at TIME [--label "NAME"] [--expected-price USD]',
        "apidly schedule cancel ACTION_ID",
      ],
      subcommands: ["ls", "start", "stop", "destroy", "launch", "cancel"],
      options: {
        at: {
          type: "string",
          description:
            "When: an ISO 8601 time with a zone, or +30m, +3h, +2d from now",
        },
        tz: {
          type: "string",
          description:
            "Time zone the console shows the time in (default: this computer's)",
        },
        label: {
          type: "string",
          description: "launch: name of the new server",
        },
        "expected-price": EXPECTED_PRICE,
        server: { type: "string", description: "ls: only this server" },
        status: { type: "string", description: "ls: only this status" },
        "idempotency-key": {
          type: "string",
          description:
            "Your own Idempotency-Key (a retry with it never repeats)",
        },
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub = "ls", target] = positionals;
        const client = api(ctx);
        if (sub === "ls" || sub === "list") {
          noExtra(positionals, 1);
          const { scheduledActions } = await client.scheduledActions({
            ...(values.server ? { serverId: values.server } : {}),
            ...(values.status ? { status: values.status } : {}),
          });
          return emit(ctx, { scheduledActions }, () =>
            scheduledActions.length === 0
              ? "No scheduled actions. Add one with `apidly schedule stop ID --at +3h`."
              : renderTable(
                  ["ID", "ACTION", "TARGET", "WHEN", "STATUS", "RESULT"],
                  scheduledActions.map((/** @type {any} */ a) => [
                    a.id,
                    a.action,
                    targetOf(a),
                    localTime(a.runAt),
                    a.status,
                    a.resultCode ?? "",
                  ])
                )
          );
        }
        if (sub === "cancel") {
          need(positionals, 2, "scheduled action ID");
          noExtra(positionals, 2);
          const { scheduledAction } = await client.cancelScheduledAction(
            /** @type {string} */ (target)
          );
          return emit(
            ctx,
            { scheduledAction },
            () => `${scheduledAction.id}: cancelled.`
          );
        }
        if (["start", "stop", "destroy", "launch"].includes(sub)) {
          need(positionals, 2, sub === "launch" ? "request ID" : "server ID");
          noExtra(positionals, 2);
          if (values.label && sub !== "launch") {
            throw new UsageError(
              "--label is only for `apidly schedule launch`."
            );
          }
          if (values["expected-price"] !== undefined && sub !== "launch") {
            throw new UsageError(
              "--expected-price is only for `apidly schedule launch`."
            );
          }
          const runAt = parseAt(values.at);
          if (sub === "destroy") {
            await confirm(
              ctx,
              values,
              `Delete server ${target} and its disk at ${localTime(runAt)}?`
            );
          }
          const key = idempotencyKey(values["idempotency-key"]);
          /** @type {import("./price-guard.js").ShownPrice} */
          let agreed = {};
          if (sub === "launch" && values["expected-price"] === undefined) {
            // At most the price of the request it repeats, now and at the scheduled time.
            const { deployment } = await client.deployment(
              /** @type {string} */ (target)
            );
            agreed = priceOf(deployment);
          }
          const schedule = (
            /** @type {import("./price-guard.js").ShownPrice} */ {
              shownHourlyMicros,
            }
          ) =>
            client.scheduleAction(
              {
                ...(shownHourlyMicros ? { shownHourlyMicros } : {}),
                action: sub,
                ...(sub === "launch"
                  ? { deploymentId: target }
                  : { serverId: target }),
                ...(values.label ? { label: values.label } : {}),
                runAt,
                timeZone: values.tz ?? localZone(),
              },
              key
            );
          const { scheduledAction } = await atShownPrice(
            ctx,
            values,
            agreed,
            schedule
          );
          return emit(
            ctx,
            { scheduledAction },
            () =>
              `${scheduledAction.id}: ${sub} ${targetOf(scheduledAction)} at ${localTime(scheduledAction.runAt)}. Cancel with \`apidly schedule cancel ${scheduledAction.id}\`.`
          );
        }
        return unknownSub("schedule", sub);
      },
    },
    {
      name: "scoped-secrets",
      summary:
        "List, set or delete secrets that only one template or endpoint can use (values are write-only)",
      usage: [
        "apidly scoped-secrets ls [--template ID | --endpoint ID]",
        'printf %s "$VALUE" | apidly scoped-secrets set NAME --template ID',
        'printf %s "$VALUE" | apidly scoped-secrets set NAME --endpoint ID',
        "apidly scoped-secrets rm SECRET_ID [--yes]",
      ],
      subcommands: ["ls", "set", "rm"],
      options: {
        template: {
          type: "string",
          description: "Only launches of this template can use it",
        },
        endpoint: {
          type: "string",
          description: "Only workers of this endpoint can use it",
        },
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub = "ls", name] = positionals;
        const client = api(ctx);
        if (values.template && values.endpoint) {
          throw new UsageError("Give --template or --endpoint, not both.");
        }
        const scope = values.template
          ? { templateId: values.template }
          : values.endpoint
            ? { endpointId: values.endpoint }
            : {};
        if (sub === "ls" || sub === "list") {
          noExtra(positionals, 1);
          const { secrets } = await client.scopedSecrets(scope);
          return emit(ctx, { secrets }, () =>
            secrets.length === 0
              ? "No scoped secrets. Create one with `apidly scoped-secrets set NAME --template ID`."
              : renderTable(
                  ["ID", "NAME", "SCOPE", "FOR", "LAST 4"],
                  secrets.map((/** @type {any} */ s) => [
                    s.id,
                    s.name,
                    s.scope.type,
                    s.scope.name || s.scope.id,
                    s.last4,
                  ])
                )
          );
        }
        if (sub === "set") {
          need(positionals, 2, "secret NAME");
          noExtra(positionals, 2);
          if (!(values.template || values.endpoint)) {
            throw new UsageError("Give --template ID or --endpoint ID.");
          }
          // The value is never an argument: it would land in shell history and the process list.
          const value = await secretInput(
            ctx,
            `Value for ${name}`,
            'Pipe it in: printf %s "$VALUE" | apidly scoped-secrets set NAME --template ID'
          );
          const res = await client.setScopedSecret({
            name: /** @type {string} */ (name),
            value,
            ...scope,
          });
          return emit(
            ctx,
            res,
            () =>
              `${res.name} for ${res.scope.type} ${res.scope.id}: ${res.created ? "created" : "updated"}.`
          );
        }
        if (sub === "rm") {
          need(positionals, 2, "scoped secret ID");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Delete scoped secret ${name}?`);
          const res = await client.deleteScopedSecret(
            /** @type {string} */ (name)
          );
          if (!res.deleted) {
            throw new CliError("The secret was not deleted.");
          }
          return emit(ctx, res, () => `${name}: deleted.`);
        }
        return unknownSub("scoped-secrets", sub);
      },
    },
    {
      name: "variable-sets",
      aliases: ["var-sets"],
      summary:
        "Save named sets of environment variables (secret values included) and attach them to a launch (values are write-only)",
      usage: [
        "apidly variable-sets [ls]",
        "apidly variable-sets show ID|NAME",
        "apidly variable-sets create NAME --env-file FILE   (KEY=VALUE lines; - reads stdin)",
        "apidly variable-sets update ID|NAME [--env-file FILE] [--unset KEY]... [--name NEW_NAME]",
        "apidly variable-sets rm ID|NAME [--yes]",
        "apidly deploy ... --var-set NAME [--var-set NAME2]   (attach at launch; a --env of the same name wins)",
      ],
      subcommands: ["ls", "show", "create", "update", "rm"],
      options: {
        "env-file": {
          type: "string",
          description:
            "create, update: file of KEY=VALUE lines (- reads stdin); values are never taken from arguments. For stdin write `--envfile -`: the same option, because newer Node reads `--env-file` itself.",
        },
        unset: {
          type: "string",
          multiple: true,
          description: "update: remove this variable from the set",
        },
        name: { type: "string", description: "update: rename the set" },
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub = "ls", ref] = positionals;
        const client = api(ctx);
        const names = (/** @type {any} */ s) => s.variableNames.join(", ");
        if (sub === "ls" || sub === "list") {
          noExtra(positionals, 1);
          const { variableSets } = await client.variableSets();
          return emit(ctx, { variableSets }, () =>
            variableSets.length === 0
              ? "No variable sets. Save one with `apidly variable-sets create NAME --env-file FILE`."
              : renderTable(
                  ["ID", "NAME", "VARIABLES"],
                  variableSets.map((/** @type {any} */ s) => [
                    s.id,
                    s.name,
                    names(s),
                  ])
                )
          );
        }
        if (sub === "show") {
          need(positionals, 2, "variable set ID or NAME");
          noExtra(positionals, 2);
          const { variableSet } = await client.variableSet(
            /** @type {string} */ (ref)
          );
          return emit(
            ctx,
            { variableSet },
            () =>
              `${variableSet.name} (${variableSet.id}): ${names(variableSet)}\nValues are write-only and never shown.`
          );
        }
        const readVars = async () =>
          values["env-file"]
            ? parseEnvFile(await readText(ctx, String(values["env-file"])))
            : null;
        if (sub === "create") {
          need(positionals, 2, "variable set NAME");
          noExtra(positionals, 2);
          const variables = await readVars();
          if (!(variables && Object.keys(variables).length)) {
            throw new UsageError(
              "Give the variables with --env-file FILE (KEY=VALUE lines; --envfile - for stdin)."
            );
          }
          const { variableSet } = await client.createVariableSet({
            name: ref,
            variables,
          });
          return emit(
            ctx,
            { variableSet },
            () =>
              `Saved ${variableSet.name} (${variableSet.id}) with ${variableSet.variableNames.length} variable(s). Attach it with \`apidly deploy ... --var-set ${variableSet.name}\`.`
          );
        }
        if (sub === "update") {
          need(positionals, 2, "variable set ID or NAME");
          noExtra(positionals, 2);
          /** @type {Record<string, string | null>} */
          const variables = { ...((await readVars()) ?? {}) };
          for (const k of values.unset ?? []) {
            variables[k] = null;
          }
          const body = {
            ...(Object.keys(variables).length ? { variables } : {}),
            ...(values.name ? { name: String(values.name) } : {}),
          };
          if (Object.keys(body).length === 0) {
            throw new UsageError("Give --env-file, --unset or --name.");
          }
          const { variableSet } = await client.updateVariableSet(
            /** @type {string} */ (ref),
            body
          );
          return emit(
            ctx,
            { variableSet },
            () => `${variableSet.name}: ${names(variableSet)}`
          );
        }
        if (sub === "rm") {
          need(positionals, 2, "variable set ID or NAME");
          noExtra(positionals, 2);
          await confirm(
            ctx,
            values,
            `Delete variable set ${ref}? Requests already made keep their values.`
          );
          const res = await client.deleteVariableSet(
            /** @type {string} */ (ref)
          );
          return emit(ctx, res, () => `${ref}: deleted.`);
        }
        return unknownSub("variable-sets", sub);
      },
    },
  ];
}
