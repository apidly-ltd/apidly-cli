import { writeFile } from "node:fs/promises";
import { loadTest } from "./commands-loadtest.js";
import {
  checkProfileName,
  loadConfig,
  saveConfig,
  withProfile,
} from "./config.js";
import { ApiError, CliError, ExitStatus, UsageError } from "./errors.js";
import {
  balanceMoney,
  money,
  rate,
  renderKv,
  renderTable,
  runway,
  toJson,
} from "./format.js";
import {
  api,
  assertSafeSshTarget,
  buildConstraints,
  CONSTRAINT_OPTIONS,
  confirm,
  dollarsToCents,
  emit,
  flatLines,
  idempotencyKey,
  intFlag,
  LIST_OPTIONS,
  microsToUsd,
  moreHint,
  need,
  noExtra,
  onOff,
  pageArgs,
  parseEnvFile,
  parseEnvPairs,
  readJsonInput,
  readText,
  resolvePlan,
  resolveTemplate,
  secretInput,
  toNumber,
  unknownSub,
  usdToMicros,
  waitForServer,
} from "./helpers.js";
import {
  atShownPrice,
  EXPECTED_PRICE,
  listedPrice,
  needsOf,
  shownOf,
} from "./price-guard.js";

/** @typedef {import("./helpers.js").Command} Command */
/** @typedef {import("./helpers.js").Ctx} Ctx */

/** @param {any} w */
const workerState = (w) =>
  w.warm ? "warm" : w.ready ? "ready" : w.draining ? "draining" : "not ready";

/** One worker of an endpoint as a short line: id, state, load and price. @param {any} w */
function workerLine(w) {
  const price = w.hourlyPriceUsd ?? null;
  return [
    w.id,
    w.status ?? "",
    workerState(w),
    w.inFlight === undefined ? "" : `${w.inFlight} in flight`,
    price === null ? "" : `$${Number(price).toFixed(4)}/h`,
  ]
    .filter((x) => x !== "")
    .join("  ");
}

/** The workers of an endpoint as a table. @param {any[]} workers */
function workersTable(workers) {
  return workers.length === 0
    ? "No workers."
    : renderTable(
        ["ID", "STATUS", "STATE", "IN FLIGHT", "REQUESTS", "PRICE/H"],
        workers.map((w) => [
          w.id,
          w.status,
          workerState(w),
          w.inFlight,
          w.requests,
          w.hourlyPriceUsd === undefined || w.hourlyPriceUsd === null
            ? null
            : `$${Number(w.hourlyPriceUsd).toFixed(4)}`,
        ])
      );
}

const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

/** `--frequency`, `--weekday`, `--hour`, `--ends` of `transfers schedule` as the API body fields (all UTC). */
function scheduleTiming(/** @type {Record<string, any>} */ values) {
  /** @type {Record<string, unknown>} */
  const out = {};
  const frequency = values.frequency;
  if (frequency !== undefined) {
    if (!["hourly", "daily", "weekly"].includes(frequency)) {
      throw new UsageError("--frequency must be hourly, daily or weekly.");
    }
    out.frequency = frequency;
  }
  if (values.weekday !== undefined) {
    const raw = String(values.weekday).toLowerCase();
    const byName = WEEKDAYS.findIndex(
      (d) => d === raw || d.slice(0, 3) === raw
    );
    const day = byName >= 0 ? byName : Number(raw);
    if (!(Number.isInteger(day) && day >= 0 && day <= 6)) {
      throw new UsageError(
        `--weekday needs sunday to saturday (or 0 to 6), got "${values.weekday}".`
      );
    }
    out.weekday = day;
  }
  if (values.hour !== undefined) {
    const h = toNumber(values.hour, "--hour");
    if (!(Number.isInteger(h) && h >= 0 && h <= 23)) {
      throw new UsageError("--hour must be a whole number from 0 to 23 (UTC).");
    }
    out.hourUtc = h;
  }
  if (values.ends !== undefined) {
    const at = new Date(values.ends);
    if (Number.isNaN(at.getTime())) {
      throw new UsageError(
        `--ends needs a date and time such as 2026-12-31T23:59:59Z, got "${values.ends}".`
      );
    }
    out.endsAt = at.toISOString();
  }
  if (out.frequency === "weekly" && out.weekday === undefined) {
    throw new UsageError("A weekly backup needs --weekday.");
  }
  if (out.frequency === "weekly" && out.hourUtc === undefined) {
    throw new UsageError("A weekly backup needs --hour (UTC).");
  }
  if (out.frequency !== "weekly" && out.weekday !== undefined) {
    throw new UsageError("--weekday is only for --frequency weekly.");
  }
  if (out.frequency === "hourly" && out.hourUtc !== undefined) {
    throw new UsageError("--hour is not used by an hourly backup.");
  }
  return out;
}

/** "hourly", "daily 02:00", "weekly monday 02:00" (UTC). */
function describeWhen(/** @type {Record<string, any>} */ s) {
  const f = s.frequency ?? "daily";
  const hh =
    s.hourUtc === null || s.hourUtc === undefined
      ? ""
      : ` ${String(s.hourUtc).padStart(2, "0")}:00`;
  const day = f === "weekly" ? ` ${WEEKDAYS[s.weekday ?? 0]}` : "";
  return `${f}${day}${f === "hourly" ? "" : hh}`;
}

const when = (/** @type {string | null | undefined} */ s) =>
  s?.slice(0, 16).replace("T", " ");
const YES = /** @type {const} */ ({
  type: "boolean",
  short: "y",
  description: "Do not ask",
});

/**
 * @param {Ctx} ctx @param {string} key @param {any[]} items @param {string | null} nextCursor
 * @param {string} empty @param {string[]} headers @param {(item: any) => (string | number | null | undefined)[]} row
 * @param {Record<string, unknown>} [extra] further top-level fields of the API answer, kept in the JSON output
 */
function listOut(ctx, key, items, nextCursor, empty, headers, row, extra = {}) {
  emit(ctx, { [key]: items, ...extra, nextCursor }, () =>
    items.length === 0 ? empty : renderTable(headers, items.map(row))
  );
  moreHint(ctx, nextCursor);
}

/** "SERVER:PATH" to its two halves. @param {string} v @param {string} what */
function splitRef(v, what) {
  const i = v.indexOf(":");
  if (i < 1 || i === v.length - 1) {
    throw new UsageError(`${what} must look like ID:/path, got "${v}".`);
  }
  return [v.slice(0, i), v.slice(i + 1)];
}

/** Relative ("30d", "12h") or absolute date to an ISO timestamp. @param {string} v */
export function parseExpiry(v, now = Date.now()) {
  const rel = /^(\d+)([dh])$/.exec(v);
  if (rel) {
    const ms = Number(rel[1]) * (rel[2] === "d" ? 86_400_000 : 3_600_000);
    return new Date(now + ms).toISOString();
  }
  const d = /^\d{4}-\d{2}-\d{2}$/.test(v)
    ? new Date(`${v}T00:00:00Z`)
    : new Date(v);
  if (Number.isNaN(d.getTime())) {
    throw new UsageError(
      `--expires needs 30d, 12h, a date like 2027-01-31 or an ISO timestamp, got "${v}".`
    );
  }
  return d.toISOString();
}

/** Rotation overlap ("0", "45", "30m", "1h", "24h") to whole minutes, 0 to 1440. @param {string} v */
export function parseGrace(v) {
  const m = /^(\d+)([mh]?)$/.exec(v.trim());
  const minutes = m ? Number(m[1]) * (m[2] === "h" ? 60 : 1) : Number.NaN;
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
    throw new UsageError(
      `--grace needs minutes (0 to 1440) or hours like 1h (up to 24h), got "${v}".`
    );
  }
  return minutes;
}

/** Plain words for an endpoint's `pausedReason`; an unknown code is shown as sent. */
const PAUSE_REASONS = /** @type {Record<string, string>} */ ({
  manual: "paused by you",
  runway: "balance would last under an hour",
  failures: "three worker requests in a row failed",
  spend_cap: "monthly spending cap reached",
  spend_cap_new_month: "resumed when a new month started below the cap",
  staff:
    "serverless was switched off for the organization; it resumes when access comes back",
});

/** @param {string} code */
function pauseReasonText(code) {
  return PAUSE_REASONS[code] ? `${code}: ${PAUSE_REASONS[code]}` : code;
}

/** Where an endpoint's key limit is explained. */
const KEY_LIMIT_DOCS = "https://apidly.com/docs/spending-limits";
/** Said next to an endpoint whose API key reached its monthly limit (`keyLimit.reached`). */
const KEY_LIMIT_NOTE = "no new workers: its API key reached its monthly limit";

/** @param {any} ep */
function endpointLine(ep) {
  const limited = ep.keyLimit?.reached === true ? `, ${KEY_LIMIT_NOTE}` : "";
  return `${ep.id}: ${ep.name}, ${ep.status}${ep.pausedReason ? ` (${pauseReasonText(ep.pausedReason)})` : ""}, workers ${ep.minWorkers ?? 0}-${ep.maxWorkers ?? "?"}${limited}`;
}

/** The line under the endpoints table that explains the rows marked as limited; empty when none is. @param {any[]} list */
function keyLimitFooter(list) {
  return list.some((e) => e.keyLimit?.reached === true)
    ? `\nMarked endpoints start no new workers: the API key they count toward reached its monthly limit. Workers already running keep serving. Raise the key's limit (apidly limits, or API keys in the console) or wait for the new month. ${KEY_LIMIT_DOCS}`
    : "";
}

/** @returns {Command[]} */
export function resourceCommands() {
  return [
    {
      name: "automation",
      summary: "Read, set or clear a server's automation rules",
      usage: [
        "apidly automation get ID",
        "apidly automation set ID [--max-runtime-hours H] [--idle-threshold PCT --idle-minutes M] [--destroy-at TIME] [--stop-at TIME | --stop-after-hours H] [--spend-cap USD] [--schedule-file FILE.json] [--clear RULE ...]",
        "apidly automation clear ID [--yes]",
        "apidly automation calendar ID [--weeks N] [--out FILE.ics]   (planned starts and stops for a calendar app)",
      ],
      subcommands: ["get", "set", "clear", "calendar"],
      options: {
        weeks: {
          type: "string",
          description: "calendar: how many weeks ahead (1 to 12, default 4)",
        },
        out: {
          type: "string",
          description: "calendar: write to this file (default: print it)",
        },
        "max-runtime-hours": {
          type: "string",
          description: "Stop after this many hours (0.25 to 2160)",
        },
        "idle-threshold": {
          type: "string",
          description: "GPU use below this percent (1 to 50) counts as idle",
        },
        "idle-minutes": {
          type: "string",
          description: "Minutes idle before stopping (10 to 1440)",
        },
        "destroy-at": {
          type: "string",
          description: "Destroy at this time (ISO timestamp ending in Z)",
        },
        "stop-at": {
          type: "string",
          description:
            "Stop the server at this time (ISO timestamp ending in Z; it must be at least a minute ahead)",
        },
        "stop-after-hours": {
          type: "string",
          description:
            "Stop the server this many hours from now (same rule as --stop-at)",
        },
        "spend-cap": {
          type: "string",
          description: "Stop after this much spend in USD (0.10 and up)",
        },
        "schedule-file": {
          type: "string",
          description:
            "JSON {timezone, windows:[{days,start,stop,count?}]} (- for stdin)",
        },
        clear: {
          type: "string",
          multiple: true,
          description:
            "Remove a rule: max-runtime, idle, destroy-at, stop-at, spend-cap or schedule",
        },
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub = "get", id] = positionals;
        const client = api(ctx);
        need(positionals, 2, "server ID");
        noExtra(positionals, 2);
        const sid = /** @type {string} */ (id);
        if (sub === "calendar") {
          const weeks =
            values.weeks === undefined ? undefined : Number(values.weeks);
          if (
            weeks !== undefined &&
            !(Number.isInteger(weeks) && weeks >= 1 && weeks <= 12)
          ) {
            throw new UsageError(
              "--weeks must be a whole number from 1 to 12."
            );
          }
          const text = await client.automationCalendar(sid, weeks);
          if (values.out && values.out !== "-") {
            await writeFile(values.out, text);
            return emit(ctx, { file: values.out }, () => `Wrote ${values.out}`);
          }
          return ctx.out(text.replace(/\r?\n$/, ""));
        }
        if (sub === "get") {
          const { rules: r } = await client.automation(sid);
          return emit(ctx, { rules: r }, () =>
            renderKv([
              [
                "Max runtime",
                r.maxRuntimeHours ? `${r.maxRuntimeHours} hours` : null,
              ],
              [
                "Idle stop",
                r.idle
                  ? `below ${r.idle.thresholdPct}% for ${r.idle.minutes} min`
                  : null,
              ],
              ["Stop at", r.stopAt],
              ["Destroy at", r.destroyAt],
              [
                "Spend cap",
                r.spendCapCents
                  ? money((r.spendCapCents / 100).toFixed(2))
                  : null,
              ],
              ["Schedule", r.schedule ? toJson(r.schedule) : null],
              [
                "Last fired",
                r.lastFired?.kind
                  ? `${r.lastFired.kind} at ${r.lastFired.at}`
                  : null,
              ],
            ])
          );
        }
        if (sub === "clear") {
          await confirm(ctx, values, `Clear every automation rule of ${sid}?`);
          const res = await client.clearAutomation(sid);
          return emit(ctx, res, () => `${sid}: automation cleared.`);
        }
        if (sub !== "set") {
          unknownSub("automation", sub);
        }
        /** @type {Record<string, unknown>} */
        const body = {};
        const hours = values["max-runtime-hours"];
        if (hours !== undefined) {
          body.maxRuntimeHours = toNumber(hours, "--max-runtime-hours");
        }
        if (
          values["idle-threshold"] !== undefined ||
          values["idle-minutes"] !== undefined
        ) {
          if (
            values["idle-threshold"] === undefined ||
            values["idle-minutes"] === undefined
          ) {
            throw new UsageError(
              "--idle-threshold and --idle-minutes go together."
            );
          }
          body.idle = {
            thresholdPct: intFlag(values, "idle-threshold", 1, 50),
            minutes: intFlag(values, "idle-minutes", 10, 1440),
          };
        }
        if (values["destroy-at"] !== undefined) {
          body.destroyAt = new Date(values["destroy-at"]).toISOString();
        }
        if (
          values["stop-at"] !== undefined &&
          values["stop-after-hours"] !== undefined
        ) {
          throw new UsageError(
            "Use --stop-at or --stop-after-hours, not both."
          );
        }
        if (values["stop-at"] !== undefined) {
          const at = new Date(values["stop-at"]);
          if (Number.isNaN(at.getTime())) {
            throw new UsageError(
              `--stop-at needs a date and time such as 2026-12-01T18:00:00Z, got "${values["stop-at"]}".`
            );
          }
          body.stopAt = at.toISOString();
        }
        if (values["stop-after-hours"] !== undefined) {
          const h = toNumber(values["stop-after-hours"], "--stop-after-hours");
          if (!(h > 0)) {
            throw new UsageError("--stop-after-hours must be above 0.");
          }
          body.stopAt = new Date(Date.now() + h * 3_600_000).toISOString();
        }
        if (values["spend-cap"] !== undefined) {
          body.spendCapCents = dollarsToCents(
            values["spend-cap"],
            "--spend-cap"
          );
        }
        if (values["schedule-file"] !== undefined) {
          body.schedule = await readJsonInput(
            ctx,
            values["schedule-file"],
            "--schedule-file"
          );
        }
        /** @type {Record<string, string>} */
        const fields = {
          "max-runtime": "maxRuntimeHours",
          idle: "idle",
          "destroy-at": "destroyAt",
          "stop-at": "stopAt",
          "spend-cap": "spendCapCents",
          schedule: "schedule",
        };
        for (const c of values.clear ?? []) {
          if (!fields[c]) {
            throw new UsageError(
              `--clear takes ${Object.keys(fields).join(", ")}, got "${c}".`
            );
          }
          body[/** @type {string} */ (fields[c])] = null;
        }
        if (Object.keys(body).length === 0) {
          throw new UsageError(
            "Nothing to set. Pass at least one rule flag or --clear."
          );
        }
        const res = await client.setAutomation(sid, body);
        emit(ctx, res, () => `${sid}: automation updated.`);
      },
    },
    {
      name: "quote",
      summary:
        "Price the reserved terms (1, 3 or 6 months) for a running server",
      usage: ["apidly quote ID"],
      async run(ctx, { positionals }) {
        need(positionals, 1, "server ID");
        noExtra(positionals, 1);
        const { quote } = await api(ctx).quote(
          /** @type {string} */ (positionals[0])
        );
        emit(
          ctx,
          { quote },
          () =>
            `${renderTable(
              [
                "MONTHS",
                "ENDS",
                "NORMAL/H",
                "RESERVED/H",
                "TOTAL",
                "SAVING",
                "NOTE",
              ],
              quote.terms.map((/** @type {any} */ t) => [
                t.months,
                t.endsAt?.slice(0, 10),
                rate(t.hourlyPriceUsd),
                rate(t.reservedHourlyUsd),
                money(t.totalUsd),
                money(t.savingUsd),
                [
                  t.beyondAvailability ? "past host availability" : "",
                  t.canAfford ? "" : "balance too low",
                ]
                  .filter(Boolean)
                  .join(", "),
              ])
            )}\nBalance: ${balanceMoney(quote.balanceUsd)}`
        );
      },
    },
    {
      name: "reserve",
      summary:
        "Reserve a running server for 1, 3 or 6 months at a lower hourly price",
      usage: [
        "apidly reserve ID --months 1|3|6 --accept-terms [--accept-expiry] [--expected-total USD] [--idempotency-key KEY] [--yes]",
      ],
      options: {
        months: { type: "string", description: "Term length: 1, 3 or 6" },
        "accept-terms": {
          type: "boolean",
          description: "Confirm you read the reservation terms in the console",
        },
        "accept-expiry": {
          type: "boolean",
          description:
            "Accept a term that ends after the hardware's availability",
        },
        "expected-total": {
          type: "string",
          description:
            "Refuse if the total differs from this USD amount (default: the quoted total)",
        },
        "idempotency-key": {
          type: "string",
          description: "Reuse to make a retry safe (default: random)",
        },
        yes: { ...YES, description: "Do not ask for confirmation" },
      },
      async run(ctx, { values, positionals }) {
        need(positionals, 1, "server ID");
        noExtra(positionals, 1);
        const sid = /** @type {string} */ (positionals[0]);
        const months = intFlag(values, "months", 1, 6);
        if (![1, 3, 6].includes(/** @type {number} */ (months))) {
          throw new UsageError("--months must be 1, 3 or 6.");
        }
        if (!values["accept-terms"]) {
          throw new UsageError(
            "Reserving needs your acceptance of the terms. Read them in the console, then pass --accept-terms."
          );
        }
        const client = api(ctx);
        const { quote } = await client.quote(sid);
        const term = quote.terms.find(
          (/** @type {any} */ t) => t.months === months
        );
        if (!term) {
          throw new CliError(`No ${months}-month term is offered for ${sid}.`);
        }
        ctx.err(
          `Reserve ${sid} for ${months} month(s) until ${term.endsAt?.slice(0, 10)}: ${money(term.totalUsd)} up front, ${rate(term.reservedHourlyUsd)}/h instead of ${rate(term.hourlyPriceUsd)}/h.`
        );
        await confirm(ctx, values, "Reserve and pay now?");
        const { reservation } = await client.reserve(
          sid,
          {
            months,
            expectedTotalMicros:
              values["expected-total"] === undefined
                ? term.totalMicros
                : usdToMicros(values["expected-total"], "--expected-total"),
            acceptTerms: true,
            ...(values["accept-expiry"] ? { acceptExpiry: true } : {}),
          },
          idempotencyKey(values["idempotency-key"])
        );
        emit(
          ctx,
          { reservation },
          () =>
            `Reservation ${reservation.id} ${reservation.status}: ${sid} until ${reservation.endsAt?.slice(0, 10)}, paid ${money(reservation.prepaidUsd)}.`
        );
      },
    },
    {
      name: "extend",
      summary:
        "Add 1, 3 or 6 months to a server's active reservation (priced by `apidly quote ID`)",
      usage: [
        "apidly extend ID --months 1|3|6 --accept-terms [--accept-expiry] [--expected-total USD] [--idempotency-key KEY] [--yes]",
      ],
      options: {
        months: { type: "string", description: "Term to add: 1, 3 or 6" },
        "accept-terms": {
          type: "boolean",
          description: "Confirm you read the reservation terms in the console",
        },
        "accept-expiry": {
          type: "boolean",
          description:
            "Accept a term that ends after the hardware's availability",
        },
        "expected-total": {
          type: "string",
          description:
            "Refuse if the total differs from this USD amount (default: the quoted total)",
        },
        "idempotency-key": {
          type: "string",
          description: "Reuse to make a retry safe (default: random)",
        },
        yes: { ...YES, description: "Do not ask for confirmation" },
      },
      async run(ctx, { values, positionals }) {
        need(positionals, 1, "server ID");
        noExtra(positionals, 1);
        const sid = /** @type {string} */ (positionals[0]);
        const months = intFlag(values, "months", 1, 6);
        if (![1, 3, 6].includes(/** @type {number} */ (months))) {
          throw new UsageError("--months must be 1, 3 or 6.");
        }
        if (!values["accept-terms"]) {
          throw new UsageError(
            "Extending needs your acceptance of the terms. Read them in the console, then pass --accept-terms."
          );
        }
        const client = api(ctx);
        const { quote } = await client.quote(sid);
        if (!quote.extends) {
          throw new CliError(
            `${sid} has no active reservation to extend. Use \`apidly reserve\` instead.`
          );
        }
        const term = quote.terms.find(
          (/** @type {any} */ t) => t.months === months
        );
        if (!term) {
          throw new CliError(
            `No ${months}-month extension is offered for ${sid}.`
          );
        }
        ctx.err(
          `Extend ${sid} by ${months} month(s) to ${term.endsAt?.slice(0, 10)}: ${money(term.totalUsd)} up front, ${rate(term.reservedHourlyUsd)}/h instead of ${rate(term.hourlyPriceUsd)}/h.`
        );
        await confirm(ctx, values, "Extend and pay now?");
        const { reservation } = await client.extend(
          sid,
          {
            months,
            expectedTotalMicros:
              values["expected-total"] === undefined
                ? term.totalMicros
                : usdToMicros(values["expected-total"], "--expected-total"),
            acceptTerms: true,
            ...(values["accept-expiry"] ? { acceptExpiry: true } : {}),
          },
          idempotencyKey(values["idempotency-key"])
        );
        emit(
          ctx,
          { reservation },
          () =>
            `Reservation ${reservation.id} ${reservation.status}: ${sid} now until ${reservation.endsAt?.slice(0, 10)}, paid in total ${money(reservation.prepaidUsd)}.`
        );
      },
    },
    {
      name: "reservations",
      summary: "List reserved terms, or end one early",
      usage: [
        "apidly reservations [--status STATUS] [--limit N | --all]",
        "apidly reservations cancel-quote ID",
        "apidly reservations cancel ID [--idempotency-key KEY] [--yes]",
      ],
      subcommands: ["cancel-quote", "cancel"],
      options: {
        ...LIST_OPTIONS,
        "idempotency-key": {
          type: "string",
          description: "cancel: reuse a key to make a retry safe",
        },
        yes: YES,
        status: {
          type: "string",
          description:
            "pending, active, expired, ended_early, machine_failed or failed",
        },
      },
      async run(ctx, { values, positionals }) {
        const [sub, rid] = positionals;
        if (sub === "cancel-quote" || sub === "cancel") {
          need(positionals, 2, "reservation ID");
          noExtra(positionals, 2);
          const client = api(ctx);
          const { quote } = await client.quoteCancelReservation(
            /** @type {string} */ (rid)
          );
          const summary = `Ending ${rid} now: refund ${money(quote.refundUsd ?? quote.refundMicros / 1e6)} (unused ${money(quote.unusedUsd ?? quote.unusedMicros / 1e6)}, discount already received ${money(quote.discountReceivedUsd ?? quote.discountReceivedMicros / 1e6)}).`;
          if (sub === "cancel-quote") {
            return emit(ctx, { quote }, () => summary);
          }
          if (!quote.allowed) {
            throw new CliError(
              "Ending this reservation early is not allowed under the current policy."
            );
          }
          await confirm(ctx, values, `${summary} Go ahead?`);
          const res = await client.cancelReservation(
            /** @type {string} */ (rid),
            {
              expectedRefundMicros: quote.refundMicros,
              quotedAt: quote.quotedAt,
            },
            idempotencyKey(values["idempotency-key"])
          );
          return emit(
            ctx,
            res,
            () => `${rid}: ended. Credited ${money(res.creditedUsd)}.`
          );
        }
        if (sub !== undefined) {
          unknownSub("reservations", sub);
        }
        const { items, nextCursor, raw } = await api(ctx).reservations(
          { status: values.status },
          pageArgs(values)
        );
        if (raw?.enabled === false) {
          // Reserved pricing is off: terms already held are still listed, read-only.
          ctx.err(
            "Reserving new terms is not available on your account right now. Terms you already hold are listed below."
          );
        }
        listOut(
          ctx,
          "reservations",
          items,
          nextCursor,
          "No reservations.",
          ["ID", "SERVER", "STATUS", "TERM", "ENDS", "PAID", "RESERVED/H"],
          (r) => [
            r.id,
            r.serverLabel ?? r.serverId,
            r.status,
            `${r.termMonths} mo`,
            r.endsAt?.slice(0, 10),
            money(r.prepaidUsd),
            rate(r.reservedHourlyUsd),
          ]
        );
      },
    },
    {
      name: "volumes",
      summary: "List, show, create, price, rename or delete persistent volumes",
      usage: [
        "apidly volumes [--limit N | --all]",
        "apidly volumes show ID",
        'apidly volumes options SIZE_GB [--plan PLAN]   ("offers" is its deprecated name)',
        "apidly volumes create NAME --size GB --plan PLAN [--yes]",
        "apidly volumes availability ID",
        "apidly volumes fit PLAN_SLUG   (free volumes a server of this plan can mount)",
        "apidly volumes rename ID NAME",
        "apidly volumes clone ID [--size GB] [--name NAME] [--plan PLAN] [--yes]   (a new volume with a copy of the data; --offer is the same as --plan)",
        "apidly volumes rm ID [--yes]",
        "apidly volumes import ID (--url URL | --hf REPO [--prefix FOLDER] | --hf-connection CONNECTION_ID | --bucket CONNECTION_ID --path PATH) [--folder PATH] [--max-minutes N] [--yes]",
        "apidly volumes upload ID LOCAL_PATH [--dest DIR] [--plan PLAN] [--ssh-key ID] [-i KEYFILE] [-r] [--yes]   (a short-lived server you pay for; destroyed after)",
      ],
      subcommands: [
        "show",
        "options",
        "offers",
        "create",
        "availability",
        "fit",
        "rename",
        "clone",
        "rm",
        "import",
        "upload",
      ],
      options: {
        ...LIST_OPTIONS,
        size: { type: "string", description: "Size in GB, 10 to 2000" },
        plan: {
          type: "string",
          description:
            "GPU plan (id or slug) the volume is for: it is created on hardware that offers this plan, and servers with it run there",
        },
        region: {
          type: "string",
          description:
            "No longer used for create (a volume is placed by --plan)",
        },
        name: {
          type: "string",
          description:
            'clone: name of the new volume (default the source\'s name with " copy")',
        },
        offer: {
          type: "string",
          description: "clone: the same as --plan",
        },
        url: {
          type: "string",
          description: "import: a public https:// address to download",
        },
        "file-name": {
          type: "string",
          description: "import --url: file name in the volume",
        },
        sha256: {
          type: "string",
          description: "import --url: expected SHA-256 of the file",
        },
        hf: {
          type: "string",
          description: "import: a Hugging Face repository id (owner/name)",
        },
        dataset: {
          type: "boolean",
          description: "import --hf: the repository is a dataset",
        },
        revision: {
          type: "string",
          description: "import --hf: branch, tag or commit (default main)",
        },
        "token-secret": {
          type: "string",
          description:
            "import --hf: name of a secret holding an access token (gated or private repositories)",
        },
        "hf-connection": {
          type: "string",
          description:
            "import: id of a Hugging Face connection (its repository, revision, folder and saved token are used)",
        },
        prefix: {
          type: "string",
          description: "import --hf: folder inside the repository",
        },
        bucket: {
          type: "string",
          description: "import: id of the connection to your bucket",
        },
        path: {
          type: "string",
          description: "import --bucket: folder inside the bucket",
        },
        folder: {
          type: "string",
          description: "import: folder inside the volume (default its root)",
        },
        "expected-gb": {
          type: "string",
          description: "import: expected size in GB, for the estimate",
        },
        "max-minutes": {
          type: "string",
          description:
            "import: the import server is destroyed after this many minutes (10 to 360, default 60)",
        },
        dest: {
          type: "string",
          description: "upload: folder inside the volume (default its root)",
        },
        template: {
          type: "string",
          description:
            "upload: template of the short-lived server (default ubuntu-cuda)",
        },
        "ssh-key": {
          type: "string",
          multiple: true,
          description:
            "upload: SSH key id for the short-lived server (default: the organization's default keys, or your only key)",
        },
        identity: {
          type: "string",
          short: "i",
          description: "upload: private key file passed to scp -i",
        },
        recursive: {
          type: "boolean",
          short: "r",
          description: "upload: copy a directory",
        },
        timeout: {
          type: "string",
          description:
            "upload: seconds to wait for the short-lived server to start (default 600)",
        },
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub, arg] = positionals;
        const client = api(ctx);
        const row = (/** @type {any} */ v) => [
          v.id,
          v.name,
          `${v.sizeGb} GB`,
          v.region,
          v.status,
          v.instanceId,
          rate(v.hourlyPriceUsd),
        ];
        const headers = [
          "ID",
          "NAME",
          "SIZE",
          "REGION",
          "STATUS",
          "SERVER",
          "PRICE/H",
        ];
        if (sub === "show") {
          need(positionals, 2, "volume ID");
          noExtra(positionals, 2);
          const { volume } = await client.volume(/** @type {string} */ (arg));
          return emit(ctx, { volume }, () =>
            renderTable(headers, [row(volume)])
          );
        }
        if (sub === "fit") {
          need(positionals, 2, "plan slug");
          noExtra(positionals, 2);
          const res = await client.volumeFit(/** @type {string} */ (arg));
          return emit(ctx, res, () =>
            res.fits.length === 0
              ? `None of your ${res.checked} free volume(s) can be mounted by this plan now.`
              : res.fits.join("\n")
          );
        }
        // `offers`: deprecated name of `options` (calls the deprecated path GET /volumes/offers), accepted until 2027-05-31.
        if (sub === "options" || sub === "offers") {
          need(positionals, 2, "size in GB");
          noExtra(positionals, 2);
          const size = Math.trunc(
            toNumber(/** @type {string} */ (arg), "SIZE_GB")
          );
          const offers = await (sub === "offers"
            ? client.volumeOffers
            : client.volumeOptions)(
            size,
            /** @type {string | undefined} */ (values.plan)
          );
          if (offers.offer) {
            const o = offers.offer;
            return emit(ctx, offers, () =>
              renderTable(
                ["PLAN", "REGION", "PRICE/H", "PRICE/MONTH", "PER GB/MONTH"],
                [
                  [
                    o.planId,
                    o.region,
                    rate(o.hourlyUsd ?? microsToUsd(o.hourlyMicros)),
                    money(o.monthlyUsd ?? microsToUsd(o.monthlyMicros)),
                    money(o.perGbMonthUsd ?? microsToUsd(o.perGbMonthMicros)),
                  ],
                ]
              )
            );
          }
          return emit(ctx, offers, () =>
            offers.regions.length === 0
              ? `No region can host a ${size} GB volume.`
              : renderTable(
                  ["REGION", "PRICE/H", "PRICE/MONTH", "MAX GB"],
                  offers.regions.map((/** @type {any} */ o) => [
                    o.region,
                    rate(o.hourlyUsd ?? microsToUsd(o.hourlyMicros)),
                    money(o.monthlyUsd ?? microsToUsd(o.monthlyMicros)),
                    o.maxSizeGb,
                  ])
                )
          );
        }
        if (sub === "create") {
          need(positionals, 2, "volume NAME");
          noExtra(positionals, 2);
          const size = intFlag(values, "size", 10, 2000);
          if (size === undefined) {
            throw new UsageError("--size GB is required (10 to 2000).");
          }
          if (typeof values.plan !== "string" || values.plan === "") {
            throw new UsageError(
              "--plan PLAN is required: a volume lives on one set of hardware, so it is created on hardware that offers the GPU plan you will use. See `apidly plans`."
            );
          }
          const { offer } = await client.volumeOptions(size, values.plan);
          ctx.err(
            `${arg}: ${size} GB for plan ${values.plan} in ${offer.region} at ${rate(offer.hourlyUsd ?? microsToUsd(offer.hourlyMicros))} per hour while it exists. Servers with this volume always run on that one host; while its GPU is in use by someone else a server cannot start until it is free (see "apidly volumes availability ID").`
          );
          await confirm(ctx, values, "Create the volume?");
          const { volume } = await client.createVolume({
            name: arg,
            sizeGb: size,
            planId: values.plan,
            shownHourlyMicros: offer.hourlyMicros,
          });
          return emit(
            ctx,
            { volume },
            () =>
              `Created volume ${volume.id} (${volume.name}) at ${rate(volume.hourlyPriceUsd)}/h.`
          );
        }
        if (sub === "availability") {
          need(positionals, 2, "volume ID");
          noExtra(positionals, 2);
          const { availability } = await client.volumeAvailability(
            /** @type {string} */ (arg)
          );
          return emit(ctx, { availability }, () =>
            [
              `${availability.volumeId}: ${availability.state}`,
              ...availability.plans.map(
                (/** @type {any} */ p) =>
                  `  ${p.slug}  ${p.name}  ${rate(p.hourlyPriceUsd ?? microsToUsd(p.hourlyPriceMicros))}/h`
              ),
            ].join("\n")
          );
        }
        if (sub === "rename") {
          need(positionals, 3, "volume ID and NAME");
          noExtra(positionals, 3);
          const { volume } = await client.renameVolume(
            /** @type {string} */ (arg),
            /** @type {string} */ (positionals[2])
          );
          return emit(
            ctx,
            { volume },
            () => `${volume.id}: renamed to ${volume.name}.`
          );
        }
        if (sub === "clone") {
          need(positionals, 2, "volume ID");
          noExtra(positionals, 2);
          const { volume: source } = await client.volume(
            /** @type {string} */ (arg)
          );
          const size = intFlag(values, "size", 10, 2000) ?? source.sizeGb;
          if (size < source.sizeGb) {
            throw new UsageError(
              `--size must be at least the source's ${source.sizeGb} GB.`
            );
          }
          const planFlag = values.plan ?? values.offer;
          const plan =
            typeof planFlag === "string" && planFlag !== ""
              ? planFlag
              : source.planId;
          if (typeof plan !== "string" || plan === "") {
            throw new UsageError(
              "--plan PLAN is required: this volume has no GPU plan, and a volume is created on hardware that offers the plan you will use. See `apidly plans`."
            );
          }
          const name =
            typeof values.name === "string" && values.name !== ""
              ? values.name
              : undefined;
          const { offer } = await client.volumeOptions(size, plan);
          ctx.err(
            `Clone ${source.name} (${source.id}) to a new ${size} GB volume for plan ${plan} in ${offer.region} at ${rate(offer.hourlyUsd ?? microsToUsd(offer.hourlyMicros))} per hour while it exists.`
          );
          await confirm(ctx, values, "Clone the volume?");
          const { volume } = await client.cloneVolume(
            source.id,
            {
              sizeGb: size,
              planId: plan,
              shownHourlyMicros: offer.hourlyMicros,
              ...(name ? { name } : {}),
            },
            idempotencyKey(undefined)
          );
          return emit(
            ctx,
            { volume },
            () =>
              `Cloned ${source.id} to volume ${volume.id} (${volume.name}) at ${rate(volume.hourlyPriceUsd)}/h.`
          );
        }
        if (sub === "rm") {
          need(positionals, 2, "volume ID");
          noExtra(positionals, 2);
          const { volume } = await client.volume(/** @type {string} */ (arg));
          if (!values.yes) {
            if (!ctx.interactive) {
              throw new UsageError(
                "Not a terminal. Pass --yes to delete without asking."
              );
            }
            const typed = await ctx.ask(
              `This deletes volume ${volume.name} (${volume.id}) and its data. Type its name to confirm: `
            );
            if (typed !== volume.name) {
              throw new CliError("Cancelled. The volume was not touched.");
            }
          }
          const res = await client.deleteVolume(volume.id, volume.name);
          return emit(ctx, res, () => `${volume.id}: deleted.`);
        }
        if (sub === "import") {
          need(positionals, 2, "volume ID");
          noExtra(positionals, 2);
          const vid = /** @type {string} */ (arg);
          const picked = ["url", "hf", "hf-connection", "bucket"].filter(
            (k) => typeof values[k] === "string" && values[k] !== ""
          );
          if (picked.length !== 1) {
            throw new UsageError(
              "Give exactly one source: --url URL, --hf REPO, --hf-connection CONNECTION_ID, or --bucket CONNECTION_ID --path PATH."
            );
          }
          /** @type {Record<string, unknown>} */
          let source;
          if (picked[0] === "url") {
            source = {
              type: "url",
              url: values.url,
              ...(values["file-name"] ? { fileName: values["file-name"] } : {}),
              ...(values.sha256 ? { sha256: values.sha256 } : {}),
            };
          } else if (picked[0] === "hf") {
            source = {
              type: "huggingface",
              repo: values.hf,
              repoType: values.dataset ? "dataset" : "model",
              ...(values.revision ? { revision: values.revision } : {}),
              ...(typeof values.prefix === "string" && values.prefix
                ? { prefix: values.prefix }
                : {}),
              ...(values["token-secret"]
                ? { tokenSecret: values["token-secret"] }
                : {}),
            };
          } else if (picked[0] === "hf-connection") {
            source = {
              type: "hf_connection",
              connectionId: values["hf-connection"],
            };
          } else {
            source = {
              type: "bucket",
              connectionId: values.bucket,
              path: typeof values.path === "string" ? values.path : "",
            };
          }
          const maxMinutes = intFlag(values, "max-minutes", 10, 360);
          const expectedGb = intFlag(values, "expected-gb", 1, 2000);
          const body = {
            source,
            ...(typeof values.folder === "string"
              ? { folder: values.folder }
              : {}),
            ...(maxMinutes === undefined ? {} : { maxMinutes }),
            ...(expectedGb === undefined ? {} : { expectedSizeGb: expectedGb }),
          };
          const { quote } = await client.importQuote(vid, body);
          ctx.err(
            `Import into ${vid}: an import host (${quote.helper.gpuModel}) on the volume's host at ${rate(quote.helperHourlyUsd ?? microsToUsd(quote.helperHourlyMicros))} per hour plus ${money(quote.dataPerGbUsd ?? microsToUsd(quote.dataPerGbMicros))} per GB downloaded. Estimate: about ${quote.estimatedMinutes} min, ${money(quote.estimatedChargeUsd ?? microsToUsd(quote.estimatedChargeMicros))}. At most ${money(quote.maxChargeUsd ?? microsToUsd(quote.maxChargeMicros))}: the import host is destroyed after ${quote.maxMinutes} min whatever happens. The volume keeps its own price.`
          );
          await confirm(ctx, values, "Start the import?");
          const res = await client.startImport(
            vid,
            { ...body, shownMaxChargeMicros: quote.maxChargeMicros },
            idempotencyKey(undefined)
          );
          return emit(
            ctx,
            res,
            () =>
              `Started import ${res.transfer.id}. Follow it with "apidly transfers show ${res.transfer.id}"; stop it with "apidly transfers cancel ${res.transfer.id}".`
          );
        }
        if (sub === "upload") {
          need(positionals, 3, "volume ID and LOCAL_PATH");
          noExtra(positionals, 3);
          return uploadToVolume(
            ctx,
            values,
            /** @type {string} */ (arg),
            /** @type {string} */ (positionals[2])
          );
        }
        if (sub !== undefined) {
          unknownSub("volumes", sub);
        }
        const { items, nextCursor, raw } = await client.volumes(
          pageArgs(values)
        );
        listOut(
          ctx,
          "volumes",
          items,
          nextCursor,
          "No volumes.",
          headers,
          row,
          {
            limits: raw?.limits,
          }
        );
      },
    },
    {
      name: "transfers",
      summary: "Copy data between servers",
      usage: [
        "apidly transfers [--limit N | --all]",
        "apidly transfers show ID",
        "apidly transfers cancel ID [--yes]",
        "apidly transfers copy SERVER:PATH SERVER:PATH",
        "apidly transfers backup SERVER:PATH CONNECTION:CLOUD_PATH [--acknowledge-insecure-host]",
        "apidly transfers restore CONNECTION:CLOUD_PATH SERVER:PATH [--acknowledge-insecure-host]",
        "apidly transfers schedules [--limit N | --all]",
        "apidly transfers schedule SERVER:PATH CONNECTION:CLOUD_PATH [--frequency hourly|daily|weekly] [--weekday DAY] [--hour 0-23] [--ends TIME]",
        "apidly transfers restore-backup TRANSFER_ID [--target SERVER] [--yes]",
        "apidly transfers unschedule ID [--yes]",
      ],
      subcommands: [
        "show",
        "cancel",
        "copy",
        "backup",
        "restore",
        "schedules",
        "schedule",
        "unschedule",
        "restore-backup",
      ],
      options: {
        ...LIST_OPTIONS,
        yes: YES,
        frequency: {
          type: "string",
          description: "schedule: hourly, daily (default) or weekly",
        },
        weekday: {
          type: "string",
          description:
            "schedule, weekly: sunday to saturday (or 0 to 6, 0 = Sunday), UTC",
        },
        hour: {
          type: "string",
          description:
            "schedule, daily and weekly: hour of the day 0-23, UTC (daily without it: 24 hours after the last backup)",
        },
        ends: {
          type: "string",
          description:
            "schedule: no backup starts after this date and time (such as 2026-12-31T23:59:59Z)",
        },
        target: {
          type: "string",
          description:
            "restore-backup: restore onto this server instead of the backup's own",
        },
        "acknowledge-insecure-host": {
          type: "boolean",
          description:
            "backup, restore: confirm that your cloud credentials may reach this server (needed only when the platform requires it)",
        },
      },
      async run(ctx, { values, positionals }) {
        const [sub, a, b] = positionals;
        const client = api(ctx);
        if (sub === "schedules") {
          noExtra(positionals, 1);
          const { items, nextCursor } = await client.transferSchedules(
            pageArgs(values)
          );
          return listOut(
            ctx,
            "schedules",
            items,
            nextCursor,
            "No backup schedules.",
            [
              "ID",
              "SERVER",
              "PATH",
              "CONNECTION",
              "CLOUD PATH",
              "WHEN (UTC)",
              "ENDS",
              "LAST RUN",
            ],
            (s) => [
              s.id,
              s.instanceId,
              s.instancePath,
              s.connectionId,
              s.cloudPath,
              describeWhen(s),
              s.endsAt ? when(s.endsAt) : "never",
              when(s.lastRunAt),
            ]
          );
        }
        if (sub === "schedule") {
          need(positionals, 3, "SERVER:PATH and CONNECTION:CLOUD_PATH");
          noExtra(positionals, 3);
          const [instanceId, instancePath] = splitRef(
            /** @type {string} */ (a),
            "SERVER:PATH"
          );
          const [connectionId, cloudPath] = splitRef(
            /** @type {string} */ (b),
            "CONNECTION:CLOUD_PATH"
          );
          const { schedule } = await client.createTransferSchedule({
            connectionId,
            instanceId,
            instancePath,
            cloudPath,
            ...scheduleTiming(values),
          });
          return emit(
            ctx,
            { schedule },
            () =>
              `Scheduled a ${schedule.frequency ?? "daily"} backup of ${schedule.instanceId}:${schedule.instancePath} (${schedule.id}).`
          );
        }
        if (sub === "unschedule") {
          need(positionals, 2, "schedule ID");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Delete backup schedule ${a}?`);
          const res = await client.deleteTransferSchedule(
            /** @type {string} */ (a)
          );
          return emit(ctx, res, () => `${a}: deleted.`);
        }
        if (sub === "restore-backup") {
          need(positionals, 2, "backup transfer ID");
          noExtra(positionals, 2);
          await confirm(
            ctx,
            values,
            `Restore backup ${a}? Files with the same name in the target folder on ${values.target ?? "the backup's own server"} are overwritten.`
          );
          const { transfer } = await client.restoreBackup(
            /** @type {string} */ (a),
            {
              ...(values.target ? { instanceId: values.target } : {}),
              ...(values["acknowledge-insecure-host"]
                ? { acknowledgeInsecureHost: true }
                : {}),
            }
          );
          return emit(
            ctx,
            { transfer },
            () => `Started ${transfer.id}: ${transfer.kind} ${transfer.status}`
          );
        }
        const line = (/** @type {any} */ t) =>
          `${t.id}: ${t.kind} ${t.status}${t.percent === null || t.percent === undefined ? "" : ` ${t.percent}%`}${t.message ? ` (${t.message})` : ""}`;
        if (sub === "show" || sub === "cancel") {
          need(positionals, 2, "transfer ID");
          noExtra(positionals, 2);
          if (sub === "cancel") {
            await confirm(ctx, values, `Cancel transfer ${a}?`);
          }
          const { transfer } =
            sub === "show"
              ? await client.transfer(/** @type {string} */ (a))
              : await client.cancelTransfer(/** @type {string} */ (a));
          return emit(ctx, { transfer }, () => line(transfer));
        }
        if (sub === "copy" || sub === "backup" || sub === "restore") {
          need(positionals, 3, "two ID:path arguments");
          noExtra(positionals, 3);
          /** @type {Record<string, unknown>} */
          let body;
          if (sub === "copy") {
            const [src, srcPath] = splitRef(
              /** @type {string} */ (a),
              "SOURCE"
            );
            const [dst, dstPath] = splitRef(
              /** @type {string} */ (b),
              "DESTINATION"
            );
            body = {
              kind: "copy",
              srcInstanceId: src,
              dstInstanceId: dst,
              srcPath,
              dstPath,
            };
          } else {
            const [server, serverPath] = splitRef(
              /** @type {string} */ (sub === "backup" ? a : b),
              "SERVER:PATH"
            );
            const [connection, cloudPath] = splitRef(
              /** @type {string} */ (sub === "backup" ? b : a),
              "CONNECTION:CLOUD_PATH"
            );
            body = {
              kind: sub,
              connectionId: connection,
              instanceId: server,
              instancePath: serverPath,
              cloudPath,
              ...(values["acknowledge-insecure-host"]
                ? { acknowledgeInsecureHost: true }
                : {}),
            };
          }
          const { transfer } = await client.startTransfer(body);
          return emit(ctx, { transfer }, () => `Started ${line(transfer)}`);
        }
        if (sub !== undefined) {
          unknownSub("transfers", sub);
        }
        const { items, nextCursor } = await client.transfers(pageArgs(values));
        listOut(
          ctx,
          "transfers",
          items,
          nextCursor,
          "No transfers.",
          ["ID", "KIND", "STATUS", "PROGRESS", "FROM", "TO", "STARTED (UTC)"],
          (t) => [
            t.id,
            t.kind,
            t.status,
            t.percent === null || t.percent === undefined
              ? ""
              : `${t.percent}%`,
            t.srcInstanceId ?? t.connectionId,
            t.dstInstanceId ?? t.connectionId,
            when(t.createdAt),
          ]
        );
      },
    },
    {
      name: "cloud-connections",
      aliases: ["cloud"],
      summary:
        "List, add or remove cloud storage connections (S3-compatible or B2)",
      usage: [
        "apidly cloud-connections [--limit N | --all]",
        'printf %s "$SECRET" | apidly cloud-connections add NAME --kind s3|b2 --bucket B --access-key-id ID [--endpoint URL] [--region R]',
        'printf %s "$HF_TOKEN" | apidly cloud-connections add NAME --kind hf --repo OWNER/NAME [--repo-type model|dataset] [--revision REV] [--prefix FOLDER]',
        "apidly cloud-connections rm ID [--yes]",
      ],
      subcommands: ["add", "rm"],
      options: {
        ...LIST_OPTIONS,
        kind: { type: "string", description: "s3, b2 or hf" },
        bucket: { type: "string", description: "Bucket name" },
        repo: {
          type: "string",
          description: "Hugging Face repository, owner/name (hf only)",
        },
        "repo-type": {
          type: "string",
          description: "model (default) or dataset (hf only)",
        },
        revision: {
          type: "string",
          description: "Branch, tag or commit; main by default (hf only)",
        },
        prefix: {
          type: "string",
          description: "Folder inside the repository (hf only)",
        },
        "access-key-id": { type: "string", description: "Access key id" },
        endpoint: {
          type: "string",
          description: "S3 endpoint URL (s3 only, required)",
        },
        region: { type: "string", description: "S3 region (s3 only)" },
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub, arg] = positionals;
        const client = api(ctx);
        if (sub === "add") {
          need(positionals, 2, "connection NAME");
          noExtra(positionals, 2);
          if (
            values.kind !== "s3" &&
            values.kind !== "b2" &&
            values.kind !== "hf"
          ) {
            throw new UsageError("--kind must be s3, b2 or hf.");
          }
          if (values.kind === "hf") {
            if (!values.repo) {
              throw new UsageError("--repo OWNER/NAME is required for hf.");
            }
            const repoType = values["repo-type"];
            if (repoType && repoType !== "model" && repoType !== "dataset") {
              throw new UsageError("--repo-type must be model or dataset.");
            }
            // The token is never an argument: it would land in shell history and the process list.
            const token = await secretInput(
              ctx,
              "Hugging Face access token",
              'Pipe it in: printf %s "$HF_TOKEN" | apidly cloud-connections add NAME --kind hf --repo OWNER/NAME'
            );
            const { connection } = await client.addCloudConnection({
              kind: "hf",
              name: arg,
              repo: values.repo,
              token,
              ...(repoType ? { repoType } : {}),
              ...(values.revision ? { revision: values.revision } : {}),
              ...(values.prefix ? { prefix: values.prefix } : {}),
            });
            return emit(
              ctx,
              { connection },
              () =>
                `Added ${connection.name} (${connection.id}), Hugging Face repository ${connection.bucket}.`
            );
          }
          if (!(values.bucket && values["access-key-id"])) {
            throw new UsageError("--bucket and --access-key-id are required.");
          }
          if (values.kind === "s3" && !values.endpoint) {
            throw new UsageError("--endpoint URL is required for s3.");
          }
          // The secret is never an argument: it would land in shell history and the process list.
          const secretAccessKey = await secretInput(
            ctx,
            "Secret access key",
            'Pipe it in: printf %s "$SECRET" | apidly cloud-connections add NAME ...'
          );
          const { connection } = await client.addCloudConnection({
            kind: values.kind,
            name: arg,
            bucket: values.bucket,
            accessKeyId: values["access-key-id"],
            secretAccessKey,
            ...(values.kind === "s3"
              ? {
                  endpoint: values.endpoint,
                  ...(values.region ? { region: values.region } : {}),
                }
              : {}),
          });
          return emit(
            ctx,
            { connection },
            () =>
              `Added ${connection.name} (${connection.id}), bucket ${connection.bucket}.`
          );
        }
        if (sub === "rm") {
          need(positionals, 2, "connection ID");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Remove cloud connection ${arg}?`);
          const res = await client.deleteCloudConnection(
            /** @type {string} */ (arg)
          );
          return emit(ctx, res, () => `${arg}: removed.`);
        }
        if (sub !== undefined) {
          unknownSub("cloud-connections", sub);
        }
        const { items, nextCursor } = await client.cloudConnections(
          pageArgs(values)
        );
        listOut(
          ctx,
          "connections",
          items,
          nextCursor,
          "No cloud connections.",
          ["ID", "NAME", "KIND", "BUCKET", "ENDPOINT", "KEY", "STATUS"],
          (c) => [
            c.id,
            c.name,
            c.kind,
            c.bucket,
            c.endpoint,
            c.keyHint,
            c.status,
          ]
        );
      },
    },
    {
      name: "registries",
      summary: "List, add or remove private image registry logins",
      usage: [
        "apidly registries [--limit N | --all]",
        'printf %s "$TOKEN" | apidly registries add HOST --username USER',
        "apidly registries update ID [--username USER] [--rotate-token]   (the new token is read from stdin)",
        "apidly registries rm ID [--yes]",
        "apidly registries check ID   (tries the login against the registry; nothing is pulled)",
      ],
      subcommands: ["add", "update", "rm", "check"],
      options: {
        ...LIST_OPTIONS,
        username: { type: "string", description: "Registry user name" },
        "rotate-token": {
          type: "boolean",
          description: "update: read a new token from stdin",
        },
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub, arg] = positionals;
        const client = api(ctx);
        if (sub === "add") {
          need(positionals, 2, "registry HOST");
          noExtra(positionals, 2);
          if (!values.username) {
            throw new UsageError("--username is required.");
          }
          const token = await secretInput(
            ctx,
            "Registry token",
            'Pipe it in: printf %s "$TOKEN" | apidly registries add HOST --username USER'
          );
          const { registry } = await client.addRegistry({
            host: arg,
            username: values.username,
            token,
          });
          return emit(
            ctx,
            { registry },
            () =>
              `Added ${registry.host} (${registry.id}), token ending ${registry.last4}.`
          );
        }
        if (sub === "update") {
          need(positionals, 2, "registry ID");
          noExtra(positionals, 2);
          if (!(values.username || values["rotate-token"])) {
            throw new UsageError("Give --username and/or --rotate-token.");
          }
          /** @type {Record<string, string>} */
          const body = {};
          if (values.username) {
            body.username = String(values.username);
          }
          if (values["rotate-token"]) {
            body.token = await secretInput(
              ctx,
              "New registry token",
              'Pipe it in: printf %s "$TOKEN" | apidly registries update ID --rotate-token'
            );
          }
          const { registry } = await client.updateRegistry(
            /** @type {string} */ (arg),
            body
          );
          return emit(
            ctx,
            { registry },
            () =>
              `Updated ${registry.host} (${registry.id}), user ${registry.username}, token ending ${registry.last4}.`
          );
        }
        if (sub === "rm") {
          need(positionals, 2, "registry ID");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Remove registry login ${arg}?`);
          const res = await client.deleteRegistry(/** @type {string} */ (arg));
          return emit(ctx, res, () => `${arg}: removed.`);
        }
        if (sub === "check") {
          need(positionals, 2, "registry ID");
          noExtra(positionals, 2);
          const { check } = await client.checkRegistry(
            /** @type {string} */ (arg)
          );
          const why = {
            auth_elsewhere:
              "the registry signs in on another host, which is not contacted",
            open: "the registry answers without a login",
            no_registry_api: "no registry API answered at that host",
            blocked_host: "the host is a private or local address",
            unreachable: "the registry did not answer within 5 seconds",
            unexpected: "the registry gave an unexpected answer",
          };
          emit(ctx, { check }, () =>
            check.result === "accepted"
              ? `${check.host}: the registry accepted the login.`
              : check.result === "refused"
                ? `${check.host}: the registry REFUSED the login. Update it with \`apidly registries update ${arg} --rotate-token\`.`
                : `${check.host}: could not be checked (${/** @type {Record<string, string>} */ (why)[check.reason] ?? check.reason}). A launch still tries the login.`
          );
          if (check.result === "refused") {
            throw new ExitStatus(1);
          }
          return;
        }
        if (sub !== undefined) {
          unknownSub("registries", sub);
        }
        const { items, nextCursor } = await client.registries(pageArgs(values));
        listOut(
          ctx,
          "registries",
          items,
          nextCursor,
          "No registry logins.",
          ["ID", "HOST", "USER", "TOKEN", "ADDED"],
          (r) => [
            r.id,
            r.host,
            r.username,
            `...${r.last4}`,
            r.createdAt?.slice(0, 10),
          ]
        );
      },
    },
    {
      name: "api-keys",
      summary: "List, create, edit, rotate or revoke API keys",
      usage: [
        "apidly api-keys",
        "apidly api-keys create NAME [--scope read|servers|full] [--expires 30d|DATE] [--allowed-ip CIDR ...] [--permission NAME ...] [--endpoint ID]",
        "apidly api-keys update ID [--name NAME] [--scope read|servers|full] [--expires 30d|DATE] [--allowed-ip CIDR ... | --any-ip] [--permission NAME ...]",
        "apidly api-keys rotate ID [--grace 0|30m|1h|24h] [--yes]",
        "apidly api-keys revoke ID [--yes]",
        "apidly api-keys create NAME --save-profile PROFILE   (save the new key as that profile and do not print it)",
        "apidly api-keys create NAME --monthly-limit USD   (stop new launches with the key at a monthly spend; running servers keep running)",
        "apidly api-keys limit ID --monthly-limit USD|none",
      ],
      subcommands: ["create", "update", "rotate", "revoke", "limit"],
      options: {
        scope: {
          type: "string",
          description: "read, servers or full (default full)",
        },
        expires: {
          type: "string",
          description:
            "Expiry: 30d, 12h, a date (2027-01-31) or an ISO timestamp",
        },
        "allowed-ip": {
          type: "string",
          multiple: true,
          description:
            "Only accept the key from this IP or CIDR, repeatable (up to 20)",
        },
        permission: {
          type: "string",
          multiple: true,
          description:
            "Limit the key to this permission (for example servers.view), repeatable",
        },
        endpoint: {
          type: "string",
          description:
            "Bind the key to one serverless endpoint (ID): it can then only call that endpoint",
        },
        name: { type: "string", description: "update: the new name" },
        "any-ip": {
          type: "boolean",
          description: "update: remove the IP allowlist",
        },
        grace: {
          type: "string",
          description:
            "rotate: how long the old secret keeps working: 0 (default, revoked at once), 30m, 1h ... up to 24h",
        },
        "monthly-limit": {
          type: "string",
          description:
            "create, limit: monthly spending limit in USD over the servers and endpoints launched with the key and the volumes created with it (none removes it). At the limit new launches, starts and volume creates with the key are refused; running servers are not stopped and volumes are not deleted",
        },
        "save-profile": {
          type: "string",
          description:
            "create: save the new key as this profile (use it with --profile NAME or APIDLY_PROFILE=NAME) and do not print the secret",
        },
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub, arg] = positionals;
        const client = api(ctx);
        if (sub === "limit") {
          need(positionals, 2, "key ID");
          noExtra(positionals, 2);
          const raw = values["monthly-limit"];
          if (raw === undefined) {
            throw new UsageError(
              "Pass --monthly-limit USD, or --monthly-limit none to remove it."
            );
          }
          const res = await client.setApiKeyLimit(/** @type {string} */ (arg), {
            monthlyLimitCents:
              raw === "none" ? null : dollarsToCents(raw, "--monthly-limit"),
          });
          return emit(ctx, res, () =>
            res.key.monthlyLimitUsd === null
              ? `${arg}: no spending limit (this month ${res.key.monthToDateUsd} USD).`
              : `${arg}: monthly limit ${res.key.monthlyLimitUsd} USD (this month ${res.key.monthToDateUsd} USD). At the limit new launches, starts and volume creates with this key are refused; running servers keep running and volumes are kept.`
          );
        }
        if (sub === "create") {
          need(positionals, 2, "key NAME");
          noExtra(positionals, 2);
          if (
            values.scope &&
            !["read", "servers", "full"].includes(values.scope)
          ) {
            throw new UsageError("--scope must be read, servers or full.");
          }
          const cidrs = values["allowed-ip"] ?? [];
          if (cidrs.length > 20) {
            throw new UsageError("At most 20 --allowed-ip values.");
          }
          const saveAs = values["save-profile"];
          if (saveAs !== undefined) {
            try {
              checkProfileName(saveAs);
            } catch (e) {
              throw new UsageError(String(/** @type {Error} */ (e).message));
            }
          }
          const { key } = await client.createApiKey({
            name: arg,
            ...(values.scope ? { scope: values.scope } : {}),
            ...(values.expires
              ? { expiresAt: parseExpiry(values.expires) }
              : {}),
            ...(cidrs.length ? { allowedCidrs: cidrs } : {}),
            ...(values.permission?.length
              ? { permissions: values.permission }
              : {}),
            ...(values.endpoint ? { endpointId: values.endpoint } : {}),
            ...(values["monthly-limit"] && values["monthly-limit"] !== "none"
              ? {
                  monthlyLimitCents: dollarsToCents(
                    values["monthly-limit"],
                    "--monthly-limit"
                  ),
                }
              : {}),
          });
          if (saveAs !== undefined) {
            // The secret goes straight into the 0600 config file; it is never printed, so a chat transcript cannot hold it.
            try {
              const prev = await loadConfig(ctx.env);
              await saveConfig(
                withProfile(prev, saveAs, {
                  apiKey: key.key,
                  apiUrl: ctx.apiUrl,
                }),
                ctx.env
              );
            } catch (e) {
              // The secret exists nowhere else: a key nobody holds is revoked at once instead of left active.
              const revoked = await client.revokeApiKey(key.id).then(
                () => true,
                () => false
              );
              throw new CliError(
                `Could not save the key as profile "${saveAs}": ${String(/** @type {Error} */ (e).message)}. ${revoked ? `The new key ${key.id} was revoked, so nothing is left active. Fix the config folder and run the command again.` : `The new key ${key.id} was created but could not be saved or revoked: run \`apidly api-keys revoke ${key.id}\`.`}`
              );
            }
            const { key: _secret, ...shown } = key;
            return emit(
              ctx,
              { key: shown, savedProfile: saveAs },
              () =>
                `Created ${key.name} (${key.id}), scope ${key.scope}${key.monthlyLimitMicros == null ? "" : `, monthly limit ${microsToUsd(key.monthlyLimitMicros)} USD`}${key.expiresAt ? `, expires ${key.expiresAt.slice(0, 10)}` : ""}.\nSaved as profile "${saveAs}" (use it with APIDLY_PROFILE=${saveAs}). The key is not shown.`
            );
          }
          // The one place a secret is printed: the API returns it only at creation.
          return emit(
            ctx,
            { key },
            () =>
              `Created ${key.name} (${key.id}), scope ${key.scope}${key.expiresAt ? `, expires ${key.expiresAt.slice(0, 10)}` : ""}.\nKey (shown once, store it now): ${key.key}`
          );
        }
        if (sub === "update" || sub === "edit") {
          need(positionals, 2, "key ID");
          noExtra(positionals, 2);
          if (
            values.scope &&
            !["read", "servers", "full"].includes(values.scope)
          ) {
            throw new UsageError("--scope must be read, servers or full.");
          }
          const cidrs = values["allowed-ip"] ?? [];
          if (cidrs.length > 20) {
            throw new UsageError("At most 20 --allowed-ip values.");
          }
          if (values["any-ip"] && cidrs.length > 0) {
            throw new UsageError("Pass --allowed-ip or --any-ip, not both.");
          }
          const body = {
            ...(values.name ? { name: values.name } : {}),
            ...(values.scope ? { scope: values.scope } : {}),
            ...(values.expires
              ? { expiresAt: parseExpiry(values.expires) }
              : {}),
            ...(cidrs.length ? { allowedCidrs: cidrs } : {}),
            ...(values["any-ip"] ? { allowedCidrs: [] } : {}),
            ...(values.permission?.length
              ? { permissions: values.permission }
              : {}),
          };
          if (Object.keys(body).length === 0) {
            throw new UsageError(
              "Nothing to change. Pass --name, --scope, --expires, --allowed-ip, --any-ip or --permission."
            );
          }
          const { key } = await client.updateApiKey(
            /** @type {string} */ (arg),
            body
          );
          return emit(
            ctx,
            { key },
            () =>
              `${key.id}: ${key.name}, scope ${key.scope}${key.expiresAt ? `, expires ${key.expiresAt.slice(0, 10)}` : ""}.`
          );
        }
        if (sub === "rotate") {
          need(positionals, 2, "key ID");
          noExtra(positionals, 2);
          const graceMinutes = parseGrace(values.grace ?? "0");
          await confirm(
            ctx,
            values,
            graceMinutes === 0
              ? `Rotate API key ${arg}? The old secret stops working at once.`
              : `Rotate API key ${arg}? The old secret keeps working for ${graceMinutes} minutes.`
          );
          const res = await client.rotateApiKey(/** @type {string} */ (arg), {
            graceMinutes,
          });
          // A secret is printed only here and at creation: the API returns it once.
          return emit(
            ctx,
            res,
            () =>
              `Rotated ${res.previous.id} into ${res.key.id} (${res.key.name}). The old secret stops working ${graceMinutes === 0 ? "now" : `at ${res.previous.endsAt}`}.\nKey (shown once, store it now): ${res.key.key}`
          );
        }
        if (sub === "revoke" || sub === "rm") {
          need(positionals, 2, "key ID");
          noExtra(positionals, 2);
          await confirm(
            ctx,
            values,
            `Revoke API key ${arg}? Anything using it stops working.`
          );
          const res = await client.revokeApiKey(/** @type {string} */ (arg));
          return emit(ctx, res, () => `${arg}: revoked.`);
        }
        if (sub !== undefined && sub !== "list") {
          unknownSub("api-keys", sub);
        }
        const { keys } = await client.apiKeys();
        // Spending limits per key: the API sends the fields only while the feature is on.
        const spend = keys.some(
          (/** @type {any} */ k) => k.monthToDateUsd !== undefined
        );
        emit(ctx, { keys }, () =>
          keys.length === 0
            ? "No API keys."
            : renderTable(
                [
                  "ID",
                  "NAME",
                  "PREFIX",
                  "SCOPE",
                  "EXPIRES",
                  "LAST USED",
                  "FROM",
                  "CALLS",
                  "IPS",
                  "PERMISSIONS",
                  "ENDPOINT",
                  ...(spend ? ["THIS MONTH", "LIMIT"] : []),
                ],
                keys.map((/** @type {any} */ k) => [
                  k.id,
                  k.name,
                  `${k.prefix}...`,
                  k.scope,
                  k.expiresAt?.slice(0, 10),
                  k.lastUsedAt?.slice(0, 10),
                  k.lastUsedNetwork ?? "",
                  k.callCount === undefined ? "" : `~${k.callCount}`,
                  (k.allowedCidrs ?? []).join(","),
                  k.permissions ? k.permissions.join(",") : "all",
                  k.endpointId ?? "",
                  ...(spend
                    ? [k.monthToDateUsd ?? "", k.monthlyLimitUsd ?? "none"]
                    : []),
                ])
              )
        );
      },
    },
    endpointsCommand(),
    functionsCommand(),
    {
      name: "budget",
      summary: "Show or change the monthly budget and alert levels",
      usage: [
        "apidly budget [get]",
        "apidly budget status   (this month's spend against the budget)",
        "apidly budget set [--monthly USD|none] [--alert 50,80,100] [--hard-stop | --no-hard-stop] [--confirm-hard-stop] [--low-balance USD|none]",
      ],
      subcommands: ["get", "set", "status"],
      options: {
        monthly: {
          type: "string",
          description: "Monthly budget in USD, or none",
        },
        alert: {
          type: "string",
          description: "Comma-separated percent levels from 50, 80, 100",
        },
        "hard-stop": {
          type: "boolean",
          description: "Stop servers when the budget is reached",
        },
        "no-hard-stop": {
          type: "boolean",
          description: "Only alert at the budget",
        },
        "confirm-hard-stop": {
          type: "boolean",
          description: "Acknowledge that a hard stop stops running servers",
        },
        "low-balance": {
          type: "string",
          description:
            "Warn when the balance falls below this many USD, or none",
        },
      },
      async run(ctx, { values, positionals }) {
        const [sub = "get"] = positionals;
        noExtra(positionals, 1);
        const client = api(ctx);
        if (sub === "status") {
          const { status: st } = await client.budgetStatus();
          return emit(ctx, { status: st }, () =>
            renderKv([
              ["Month", st.month],
              ["Level", st.level],
              ["Spent", money(st.spentUsd)],
              ["Budget", st.budgetUsd === null ? "none" : money(st.budgetUsd)],
              ["Used", `${st.percent}%`],
              ["Hard stop", st.hardStop ? "on" : "off"],
            ])
          );
        }
        if (sub === "set") {
          /** @type {Record<string, unknown>} */
          const body = {};
          if (values.monthly !== undefined) {
            body.monthlyBudgetCents =
              values.monthly === "none"
                ? null
                : dollarsToCents(values.monthly, "--monthly");
          }
          if (values["low-balance"] !== undefined) {
            body.lowBalanceCents =
              values["low-balance"] === "none"
                ? null
                : dollarsToCents(values["low-balance"], "--low-balance");
          }
          if (values.alert !== undefined) {
            body.alertThresholds = String(values.alert)
              .split(",")
              .map((n) => toNumber(n.trim(), "--alert"));
          }
          if (values["hard-stop"] && values["no-hard-stop"]) {
            throw new UsageError(
              "Use --hard-stop or --no-hard-stop, not both."
            );
          }
          if (values["hard-stop"] || values["no-hard-stop"]) {
            body.hardStop = Boolean(values["hard-stop"]);
          }
          if (values["confirm-hard-stop"]) {
            body.confirmHardStop = true;
          }
          if (Object.keys(body).length === 0) {
            throw new UsageError(
              "Nothing to change. See `apidly budget --help`."
            );
          }
          await client.setBudget(body);
        } else if (sub !== "get") {
          unknownSub("budget", sub);
        }
        const b = await client.budget();
        emit(ctx, b, () =>
          renderKv([
            ["Month", b.month],
            ["Budget", b.monthlyBudgetUsd ? money(b.monthlyBudgetUsd) : "none"],
            ["Spent", `${money(b.spentUsd ?? "0")} (${b.percent}%)`],
            ["Level", b.level],
            [
              "Alerts at",
              (b.alertThresholds ?? [])
                .map((/** @type {number} */ n) => `${n}%`)
                .join(", "),
            ],
            ["Hard stop", b.hardStop ? "on" : "off"],
            [
              "Low balance warning",
              b.lowBalanceThresholdUsd
                ? money(b.lowBalanceThresholdUsd)
                : "none",
            ],
          ])
        );
      },
    },
    {
      name: "billing-details",
      summary: "Show or change the billing name, address and tax ID",
      usage: [
        "apidly billing details [get]",
        "apidly billing details set [--name N] [--line1 L] [--line2 L] [--city C] [--state S] [--postal-code Z] [--country CC] [--tax-id ID] [-f FILE.json]",
      ],
      subcommands: ["get", "set"],
      options: {
        name: { type: "string", description: "Billing name" },
        line1: { type: "string", description: "Address line 1" },
        line2: { type: "string", description: "Address line 2" },
        city: { type: "string", description: "City" },
        state: { type: "string", description: "State or region" },
        "postal-code": { type: "string", description: "Postal code" },
        country: { type: "string", description: "Country code" },
        "tax-id": { type: "string", description: "Tax or VAT id" },
        file: {
          type: "string",
          short: "f",
          description: "JSON with the fields to change (- for stdin)",
        },
      },
      async run(ctx, { values, positionals }) {
        const [sub = "get"] = positionals;
        noExtra(positionals, 1);
        const client = api(ctx);
        if (sub === "set") {
          const { details: cur } = await client.billingDetails();
          const fromFile = values.file
            ? await readJsonInput(ctx, values.file)
            : {};
          const flags = {
            billingName: values.name,
            line1: values.line1,
            line2: values.line2,
            city: values.city,
            state: values.state,
            postalCode: values["postal-code"],
            country: values.country,
            taxId: values["tax-id"],
          };
          const body = {
            billingName: cur.billingName,
            line1: cur.line1,
            line2: cur.line2,
            city: cur.city,
            state: cur.state,
            postalCode: cur.postalCode,
            country: cur.country,
            taxId: cur.taxId,
            ...fromFile,
            ...Object.fromEntries(
              Object.entries(flags).filter(([, v]) => v !== undefined)
            ),
          };
          const res = await client.setBillingDetails(body);
          return emit(ctx, res, () => "Billing details saved.");
        }
        if (sub !== "get") {
          unknownSub("billing details", sub);
        }
        const { details: d } = await client.billingDetails();
        emit(ctx, { details: d }, () =>
          renderKv([
            ["Name", d.billingName],
            ["Address", [d.line1, d.line2].filter(Boolean).join(", ")],
            ["City", d.city],
            ["State", d.state],
            ["Postal code", d.postalCode],
            ["Country", d.country],
            [
              "Tax ID",
              d.taxId
                ? `${d.taxId}${d.taxIdType ? ` (${d.taxIdType})` : ""}`
                : null,
            ],
          ])
        );
      },
    },
    {
      name: "billing",
      summary: "Balance, ledger, invoices, usage, top-up and billing details",
      routes: {
        balance: "balance",
        ledger: "ledger",
        invoices: "invoices",
        statements: "invoices",
        usage: "usage",
        topup: "topup",
        details: "billing-details",
      },
      usage: [
        "apidly billing [summary]   (balance, auto top-up, default card, subscription and top-up limits; read-only)",
        "apidly billing bonus   (top-up bonus tiers: promotional credit a paid top-up earns; read-only)",
        "apidly billing auto-topup off [--yes]   (turn auto top-up off; turning it on is done in the console)",
        "apidly billing balance | ledger | invoices | usage | topup AMOUNT | details [get|set]   (same as the top-level commands)",
      ],
      subcommands: ["summary", "bonus", "auto-topup"],
      options: {
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub] = positionals;
        if (sub === "auto-topup") {
          const [, state] = positionals;
          noExtra(positionals, 2);
          if (state === "on") {
            throw new UsageError(
              "Auto top-up is turned on in the console (Billing), where you confirm that your saved card may be charged automatically. The CLI can only turn it off."
            );
          }
          if (state !== "off") {
            throw new UsageError(
              "Use `apidly billing auto-topup off`. Run `apidly billing --help`."
            );
          }
          await confirm(
            ctx,
            values,
            "Turn auto top-up off? Servers stop when the balance runs out."
          );
          const { autoTopup: a } = await api(ctx).disableAutoTopup();
          return emit(
            ctx,
            { autoTopup: a },
            () =>
              `Auto top-up is off. The saved amount (${money((a.amountCents / 100).toFixed(2))}) and threshold (${money(a.thresholdUsd)}) are kept for the console.`
          );
        }
        if (sub !== undefined && sub !== "summary" && sub !== "bonus") {
          throw new UsageError(
            "Use `apidly billing [summary]`, `apidly billing bonus`, `apidly billing auto-topup off` or `apidly billing balance|ledger|invoices|usage|topup|details`. Run `apidly billing --help`."
          );
        }
        noExtra(positionals, sub === undefined ? 0 : 1);
        if (sub === "bonus") {
          const { topupBonus: b } = await api(ctx).topupBonus();
          const usd = (/** @type {number} */ c) => money((c / 100).toFixed(2));
          return emit(ctx, { topupBonus: b }, () =>
            [
              renderTable(
                ["YOU PAY", "BONUS"],
                b.tiers.map(
                  (/** @type {{minCents: number, bonusCents: number}} */ t) => [
                    `${usd(t.minCents)} or more`,
                    `+${usd(t.bonusCents)}`,
                  ]
                )
              ),
              b.firstPayment && b.firstPaymentExtraCents > 0
                ? `First top-up of ${usd(b.firstPaymentMinCents)} or more: +${usd(b.firstPaymentExtraCents)} extra on top.`
                : null,
              "The bonus is promotional credit: used for servers like any credit, never refunded or transferred. The amount charged does not change.",
            ]
              .filter(Boolean)
              .join("\n")
          );
        }
        const { summary: s } = await api(ctx).billingSummary();
        const cents = (/** @type {number} */ c) => money((c / 100).toFixed(2));
        const cap = s.limits.newAccountCap;
        return emit(ctx, { summary: s }, () =>
          renderKv([
            ["Balance", balanceMoney(s.balanceUsd)],
            ["Burn rate", `${rate(s.burnPerHourUsd)}/hour`],
            ["Runway", runway(s.runwayHours)],
            ["Month to date", money(s.monthToDateUsd)],
            ["State", s.state],
            ["Grace until", s.graceUntil],
            [
              "Auto top-up",
              s.autoTopup.enabled
                ? `on: ${cents(s.autoTopup.amountCents)} when the balance falls below ${money(s.autoTopup.thresholdUsd)}`
                : "off",
            ],
            [
              "Default card",
              s.defaultCard
                ? `${s.defaultCard.brand} ending ${s.defaultCard.last4}`
                : "none",
            ],
            [
              "Subscription",
              s.subscription
                ? `${s.subscription.status}, ${money(s.subscription.monthlyCreditUsd)} credit a month${s.subscription.currentPeriodEnd ? `, ${s.subscription.cancelAtPeriodEnd ? "ends" : "renews"} ${s.subscription.currentPeriodEnd.slice(0, 10)}` : ""}`
                : "none",
            ],
            [
              "Top-up limits",
              `${cents(s.limits.minTopupCents)} to ${cents(s.limits.maxTopupCents)}${cap ? ` (new-account cap ${cents(cap.capCents)}, ${cents(cap.remainingCents)} left until ${cap.endsAt.slice(0, 10)})` : ""}`,
            ],
          ])
        );
      },
    },
    {
      name: "activity",
      summary: "Read the organization's activity trail",
      usage: [
        "apidly activity [--category C] [--actor TEXT] [--from DATE] [--to DATE] [--limit N | --all]",
      ],
      options: {
        ...LIST_OPTIONS,
        category: {
          type: "string",
          description: "signIn, team, keys, servers, billing or settings",
        },
        actor: {
          type: "string",
          description: "Only this actor (a member user id or an API key id)",
        },
        from: { type: "string", description: "Start (inclusive)" },
        to: { type: "string", description: "End (exclusive)" },
      },
      async run(ctx, { values, positionals }) {
        noExtra(positionals, 0);
        const { items, nextCursor } = await api(ctx).activity(
          {
            category: values.category,
            actor: values.actor,
            from: values.from,
            to: values.to,
          },
          pageArgs(values)
        );
        listOut(
          ctx,
          "activity",
          items,
          nextCursor,
          "No activity.",
          ["TIME (UTC)", "CATEGORY", "ACTION", "ACTOR", "IP"],
          (a) => [when(a.at), a.category, a.action, a.actor?.label, a.ip]
        );
      },
    },
    {
      name: "notifications",
      summary: "Show or change notification switches",
      usage: [
        "apidly notifications [get]",
        "apidly notifications set CATEGORY [--email on|off] [--in-app on|off] [--webhook on|off]",
        "apidly notifications reminder HOURS|off",
        "apidly notifications weekly [on|off]   (the weekly spend summary mail; off unless switched on; no argument shows it)",
        "apidly notifications inbox [--limit N]",
        "apidly notifications read",
      ],
      subcommands: ["get", "set", "reminder", "weekly", "inbox", "read"],
      options: {
        limit: { type: "string", description: "inbox: 1 to 100 (default 20)" },
        email: {
          type: "string",
          description: "Email for this category: on or off",
        },
        "in-app": {
          type: "string",
          description: "In-app for this category: on or off",
        },
        webhook: {
          type: "string",
          description: "Organization webhook for this category: on or off",
        },
      },
      async run(ctx, { values, positionals }) {
        const [sub = "get", category] = positionals;
        const client = api(ctx);
        if (sub === "inbox") {
          noExtra(positionals, 1);
          const limit = intFlag(values, "limit", 1, 100);
          const data = await client.inbox(limit);
          return emit(
            ctx,
            data,
            () =>
              `${
                data.items.length === 0
                  ? "No notifications."
                  : renderTable(
                      ["WHEN (UTC)", "CATEGORY", "", "TITLE"],
                      data.items.map((/** @type {any} */ n) => [
                        n.createdAt?.slice(0, 16).replace("T", " "),
                        n.category,
                        n.readAt ? "" : "unread",
                        n.title,
                      ])
                    )
              }\n${data.unread} unread`
          );
        }
        if (sub === "read") {
          noExtra(positionals, 1);
          const res = await client.markNotificationsRead();
          return emit(ctx, res, () => "All notifications marked as read.");
        }
        if (sub === "reminder") {
          need(positionals, 2, "hours (1 to 720) or off");
          noExtra(positionals, 2);
          const raw = String(positionals[1]);
          const hours =
            raw === "off" ? null : Math.trunc(toNumber(raw, "HOURS"));
          if (hours !== null && (hours < 1 || hours > 720)) {
            throw new UsageError("HOURS must be 1 to 720, or off.");
          }
          await client.setNotificationPrefs({ runningReminderHours: hours });
        } else if (sub === "weekly") {
          noExtra(positionals, 2);
          if (positionals.length < 2) {
            // No on|off: show the current state of the weekly summary only.
            const data = await client.notificationPrefs();
            const weeklySummary = Boolean(data.weeklySummary);
            return emit(
              ctx,
              { weeklySummary },
              () =>
                `Weekly spend summary: ${weeklySummary ? "on" : "off"}\nChange it with \`apidly notifications weekly on|off\`.`
            );
          }
          await client.setNotificationPrefs({
            weeklySummary: onOff(String(positionals[1]), "weekly"),
          });
        } else if (sub === "set") {
          need(positionals, 2, "category");
          noExtra(positionals, 2);
          const data = await client.notificationPrefs();
          const cur = data.categories.find(
            (/** @type {any} */ c) => c.id === category
          );
          if (!cur) {
            throw new UsageError(
              `Unknown category "${category}". Categories: ${data.categories.map((/** @type {any} */ c) => c.id).join(", ")}.`
            );
          }
          /** @type {Record<string, unknown>} */
          const body = {};
          if (values.email !== undefined || values["in-app"] !== undefined) {
            body.user = {
              [/** @type {string} */ (category)]: {
                email:
                  values.email === undefined
                    ? Boolean(cur.email?.value)
                    : onOff(values.email, "--email"),
                inApp:
                  values["in-app"] === undefined
                    ? Boolean(cur.inApp?.value)
                    : onOff(values["in-app"], "--in-app"),
              },
            };
          }
          if (values.webhook !== undefined) {
            body.org = {
              [/** @type {string} */ (category)]: {
                webhook: onOff(values.webhook, "--webhook"),
              },
            };
          }
          if (Object.keys(body).length === 0) {
            throw new UsageError("Pass --email, --in-app or --webhook.");
          }
          await client.setNotificationPrefs(body);
        } else if (sub !== "get") {
          unknownSub("notifications", sub);
        }
        const data = await client.notificationPrefs();
        const sw = (/** @type {any} */ x) =>
          x ? (x.value ? "on" : "off") : "-";
        emit(
          ctx,
          data,
          () =>
            `${renderTable(
              ["CATEGORY", "EMAIL", "IN-APP", "WEBHOOK"],
              data.categories.map((/** @type {any} */ c) => [
                c.id,
                c.forcedMail ? "always" : sw(c.email),
                sw(c.inApp),
                data.canEditWebhooks ? sw(c.webhook) : "-",
              ])
            )}${
              data.runningReminderHours === undefined
                ? ""
                : `\nRunning-server reminder: ${data.runningReminderHours === null ? "off" : `after ${data.runningReminderHours} h`}`
            }${
              data.weeklySummary === undefined
                ? ""
                : `\nWeekly spend summary: ${data.weeklySummary ? "on" : "off"}`
            }`
        );
      },
    },
    {
      name: "referrals",
      summary: "Show your referral code and statistics",
      usage: ["apidly referrals"],
      async run(ctx) {
        const { referrals: r } = await api(ctx).referrals();
        // Programme off: the API answers `enabled: false` (newer servers also `code: null`); there is no code to share.
        if (r.code === null || r.code === undefined || r.enabled === false) {
          return emit(
            ctx,
            { referrals: r },
            () => "The referral programme is not open yet."
          );
        }
        emit(ctx, { referrals: r }, () =>
          renderKv([
            ["Programme", "on"],
            ["Code", r.code],
            ["Sign-ups", r.signups],
            ["Qualified", r.qualified],
            ["Under review", r.underReview],
            ["Earned", r.earnedUsd ? money(r.earnedUsd) : null],
            ["Pending", r.pendingUsd ? money(r.pendingUsd) : null],
          ])
        );
      },
    },
  ];
}

/** @returns {Command} */
/** Text files a function package may carry (the server accepts the same). */
const FUNCTION_FILE_EXT = /\.(py|txt|json|md|ya?ml|toml|cfg|ini|csv)$/i;

/** A function call's state as lines. @param {any} c */
function callLines(c) {
  /** @type {string[]} */
  const out = [`${c.id}  ${c.function}  ${c.status}`];
  if (c.errorCode) {
    out.push(`Ended: ${c.errorCode}`);
  }
  if (c.status === "succeeded") {
    out.push(JSON.stringify(c.value, null, 2));
  }
  if (c.error) {
    out.push(`${c.error.type}: ${c.error.message}`);
    if (c.error.traceback) {
      out.push(c.error.traceback.trimEnd());
    }
  }
  return out;
}

/** `apidly functions`: Python functions deployed as serverless functions, called by name. @returns {Command} */
function functionsCommand() {
  return {
    name: "functions",
    summary:
      "Function-level serverless: deploy a Python function, call it, read its logs",
    usage: [
      "apidly functions [list] [--tag T]",
      "apidly functions show NAME",
      "apidly functions deploy FILE.py[:FUNCTION] [--name N] [--gpu NAME ...] [--ttl SECONDS] [--timeout SECONDS] [--requirement PKG ... | --requirements-file FILE] [--include FILE ...] [--tag T] [--max-workers N] [--concurrency N] [--disk GB] [--env K=V ...]   (FUNCTION defaults to the file name)",
      "apidly functions call NAME [-d JSON | -d @FILE | -d -] [--async] [--wait-timeout SECONDS]   (JSON array = positional arguments, object = keyword arguments; --async prints the call id and returns)",
      "apidly functions result NAME CALL_ID [--wait] [--wait-timeout SECONDS]",
      "apidly functions cancel NAME CALL_ID [--yes]",
      "apidly functions logs NAME [--tail N] [--worker SERVER_ID]",
      "apidly functions versions NAME   (stored versions, newest first: when, who, content hash, which is live)",
      "apidly functions rollback NAME --version N [--yes]   (make a stored version live again as a new deploy)",
      "apidly functions delete NAME [--yes]",
    ],
    subcommands: [
      "list",
      "show",
      "deploy",
      "call",
      "result",
      "cancel",
      "logs",
      "versions",
      "rollback",
      "delete",
    ],
    options: {
      name: { type: "string", description: "deploy: the function's name" },
      version: {
        type: "string",
        description: "rollback: the stored version to make live again",
      },
      gpu: {
        type: "string",
        multiple: true,
        description:
          "deploy: a GPU name such as 'RTX 4090' (up to three, in order of preference; default the cheapest available)",
      },
      ttl: {
        type: "string",
        description:
          "deploy: seconds without a call before the worker is released (60 to 86400, default 300)",
      },
      timeout: {
        type: "string",
        description:
          "deploy: longest one call may run (10 to 3600, default 300)",
      },
      requirement: {
        type: "string",
        multiple: true,
        description: "deploy: a pip package, e.g. 'numpy>=1.26'",
      },
      "requirements-file": {
        type: "string",
        description: "deploy: a requirements.txt (one package per line)",
      },
      include: {
        type: "string",
        multiple: true,
        description:
          "deploy: another file to ship, next to the module (text files only)",
      },
      tag: { type: "string", description: "list or deploy: a label" },
      "max-workers": {
        type: "string",
        description: "deploy: most workers at once (1 to 20)",
      },
      concurrency: {
        type: "string",
        description: "deploy: calls one worker runs at once (1 to 64)",
      },
      disk: { type: "string", description: "deploy: disk GB (10 to 500)" },
      env: {
        type: "string",
        multiple: true,
        description: "deploy: a variable for the worker, KEY=VALUE",
      },
      data: {
        type: "string",
        short: "d",
        description: "call: the arguments as JSON: text, @FILE or - for stdin",
      },
      async: {
        type: "boolean",
        description: "call: start the call and print its id without waiting",
      },
      wait: {
        type: "boolean",
        description: "result: wait for the call to end",
      },
      "wait-timeout": {
        type: "string",
        description: "Seconds to wait for a call (default 600)",
      },
      tail: { type: "string", description: "logs: lines (1 to 500)" },
      worker: { type: "string", description: "logs: only this worker server" },
      yes: YES,
    },
    async run(ctx, { values, positionals }) {
      const [sub, name, second] = positionals;
      const client = api(ctx);
      const fn = /** @type {string} */ (name);
      /** Waits for a call and returns it (the last state when the time is up). @param {string} callId @param {number} limitSeconds */
      const waitFor = async (callId, limitSeconds) => {
        const until = Date.now() + limitSeconds * 1000;
        const ended = ["succeeded", "failed", "cancelled", "expired"];
        /** @type {any} */
        let call;
        while (true) {
          const left = Math.ceil((until - Date.now()) / 1000);
          ({ call } = await client.functionCall(
            fn,
            callId,
            Math.max(1, Math.min(60, left))
          ));
          if (ended.includes(call.status) || left <= 60) {
            return call;
          }
        }
      };
      /** Exit status 1 unless the call succeeded (after its output was written). @param {any} call */
      const finish = (call) => {
        if (call.status !== "succeeded") {
          throw new ExitStatus(1);
        }
      };
      if (sub === "show") {
        need(positionals, 2, "function name");
        noExtra(positionals, 2);
        const { function: f } = await client.fn(fn);
        return emit(ctx, { function: f }, () => flatLines(f).join("\n"));
      }
      if (sub === "delete") {
        need(positionals, 2, "function name");
        noExtra(positionals, 2);
        await confirm(
          ctx,
          values,
          `Delete function ${fn}? Its workers are released and its source is dropped.`
        );
        const res = await client.deleteFunction(fn);
        return emit(ctx, res, () => `${fn}: deleted.`);
      }
      if (sub === "versions") {
        need(positionals, 2, "function name");
        noExtra(positionals, 2);
        const { versions } = await client.functionVersions(fn);
        return emit(ctx, { versions }, () =>
          versions.length === 0
            ? "No stored versions."
            : renderTable(
                ["VERSION", "LIVE", "DEPLOYED", "BY", "HASH", "NOTE"],
                versions.map((/** @type {any} */ v) => [
                  v.version,
                  v.active ? "yes" : "",
                  v.createdAt,
                  v.deployedBy?.apiKeyName ??
                    v.deployedBy?.apiKeyId ??
                    v.deployedBy?.userId ??
                    "",
                  v.packageHash,
                  v.source === "rollback"
                    ? `rollback of ${v.rolledBackFrom}`
                    : "",
                ])
              )
        );
      }
      if (sub === "rollback") {
        need(positionals, 2, "function name");
        noExtra(positionals, 2);
        const version = intFlag(values, "version", 1, 1_000_000);
        if (version === undefined) {
          throw new UsageError(
            "Pass the version to restore: apidly functions rollback NAME --version N (see: apidly functions versions NAME)"
          );
        }
        await confirm(
          ctx,
          values,
          `Roll ${fn} back to version ${version}? It is deployed again as a new version and the workers are replaced.`
        );
        const { function: f } = await client.rollbackFunction(fn, version);
        return emit(
          ctx,
          { function: f },
          () =>
            `${f.name}: version ${version} is live again as version ${f.version}.`
        );
      }
      if (sub === "logs") {
        need(positionals, 2, "function name");
        noExtra(positionals, 2);
        const data = await client.functionLogs(fn, {
          tail: intFlag(values, "tail", 1, 500),
          worker: values.worker,
        });
        return emit(
          ctx,
          data,
          () =>
            (data.workers ?? [])
              .map(
                (/** @type {any} */ w) =>
                  `== ${w.label ?? w.serverId} ==\n${String(w.logs ?? "").trimEnd()}`
              )
              .join("\n\n") || "No logs yet."
        );
      }
      if (sub === "cancel") {
        need(positionals, 3, "function name and call ID");
        noExtra(positionals, 3);
        await confirm(ctx, values, `Cancel call ${second}?`);
        const { call } = await client.cancelFunctionCall(
          fn,
          /** @type {string} */ (second)
        );
        return emit(ctx, { call }, () => callLines(call).join("\n"));
      }
      if (sub === "result") {
        need(positionals, 3, "function name and call ID");
        noExtra(positionals, 3);
        const callId = /** @type {string} */ (second);
        const call = values.wait
          ? await waitFor(
              callId,
              intFlag(values, "wait-timeout", 1, 86_400) ?? 600
            )
          : (await client.functionCall(fn, callId)).call;
        emit(ctx, { call }, () => callLines(call).join("\n"));
        return finish(call);
      }
      if (sub === "call") {
        need(positionals, 2, "function name");
        noExtra(positionals, 2);
        const d = values.data;
        const text =
          d === undefined
            ? "[]"
            : d === "-"
              ? await ctx.readStdin()
              : d.startsWith("@")
                ? await readText(ctx, d.slice(1))
                : d;
        /** @type {unknown} */
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new UsageError(
            "-d must be JSON: an array of arguments, or an object of keyword arguments."
          );
        }
        const body = Array.isArray(parsed)
          ? { args: parsed, kwargs: {} }
          : parsed !== null && typeof parsed === "object"
            ? { args: [], kwargs: parsed }
            : null;
        if (!body) {
          throw new UsageError(
            "-d must be a JSON array (arguments) or object (keyword arguments)."
          );
        }
        const { call: started } = await client.createFunctionCall(fn, body);
        if (values.async) {
          return emit(ctx, { call: started }, () => started.id);
        }
        const call = await waitFor(
          started.id,
          intFlag(values, "wait-timeout", 1, 86_400) ?? 600
        );
        if (
          !["succeeded", "failed", "cancelled", "expired"].includes(call.status)
        ) {
          ctx.err(
            `Call ${started.id} is still ${call.status}; read it later with: apidly functions result ${fn} ${started.id} --wait`
          );
        }
        if (ctx.output !== "table") {
          emit(ctx, { call }, () => "");
        } else if (call.status === "succeeded") {
          ctx.out(JSON.stringify(call.value, null, 2));
        } else {
          ctx.out(callLines(call).join("\n"));
        }
        return finish(call);
      }
      if (sub === "deploy") {
        need(positionals, 2, "FILE.py or FILE.py:FUNCTION");
        noExtra(positionals, 2);
        const m = /^(.*?\.py)(?::([A-Za-z_][A-Za-z0-9_]*))?$/.exec(
          /** @type {string} */ (name)
        );
        if (!m) {
          throw new UsageError(
            "Give a Python file, optionally with the function: app.py or app.py:embed."
          );
        }
        const file = /** @type {string} */ (m[1]);
        const base = file.split(/[\\/]/).pop() ?? file;
        const entry = base.replace(/\.py$/, "");
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry)) {
          throw new UsageError(
            "The file name must be a valid Python module name (letters, digits and _, not starting with a digit): rename it, e.g. embed_app.py."
          );
        }
        const attr = m[2] ?? entry;
        /** @type {Record<string, string>} */
        const files = { [base]: await readText(ctx, file) };
        const dirEnd = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
        const dir = dirEnd >= 0 ? file.slice(0, dirEnd + 1) : "";
        for (const extra of values.include ?? []) {
          const rel = String(extra).replaceAll("\\", "/").replace(/^\.\//, "");
          if (
            rel.startsWith("..") ||
            rel.startsWith("/") ||
            !FUNCTION_FILE_EXT.test(rel)
          ) {
            throw new UsageError(
              `--include ${extra}: a relative text file next to the module (.py, .txt, .json, .md, .yaml, .toml, ...).`
            );
          }
          files[rel] = await readText(ctx, dir + rel);
        }
        const requirements = [
          ...(values["requirements-file"]
            ? (await readText(ctx, values["requirements-file"]))
                .split("\n")
                .map((l) => l.replace(/#.*/, "").trim())
                .filter(Boolean)
            : []),
          ...(values.requirement ?? []),
        ];
        const env = parseEnvPairs(values.env ?? []);
        /** @type {Record<string, unknown>} */
        const body = {
          name: values.name ?? attr.toLowerCase().replace(/[^a-z0-9_-]+/g, "-"),
          entry,
          attr,
          files,
        };
        if (requirements.length) {
          body.requirements = requirements;
        }
        if (values.gpu?.length) {
          body.gpu = values.gpu;
        }
        if (values.tag !== undefined) {
          body.tag = values.tag;
        }
        if (Object.keys(env).length) {
          body.env = env;
        }
        for (const [flag, key, lo, hi] of /** @type {const} */ ([
          ["ttl", "ttlSeconds", 60, 86_400],
          ["timeout", "timeoutSeconds", 10, 3600],
          ["max-workers", "maxWorkers", 1, 20],
          ["concurrency", "concurrency", 1, 64],
          ["disk", "diskGb", 10, 500],
        ])) {
          const v = intFlag(values, flag, lo, hi);
          if (v !== undefined) {
            body[key] = v;
          }
        }
        const { function: f } = await client.deployFunction(body);
        return emit(
          ctx,
          { function: f },
          () =>
            `Deployed ${f.name} (version ${f.version}). Call it: apidly functions call ${f.name} -d '[...]'`
        );
      }
      if (sub !== undefined && sub !== "list") {
        unknownSub("functions", sub);
      }
      const { functions } = await client.functions(values.tag);
      emit(ctx, { functions }, () =>
        functions.length === 0
          ? "No functions."
          : renderTable(
              ["NAME", "VERSION", "STATUS", "WORKERS", "TTL", "TAG"],
              functions.map((/** @type {any} */ f) => [
                f.name,
                f.version,
                f.status,
                f.desiredWorkers,
                `${f.ttlSeconds}s`,
                f.tag ?? "",
              ])
            )
      );
    },
  };
}

/** @returns {Command} */
function endpointsCommand() {
  const FIELDS = [
    ["http-port", "httpPort", 1, 65_535, "Port the worker listens on"],
    ["min-workers", "minWorkers", 0, 10, "Workers kept running"],
    ["max-workers", "maxWorkers", 1, 20, "Most workers at once"],
    [
      "idle-seconds",
      "idleSeconds",
      60,
      86_400,
      "Idle seconds before a worker is released",
    ],
    [
      "target-concurrency",
      "targetConcurrency",
      1,
      256,
      "Requests one worker handles at once",
    ],
    [
      "startup-seconds",
      "startupSeconds",
      120,
      7200,
      "Seconds a worker may take to become ready",
    ],
    ["min-warm-workers", "minWarmWorkers", 0, 10, "Workers kept warm"],
    ["warm-percent", "warmPercent", 0, 500, "Extra warm capacity in percent"],
    [
      "max-queue-seconds",
      "maxQueueSeconds",
      0,
      900,
      "Longest a request may queue",
    ],
    [
      "target-queue-seconds",
      "targetQueueSeconds",
      1,
      120,
      "Queue time the scaler aims for",
    ],
    ["job-timeout-seconds", "jobTimeoutSeconds", 10, 3600, "Job timeout"],
    [
      "max-surge",
      "rolloutMaxSurge",
      1,
      5,
      "New workers started above the wanted count during a rolling update",
    ],
  ];
  /** @type {Record<string, any>} */
  const fieldOptions = {};
  for (const [flag, , lo, hi, d] of FIELDS) {
    fieldOptions[/** @type {string} */ (flag)] = {
      type: "string",
      description: `${d} (${lo} to ${hi})`,
    };
  }
  return {
    name: "endpoints",
    summary:
      "Serverless endpoints: create, scale, pause, read metrics and call them",
    usage: [
      "apidly endpoints",
      "apidly endpoints show ID",
      "apidly endpoints create [-f FILE.json] --name N --plan SLUG --template SLUG [--disk GB] [scaling flags] [placement flags] [--env K=V ...] [--env-file FILE] [--expected-price USD]",
      "apidly endpoints create --model ID [--name N] [--hf-token-secret NAME] [--min-workers N] [--max-workers N] [--expected-price USD] [--dry-run]   (the server picks the GPU, template, disk and variables)",
      "apidly endpoints update ID [-f FILE.json] [scaling flags] [--template SLUG] [--disk GB] [--env K=V ...] [--env-file FILE] [--keep-env NAME ... | --keep-other-env] [constraint flags]",
      "apidly endpoints rollout ID resume|cancel|start|rollback",
      "apidly endpoints groups ID",
      "apidly endpoints set-groups ID (-f FILE.json | --clear)",
      "apidly endpoints set-key ID KEY_ID|none   (count the endpoint's usage toward another API key, or none)",
      "apidly endpoints rm ID [--yes]",
      "apidly endpoints pause ID",
      "apidly endpoints resume ID",
      "apidly endpoints stop ID   (stop every worker but keep its disk, billed; resume comes back faster than from pause)",
      "apidly endpoints metrics ID [--window 1h|24h|7d]",
      "apidly endpoints invoke ID PATH [-X METHOD] [-d DATA | -d @FILE | -d -] [--content-type T] [--openai] [--session ID]",
      "apidly endpoints loadtest ID [--rps N] [--duration 60s] [--ramp up-down|steady] [--payload FILE] [--path P] [--async] [--timeout SECONDS] [--max-inflight N] [--yes]   (a guided load test with a cost forecast; at most 50 requests/s and 15 minutes; Ctrl-C stops sending and prints the summary, exit 130)",
      "apidly endpoints jobs ID [--limit N]",
      "apidly endpoints submit ID PATH [-X GET|POST|PUT] [-d DATA | -d @FILE | -d -] [--content-type T] [--query QS] [--webhook] [--cost N] [--priority N] [--queue-ttl SECONDS] [--result-ttl SECONDS] [--keep-request]",
      "apidly endpoints job ID JOB_ID [--wait] [--wait-timeout SECONDS]",
      "apidly endpoints cancel-job ID JOB_ID [--yes]",
      "apidly endpoints retry-job ID JOB_ID [--priority N] [--queue-ttl SECONDS] [--result-ttl SECONDS] [--idempotency-key KEY]",
      "apidly endpoints purge ID [--older-than SECONDS] [--yes]   (cancel every job still waiting; running jobs are not touched)",
      "apidly endpoints health ID",
      "apidly endpoints requests ID [--status S] [--kind K] [--limit N] [--before CURSOR] [--csv]",
      "apidly endpoints workers ID [--watch [--max-events N]]   (the workers and their state; --watch follows changes live until Ctrl-C)",
      "apidly endpoints logs ID [--tail N] [--worker SERVER_ID]",
      "apidly endpoints job-logs ID JOB_ID [--tail N]   (the log tail of the worker that ran the job)",
      "apidly endpoints presets ID   (scale_to_zero, always_warm, burst, with their hourly cost)",
      "apidly endpoints preset ID scale_to_zero|always_warm|burst",
      "apidly endpoints releases ID [--limit N]",
      "apidly endpoints restore ID VERSION [--yes]   (put an earlier release back)",
    ],
    subcommands: [
      "show",
      "create",
      "update",
      "rm",
      "pause",
      "resume",
      "stop",
      "rollout",
      "groups",
      "set-groups",
      "set-key",
      "metrics",
      "invoke",
      "loadtest",
      "jobs",
      "submit",
      "job",
      "cancel-job",
      "retry-job",
      "purge",
      "health",
      "requests",
      "workers",
      "logs",
      "job-logs",
      "presets",
      "preset",
      "releases",
      "restore",
    ],
    options: {
      file: {
        type: "string",
        short: "f",
        description:
          "JSON body for create/update; flags override it (- for stdin)",
      },
      name: {
        type: "string",
        description: "Endpoint name, up to 40 characters",
      },
      plan: { type: "string", description: "Plan slug or id (create)" },
      model: {
        type: "string",
        description:
          "create: a model id (Hub id, model page address or slug) instead of --plan/--template/--disk; the server picks them",
      },
      "hf-token-secret": {
        type: "string",
        description:
          "create --model: name of a stored secret holding a Hub access token, for a gated model",
      },
      "expected-price": EXPECTED_PRICE,
      "dry-run": {
        type: "boolean",
        description:
          "create --model: show the GPU, disk and hourly price that would be chosen, without creating anything",
      },
      template: {
        type: "string",
        description:
          "Template slug or id (create; update starts a rolling update)",
      },
      disk: {
        type: "string",
        description:
          "Disk in GB (create; default: the larger of plan minimum and template default; update starts a rolling update)",
      },
      clear: {
        type: "boolean",
        description: "set-groups: remove all groups (one implicit group again)",
      },
      tail: {
        type: "string",
        description: "Log lines per worker for `logs` (1-500, default 100)",
      },
      "health-path": { type: "string", description: "Health check path" },
      "cold-start-note": {
        type: "string",
        description: "Note shown while a worker starts",
      },
      "max-spend": {
        type: "string",
        description: "Hourly spend cap in USD, or none",
      },
      "rate-limit": {
        type: "string",
        description:
          "Proxy requests per minute for the endpoint, all keys together (1 to 1200), or none for the platform limit of 1200",
      },
      "auto-rollback": {
        type: "string",
        description:
          "on: roll back by itself when a new worker fails its health check during a rolling update; off (default): the update pauses",
      },
      "warmup-min-perf": {
        type: "string",
        description:
          "Check before traffic: a new worker takes requests only once its reported benchmark score reaches this share (0.1 to 1) of its GPU plan's learned average; off = not checked. Sent together with --warmup-max-latency-ms (a limit left out is not checked); both off turns the check off",
      },
      "warmup-max-latency-ms": {
        type: "string",
        description:
          "Check before traffic: a new worker's first successful health answer must arrive within this many milliseconds (50 to 3000); off = not checked. A worker that fails a check is replaced",
      },
      "fallback-plan": {
        type: "string",
        multiple: true,
        description: "Alternative plan slug or id, repeatable (up to 2)",
      },
      "job-mode": { type: "string", description: "sync or kit" },
      "model-cache": {
        type: "string",
        description:
          "Model cache: GB (10 to 1000) added to each worker's disk, billed as disk, with HF_HOME and MODEL_CACHE_DIR pointing there; off removes it (update starts a rolling update)",
      },
      env: {
        type: "string",
        multiple: true,
        description:
          "Environment variable KEY=VALUE, repeatable (create; on update it replaces all variables and starts a rolling update)",
      },
      "env-file": {
        type: "string",
        description: "Read KEY=VALUE lines from FILE (create, update)",
      },
      "keep-env": {
        type: "string",
        multiple: true,
        description:
          "update: keep this stored variable as it is, repeatable (its value is never shown again); variables not kept and not in --env are removed",
      },
      "keep-other-env": {
        type: "boolean",
        description:
          "update: keep every stored variable not named in --env/--env-file, so you change one value without sending the others",
      },
      ...CONSTRAINT_OPTIONS,
      ...fieldOptions,
      range: {
        type: "string",
        description: "Metrics window: 1h, 24h or 7d (default 24h)",
      },
      window: {
        type: "string",
        description:
          "metrics: time window, 1h, 24h or 7d (default 24h; same as --range)",
      },
      worker: {
        type: "string",
        description: "logs: only this worker (its server id)",
      },
      "monthly-cap": {
        type: "string",
        description:
          "Monthly spending limit in USD (checked every minute; the endpoint pauses itself at it, so a month can end a few minutes of usage above it), or none",
      },
      "resume-at-new-month": {
        type: "string",
        description:
          "on: an endpoint paused by its monthly cap resumes by itself when a new month starts below the cap; off (default): it stays paused",
      },
      "release-stopped-at-cap": {
        type: "string",
        description:
          "on: a stopped endpoint releases its stopped workers at the monthly cap, so their disks stop billing; off (default): they are kept",
      },
      method: {
        type: "string",
        short: "X",
        description: "HTTP method for invoke (GET or POST)",
      },
      data: {
        type: "string",
        short: "d",
        description: "Request body for invoke: text, @FILE or - for stdin",
      },
      "content-type": {
        type: "string",
        description: "Content type of the body (default application/json)",
      },
      openai: {
        type: "boolean",
        description:
          "Send through the OpenAI-style base URL: PATH is relative to the worker's /v1",
      },
      session: {
        type: "string",
        description:
          "invoke: sticky session; calls with the same ID reach the same worker (X-Session-Id)",
      },
      query: {
        type: "string",
        description: "Query string for submit (without ?)",
      },
      webhook: {
        type: "boolean",
        description: "Send an endpoint.job.completed webhook when the job ends",
      },
      cost: { type: "string", description: "Load units of a job, 1 to 100" },
      priority: {
        type: "string",
        description:
          "submit: priority -10 to 10 (default 0); waiting jobs with a higher priority go to a worker first. Write a negative value as --priority=-5",
      },
      "queue-ttl": {
        type: "string",
        description:
          "submit: seconds the job may wait for a worker before it expires, 60 to 3600 (default 3600)",
      },
      "result-ttl": {
        type: "string",
        description:
          "submit: seconds the answer is kept, 60 to 86400 (default 86400)",
      },
      "keep-request": {
        type: "boolean",
        description:
          "submit: keep the request after the job ends, so retry-job can send it again",
      },
      wait: {
        type: "boolean",
        description:
          "job: wait until the job has ended (each call waits up to 60 seconds on the server)",
      },
      "wait-timeout": {
        type: "string",
        description:
          "job --wait: give up after this many seconds, 1 to 86400 (default 600)",
      },
      watch: {
        type: "boolean",
        description:
          "workers: keep the connection open and print every change as it happens, until Ctrl-C",
      },
      "max-events": {
        type: "string",
        description:
          "workers --watch: stop after this many events (the first list counts as one), 1 to 100000",
      },
      "older-than": {
        type: "string",
        description:
          "purge: only jobs that have waited at least this many seconds, 0 to 3600",
      },
      "idempotency-key": {
        type: "string",
        description:
          "retry-job: repeat with the same key to get the same new job instead of a second one",
      },
      status: {
        type: "string",
        description: "Request log filter: all, 2xx, 4xx, 5xx or queued_out",
      },
      kind: {
        type: "string",
        description: "Request log filter: all, proxy or job",
      },
      limit: { type: "string", description: "Rows to return (jobs, requests)" },
      before: {
        type: "string",
        description: "Request log: rows older than this cursor",
      },
      csv: { type: "boolean", description: "Request log as CSV text" },
      rps: {
        type: "string",
        description:
          "loadtest: requests per second at the peak, 1 to 50 (default 5)",
      },
      duration: {
        type: "string",
        description:
          "loadtest: how long, like 60s or 5m, 5 seconds to 15 minutes (default 60s)",
      },
      ramp: {
        type: "string",
        description:
          "loadtest: up-down (rise to --rps and fall again, default) or steady",
      },
      payload: {
        type: "string",
        description:
          "loadtest: FILE with the request body (sent as POST); without it the test sends GET",
      },
      path: {
        type: "string",
        description:
          "loadtest: path on the endpoint's server (default /health)",
      },
      async: {
        type: "boolean",
        description:
          "loadtest: submit jobs (needs --payload) and time each one to its end, instead of calling the proxy",
      },
      timeout: {
        type: "string",
        description:
          "loadtest: seconds one request may take before it counts as a timeout, 1 to 600 (default 30)",
      },
      "max-inflight": {
        type: "string",
        description:
          "loadtest: most requests waiting for an answer at once, 1 to 1000 (default 200); past it requests are skipped and counted",
      },
      yes: YES,
    },
    async run(ctx, { values, positionals }) {
      const [sub, id, path] = positionals;
      const client = api(ctx);
      const eid = /** @type {string} */ (id);
      /** Body fields shared by create and update. */
      const fields = async () => {
        const body = values.file ? await readJsonInput(ctx, values.file) : {};
        if (values.name !== undefined) {
          body.name = values.name;
        }
        for (const [flag, key, lo, hi] of FIELDS) {
          const v = intFlag(
            values,
            /** @type {string} */ (flag),
            /** @type {number} */ (lo),
            /** @type {number} */ (hi)
          );
          if (v !== undefined) {
            body[/** @type {string} */ (key)] = v;
          }
        }
        if (values["health-path"] !== undefined) {
          body.healthPath = values["health-path"];
        }
        if (values["cold-start-note"] !== undefined) {
          body.coldStartNote = values["cold-start-note"];
        }
        if (values["job-mode"] !== undefined) {
          if (!["sync", "kit"].includes(values["job-mode"])) {
            throw new UsageError("--job-mode must be sync or kit.");
          }
          body.jobMode = values["job-mode"];
        }
        if (values["model-cache"] !== undefined) {
          body.modelCache =
            values["model-cache"] === "off"
              ? { enabled: false }
              : {
                  enabled: true,
                  sizeGb: intFlag(values, "model-cache", 10, 1000),
                };
        }
        if (values["max-spend"] !== undefined) {
          body.maxHourlySpendUsd =
            values["max-spend"] === "none"
              ? null
              : toNumber(values["max-spend"], "--max-spend");
        }
        if (values["monthly-cap"] !== undefined) {
          body.monthlySpendCapUsd =
            values["monthly-cap"] === "none"
              ? null
              : toNumber(values["monthly-cap"], "--monthly-cap");
        }
        if (values["resume-at-new-month"] !== undefined) {
          body.resumeAtNewMonth = onOff(
            values["resume-at-new-month"],
            "--resume-at-new-month"
          );
        }
        if (values["release-stopped-at-cap"] !== undefined) {
          body.releaseStoppedAtCap = onOff(
            values["release-stopped-at-cap"],
            "--release-stopped-at-cap"
          );
        }
        if (values["rate-limit"] !== undefined) {
          body.rateLimitPerMinute =
            values["rate-limit"] === "none"
              ? null
              : intFlag(values, "rate-limit", 1, 1200);
        }
        if (values["auto-rollback"] !== undefined) {
          body.autoRollback = onOff(values["auto-rollback"], "--auto-rollback");
        }
        if (
          values["warmup-min-perf"] !== undefined ||
          values["warmup-max-latency-ms"] !== undefined
        ) {
          const perf = values["warmup-min-perf"];
          const minPerfRatio =
            perf === undefined || perf === "off"
              ? null
              : toNumber(perf, "--warmup-min-perf");
          if (
            minPerfRatio !== null &&
            !(minPerfRatio >= 0.1 && minPerfRatio <= 1)
          ) {
            throw new UsageError(
              "--warmup-min-perf must be from 0.1 to 1, or off."
            );
          }
          const maxFirstResponseMs =
            values["warmup-max-latency-ms"] === undefined ||
            values["warmup-max-latency-ms"] === "off"
              ? null
              : intFlag(values, "warmup-max-latency-ms", 50, 3000);
          body.warmupCheck =
            minPerfRatio === null && maxFirstResponseMs === null
              ? null
              : { minPerfRatio, maxFirstResponseMs };
        }
        if (values["fallback-plan"]?.length) {
          body.fallbackPlanIds = await Promise.all(
            values["fallback-plan"].map(
              async (/** @type {string} */ r) => (await resolvePlan(ctx, r)).id
            )
          );
        }
        return body;
      };
      if (sub === "show") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const data = await client.endpoint(eid);
        return emit(ctx, data, () =>
          data.endpoint
            ? `${endpointLine(data.endpoint)}\n${data.endpoint.url}\n${flatLines({ ...data, endpoint: undefined }).join("\n")}`.trimEnd()
            : flatLines(data).join("\n")
        );
      }
      if (sub === "create" && values.model !== undefined) {
        noExtra(positionals, 1);
        for (const [flag, v] of [
          ["--plan", values.plan],
          ["--template", values.template],
          ["--disk", values.disk],
          ["-f", values.file],
        ]) {
          if (v !== undefined) {
            throw new UsageError(
              `${flag} cannot be combined with --model: the server picks the plan, template and disk.`
            );
          }
        }
        // Every other create flag is one the model path does not send; refuse it rather than drop it silently.
        const modelSends = new Set([
          "min-workers",
          "max-workers",
          "model-cache",
        ]);
        const notSent = [
          ...FIELDS.map((f) => String(f[0])).filter((n) => !modelSends.has(n)),
          "health-path",
          "cold-start-note",
          "job-mode",
          "max-spend",
          "monthly-cap",
          "resume-at-new-month",
          "release-stopped-at-cap",
          "rate-limit",
          "auto-rollback",
          "warmup-min-perf",
          "warmup-max-latency-ms",
          "fallback-plan",
          "env",
          "env-file",
          ...Object.keys(CONSTRAINT_OPTIONS),
        ];
        for (const flag of notSent) {
          const v = values[flag];
          if (v !== undefined && !(Array.isArray(v) && v.length === 0)) {
            throw new UsageError(
              `--${flag} cannot be combined with --model; set it afterwards with endpoints update ID --${flag}`
            );
          }
        }
        /** @type {Record<string, unknown>} */
        const body = { model: values.model };
        if (values.name !== undefined) {
          body.name = values.name;
        }
        if (values["hf-token-secret"] !== undefined) {
          body.hfTokenSecret = values["hf-token-secret"];
        }
        const minW = intFlag(values, "min-workers", 0, 10);
        const maxW = intFlag(values, "max-workers", 1, 20);
        if (minW !== undefined) {
          body.minWorkers = minW;
        }
        if (maxW !== undefined) {
          body.maxWorkers = maxW;
        }
        // Sent as is: the API refuses it (404 feature_unavailable) while the model cache is switched off.
        if (values["model-cache"] !== undefined) {
          body.modelCache =
            values["model-cache"] === "off"
              ? { enabled: false }
              : {
                  enabled: true,
                  sizeGb: intFlag(values, "model-cache", 10, 1000),
                };
        }
        const dry = values["dry-run"] === true;
        // The choice and its price first; the endpoint is created at that price or not at all.
        const choice =
          dry || values["expected-price"] !== undefined
            ? null
            : await client.createEndpointFromModel(body, true);
        const perWorker = choice?.fromModel?.workerHourlyUsd;
        const data = dry
          ? await client.createEndpointFromModel(body, true)
          : await atShownPrice(
              ctx,
              values,
              perWorker
                ? { shownHourlyMicros: usdToMicros(perWorker, "price") }
                : {},
              ({ shownHourlyMicros }) =>
                client.createEndpointFromModel(
                  {
                    ...body,
                    ...(shownHourlyMicros ? { shownHourlyMicros } : {}),
                  },
                  false
                )
            );
        const c = data.fromModel ?? {};
        const gpu = c.plan
          ? `${c.plan.gpuCount > 1 ? `${c.plan.gpuCount}x ` : ""}${c.plan.gpuModel} (${c.plan.vramGb} GB)`
          : "-";
        const summary = [
          `Model: ${c.model?.id ?? values.model}`,
          `GPU: ${gpu}, needs about ${c.gpuMemoryGb} GB`,
          `Template: ${c.template?.name ?? "-"}`,
          `Disk: ${c.diskGb} GB per worker`,
          `Workers: ${c.minWorkers} to ${c.maxWorkers}`,
          `Price: ${rate(c.workerHourlyUsd)}/h per worker, ${rate(c.minHourlyUsd)}/h to ${rate(c.maxHourlyUsd)}/h in all`,
          `Ready: about ${c.readyMinutes} min after a cold start`,
          ...(c.compat === "unverified"
            ? [
                "Note: this model's architecture is not on the worker's tested list; it may not load.",
              ]
            : []),
        ].join("\n");
        return emit(ctx, data, () =>
          dry
            ? `Dry run, nothing created.\n${summary}`
            : `Created ${endpointLine(data.endpoint)}\n${data.endpoint.url}\n${summary}${
                data.monthlySpendCapFromDefault
                  ? `\nMonthly spending cap: ${data.endpoint.monthlySpendCapUsd} USD (the default for new endpoints; change it with apidly endpoints update ID --monthly-cap USD|none)`
                  : ""
              }`
        );
      }
      if (sub === "create") {
        noExtra(positionals, 1);
        const body = await fields();
        const planRef = values.plan
          ? await resolvePlan(ctx, values.plan)
          : null;
        const templateRef = values.template
          ? await resolveTemplate(ctx, values.template)
          : null;
        if (planRef) {
          body.planId = planRef.id;
        }
        if (templateRef) {
          body.templateId = templateRef.id;
        }
        if (values.disk !== undefined) {
          body.diskGb = intFlag(values, "disk", 1, 2000);
        } else if (body.diskGb === undefined && planRef && templateRef) {
          // The documented default: the larger of the plan minimum and the template default.
          body.diskGb = Math.min(
            2000,
            Math.max(
              Number(planRef.diskGb) || 0,
              templateRef.defaultDiskGb ?? 0
            ) || 1
          );
        }
        const env = {
          ...(values["env-file"]
            ? parseEnvFile(await readText(ctx, values["env-file"]))
            : {}),
          ...parseEnvPairs(values.env ?? []),
        };
        if (Object.keys(env).length) {
          body.env = { ...(body.env ?? {}), ...env };
        }
        const constraints = buildConstraints(values);
        if (constraints) {
          body.constraints = { ...(body.constraints ?? {}), ...constraints };
        }
        for (const k of ["name", "planId", "templateId", "diskGb"]) {
          if (body[k] === undefined) {
            throw new UsageError(
              `${{ name: "--name", planId: "--plan", templateId: "--template", diskGb: "--disk" }[k]} is required (or put "${k}" in the -f file).`
            );
          }
        }
        const pricedPlan = planRef ?? (await resolvePlan(ctx, body.planId));
        const pricedTemplate =
          templateRef ?? (await resolveTemplate(ctx, body.templateId));
        const worker = listedPrice(
          pricedPlan,
          Number(body.diskGb) +
            (body.modelCache?.enabled
              ? Number(body.modelCache.sizeGb) || 0
              : 0),
          "on_demand",
          needsOf(pricedTemplate, body.constraints)
        );
        const created = await atShownPrice(
          ctx,
          values,
          shownOf(worker),
          ({ shownHourlyMicros }) =>
            client.createEndpoint({
              ...body,
              ...(shownHourlyMicros ? { shownHourlyMicros } : {}),
            })
        );
        const { endpoint } = created;
        return emit(
          ctx,
          created,
          () =>
            `Created ${endpointLine(endpoint)}\n${endpoint.url}${
              created.monthlySpendCapFromDefault
                ? `\nMonthly spending cap: ${endpoint.monthlySpendCapUsd} USD (the default for new endpoints; change it with --monthly-cap USD|none)`
                : ""
            }`
        );
      }
      if (sub === "update") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const body = await fields();
        if (values.template) {
          body.templateId = (await resolveTemplate(ctx, values.template)).id;
        }
        if (values.disk !== undefined) {
          body.diskGb = intFlag(values, "disk", 1, 2000);
        }
        const env = {
          ...(values["env-file"]
            ? parseEnvFile(await readText(ctx, values["env-file"]))
            : {}),
          ...parseEnvPairs(values.env ?? []),
        };
        if (Object.keys(env).length) {
          body.env = { ...(body.env ?? {}), ...env };
        }
        const keep = new Set(
          /** @type {string[]} */ ([
            ...(body.envKeep ?? []),
            ...(values["keep-env"] ?? []),
          ])
        );
        if (values["keep-other-env"]) {
          const { endpoint: current } = await client.endpoint(eid);
          for (const k of current?.envKeys ?? []) {
            if (!(body.env && k in body.env)) {
              keep.add(k);
            }
          }
        }
        if (values["keep-env"]?.length || values["keep-other-env"]) {
          body.envKeep = [...keep];
        }
        const constraints = buildConstraints(values);
        if (constraints) {
          body.constraints = { ...(body.constraints ?? {}), ...constraints };
        }
        if (Object.keys(body).length === 0) {
          throw new UsageError(
            "Nothing to change. Pass flags or -f FILE.json."
          );
        }
        const { endpoint } = await client.updateEndpoint(eid, body);
        return emit(
          ctx,
          { endpoint },
          () => `Updated ${endpointLine(endpoint)}`
        );
      }
      if (sub === "rm") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        await confirm(
          ctx,
          values,
          `Delete endpoint ${eid}? Requests stop at once.`
        );
        const res = await client.deleteEndpoint(eid);
        return emit(ctx, res, () => `${eid}: deleted.`);
      }
      if (sub === "pause" || sub === "resume" || sub === "stop") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const { endpoint } = await client.endpointAction(eid, sub);
        return emit(ctx, { endpoint }, () => endpointLine(endpoint));
      }
      if (sub === "rollout") {
        need(
          positionals,
          3,
          "endpoint ID and resume, cancel, start or rollback"
        );
        noExtra(positionals, 3);
        if (!["resume", "cancel", "start", "rollback"].includes(String(path))) {
          throw new UsageError(
            "The action must be resume, cancel, start or rollback."
          );
        }
        const { endpoint } = await client.endpointRollout(
          eid,
          /** @type {any} */ (path)
        );
        return emit(ctx, { endpoint }, () => {
          const r = endpoint.rollout;
          return `${endpointLine(endpoint)}${r ? `\nupdate: ${r.state}, ${r.replaced}/${r.total} old workers replaced${r.reason ? ` (${r.reason})` : ""}` : ""}`;
        });
      }
      if (sub === "groups") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const data = await client.endpointGroups(eid);
        return emit(ctx, data, () =>
          renderTable(
            [
              "GROUP",
              "PLANS (IN ORDER)",
              "MIN",
              "MAX",
              "WORKERS",
              "MAX PRICE/H",
            ],
            data.groups.map((/** @type {any} */ g) => [
              g.implicit ? `${g.name} (implicit)` : g.name,
              g.plans
                .map(
                  (/** @type {any} */ p) =>
                    `${p.name}${p.learnedPerf ? ` [perf ${p.learnedPerf.perf}]` : ""}`
                )
                .join(" > "),
              g.minWorkers,
              g.maxWorkers,
              `${g.readyWorkers}/${g.activeWorkers}`,
              g.maxPriceUsd ?? "-",
            ])
          )
        );
      }
      if (sub === "set-groups") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        if (!values.clear === !values.file) {
          throw new UsageError(
            "Pass -f FILE.json with a JSON array of groups, or --clear."
          );
        }
        const groups = values.clear
          ? []
          : await readJsonInput(ctx, /** @type {string} */ (values.file));
        if (!Array.isArray(groups)) {
          throw new UsageError("The file must hold a JSON array of groups.");
        }
        const data = await client.setEndpointGroups(eid, groups);
        return emit(ctx, data, () =>
          data.groups.length === 0
            ? `${eid}: one implicit group again.`
            : `${eid}: ${data.groups.length} group(s) saved.`
        );
      }
      if (sub === "set-key") {
        need(positionals, 3, "endpoint ID and API key ID (or none)");
        noExtra(positionals, 3);
        const k = /** @type {string} */ (positionals[2]);
        const data = await client.setEndpointApiKey(
          eid,
          k === "none" ? null : k
        );
        return emit(ctx, data, () =>
          data.apiKeyId
            ? `${eid}: usage now counts toward API key ${data.apiKeyId}.`
            : `${eid}: usage counts toward no API key, only the organization's limits.`
        );
      }
      if (sub === "metrics") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const win = values.window ?? values.range;
        if (win && !["1h", "24h", "7d"].includes(win)) {
          throw new UsageError("--window must be 1h, 24h or 7d.");
        }
        const m = await client.endpointMetrics(eid, win);
        return emit(ctx, m, () => {
          const s = m.summary ?? {};
          const ms = (/** @type {number|null|undefined} */ v) =>
            v === null || v === undefined ? "-" : `${v} ms`;
          const usd = (/** @type {string|null|undefined} */ v) =>
            v === null || v === undefined
              ? "-"
              : `$${(Number(v) / 1_000_000).toFixed(4)}`;
          return [
            `Window: ${m.window ?? win ?? "24h"} (${m.points?.length ?? 0} points of ${m.stepMinutes} min)`,
            `Requests: ${s.requests} (${s.requestsPerMinute ?? 0}/min), ${s.errors} errors, ${s.rejected} refused, ${s.requestTimeouts ?? 0} timed out`,
            `Latency p50/p95: ${ms(s.p50Ms)} / ${ms(s.p95Ms)}; queue wait p50/p95: ${ms(s.queueP50Ms)} / ${ms(s.queueP95Ms)}`,
            `Jobs: ${s.jobs ?? 0} (${s.jobsPerMinute ?? 0}/min): ${s.jobsSucceeded ?? 0} succeeded, ${s.jobsFailed ?? 0} failed, ${s.jobsTimedOut ?? 0} timed out, ${s.jobsExpired ?? 0} expired, ${s.jobsCancelled ?? 0} cancelled`,
            `Job queue p50/p95: ${ms(s.jobQueueP50Ms)} / ${ms(s.jobQueueP95Ms)}; execution p50/p95: ${ms(s.execP50Ms)} / ${ms(s.execP95Ms)}`,
            `Cold starts: ${s.coldStarts ?? 0}${s.coldStartP50Seconds === null || s.coldStartP50Seconds === undefined ? "" : ` (p50 ${s.coldStartP50Seconds} s, p95 ${s.coldStartP95Seconds} s)`}, warm starts: ${s.warmStarts ?? 0}`,
            `Cost: ${usd(s.costMicros)} estimated, ${usd(s.chargedMicros)} charged; ${usd(s.costPerHourMicros)}/h, ${usd(s.costPer1kRequestsMicros)} per 1000 calls`,
          ].join("\n");
        });
      }
      if (sub === "invoke") {
        need(positionals, 3, "endpoint ID and a path like /v1/models");
        noExtra(positionals, 3);
        if (/^\/*(\?.*)?$/.test(/** @type {string} */ (path))) {
          throw new UsageError(
            "Give a path on the endpoint's server, like /health or /v1/models: the endpoint root (/) cannot be called through the proxy."
          );
        }
        const method = String(
          values.method ?? (values.data === undefined ? "GET" : "POST")
        ).toUpperCase();
        if (method !== "GET" && method !== "POST") {
          throw new UsageError("-X must be GET or POST.");
        }
        const d = values.data;
        const body =
          d === undefined
            ? undefined
            : d === "-"
              ? await ctx.readStdin()
              : d.startsWith("@")
                ? await readText(ctx, d.slice(1))
                : d;
        const { data } = await client.invoke(
          eid,
          /** @type {string} */ (path),
          {
            method,
            body,
            contentType: values["content-type"],
            openai: Boolean(values.openai),
            sessionId: values.session,
          }
        );
        if (ctx.output !== "table") {
          /** @type {unknown} */
          let parsed = data.text;
          try {
            parsed = JSON.parse(data.text);
          } catch {
            // not JSON: keep the text
          }
          return emit(
            ctx,
            { contentType: data.contentType, body: parsed },
            () => ""
          );
        }
        ctx.out(String(data.text).replace(/\n$/, ""));
        return;
      }
      if (sub === "loadtest") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        return loadTest(ctx, client, eid, values);
      }
      if (sub === "jobs") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const { jobs } = await client.endpointJobs(
          eid,
          intFlag(values, "limit", 1, 100) ?? 50
        );
        return emit(ctx, { jobs }, () =>
          jobs.length === 0
            ? "No jobs."
            : renderTable(
                ["ID", "STATUS", "MODE", "PATH", "CREATED (UTC)"],
                jobs.map((/** @type {any} */ j) => [
                  j.id,
                  j.status,
                  j.mode,
                  j.path,
                  when(j.createdAt),
                ])
              )
        );
      }
      if (sub === "job" && values.wait) {
        need(positionals, 3, "endpoint ID and job ID");
        noExtra(positionals, 3);
        const jid = /** @type {string} */ (path);
        const limitSeconds = intFlag(values, "wait-timeout", 1, 86_400) ?? 600;
        const until = Date.now() + limitSeconds * 1000;
        const ended = ["succeeded", "failed", "cancelled", "expired"];
        /** @type {any} */
        let job;
        while (true) {
          const left = Math.ceil((until - Date.now()) / 1000);
          ({ job } = await client.endpointJob(
            eid,
            jid,
            Math.max(1, Math.min(60, left))
          ));
          if (ended.includes(job.status) || left <= 60) {
            break;
          }
        }
        if (!ended.includes(job.status)) {
          ctx.err(
            `Job ${jid} is still ${job.status} after ${limitSeconds} seconds; run the command again to keep waiting.`
          );
        }
        return emit(ctx, { job }, () => flatLines(job).join("\n"));
      }
      if (sub === "job" || sub === "cancel-job") {
        need(positionals, 3, "endpoint ID and job ID");
        noExtra(positionals, 3);
        const jid = /** @type {string} */ (path);
        if (sub === "cancel-job") {
          await confirm(ctx, values, `Cancel job ${jid}?`);
        }
        const { job } =
          sub === "job"
            ? await client.endpointJob(eid, jid)
            : await client.cancelJob(eid, jid);
        return emit(ctx, { job }, () => flatLines(job).join("\n"));
      }
      if (sub === "retry-job") {
        need(positionals, 3, "endpoint ID and job ID");
        noExtra(positionals, 3);
        const jid = /** @type {string} */ (path);
        /** @type {Record<string, unknown>} */
        const body = {};
        for (const [flag, key, lo, hi] of /** @type {const} */ ([
          ["priority", "priority", -10, 10],
          ["queue-ttl", "queueTtlSeconds", 60, 3600],
          ["result-ttl", "resultTtlSeconds", 60, 86_400],
        ])) {
          const v = intFlag(values, flag, lo, hi);
          if (v !== undefined) {
            body[key] = v;
          }
        }
        const { job } = await client.retryJob(
          eid,
          jid,
          body,
          idempotencyKey(values["idempotency-key"])
        );
        return emit(
          ctx,
          { job },
          () => `Queued job ${job.id} (${job.status}), a retry of ${jid}.`
        );
      }
      if (sub === "purge") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const olderThanSeconds = intFlag(values, "older-than", 0, 3600);
        const filter =
          olderThanSeconds === undefined ? {} : { olderThanSeconds };
        if (!values.yes) {
          const { count } = await client.purgeJobs(eid, {
            ...filter,
            dryRun: true,
          });
          if (count === 0) {
            return emit(
              ctx,
              { count: 0, dryRun: true },
              () => "No job is waiting. Nothing to cancel."
            );
          }
          await confirm(
            ctx,
            values,
            `Cancel ${count} waiting job${count === 1 ? "" : "s"} on ${eid}? Running jobs are not touched.`
          );
        }
        const out = await client.purgeJobs(eid, filter);
        return emit(
          ctx,
          out,
          () =>
            `Cancelled ${out.count} waiting job${out.count === 1 ? "" : "s"}.`
        );
      }
      if (sub === "health") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const { health } = await client.endpointHealth(eid);
        return emit(ctx, { health }, () =>
          [
            `Status: ${health.status}`,
            ...health.reasons.map((/** @type {any} */ r) => `  - ${r.message}`),
            `Workers: ${health.workers.ready} ready, ${health.workers.starting} starting, ${health.workers.unhealthy} unhealthy, ${health.workers.warm} warm`,
            `Queue: ${health.queue.queued} waiting${health.queue.oldestQueuedSeconds === null ? "" : ` (oldest ${health.queue.oldestQueuedSeconds} s)`}, ${health.queue.running} running`,
            `Last ${health.recent.windowMinutes} min: ${health.recent.requests} requests (${health.recent.requestErrors} errors), jobs ${health.recent.jobsSucceeded} done, ${health.recent.jobsFailed} failed, ${health.recent.jobsTimedOut} timed out, ${health.recent.jobsExpired} expired`,
            ...(health.rollout
              ? [
                  `Update: ${health.rollout.state} (${health.rollout.replaced}/${health.rollout.total})`,
                ]
              : []),
            ...(health.lastScaleEvent
              ? [
                  `Last scaling: ${health.lastScaleEvent.message} (${when(health.lastScaleEvent.createdAt)})`,
                ]
              : []),
          ].join("\n")
        );
      }
      if (sub === "submit") {
        need(positionals, 3, "endpoint ID and a path like /v1/embeddings");
        noExtra(positionals, 3);
        const method = String(values.method ?? "POST").toUpperCase();
        if (!["GET", "POST", "PUT"].includes(method)) {
          throw new UsageError("-X must be GET, POST or PUT.");
        }
        const d = values.data;
        const text =
          d === undefined
            ? undefined
            : d === "-"
              ? await ctx.readStdin()
              : d.startsWith("@")
                ? await readText(ctx, d.slice(1))
                : d;
        /** @type {Record<string, unknown>} */
        const body = {
          path,
          method,
          ...(values.query ? { query: values.query } : {}),
          ...(values.webhook ? { webhook: true } : {}),
          ...(values["keep-request"] ? { keepRequest: true } : {}),
        };
        const cost = intFlag(values, "cost", 1, 100);
        if (cost !== undefined) {
          body.cost = cost;
        }
        for (const [flag, key, lo, hi] of /** @type {const} */ ([
          ["priority", "priority", -10, 10],
          ["queue-ttl", "queueTtlSeconds", 60, 3600],
          ["result-ttl", "resultTtlSeconds", 60, 86_400],
        ])) {
          const v = intFlag(values, flag, lo, hi);
          if (v !== undefined) {
            body[key] = v;
          }
        }
        if (text !== undefined) {
          /** @type {unknown} */
          let input;
          try {
            input = JSON.parse(text);
          } catch {
            input = undefined;
          }
          if (input !== undefined && !values["content-type"]) {
            body.input = input;
          } else {
            body.bodyBase64 = Buffer.from(text).toString("base64");
            body.contentType = values["content-type"] ?? "text/plain";
          }
        }
        const { job } = await client.submitJob(eid, body);
        return emit(
          ctx,
          { job },
          () => `Queued job ${job.id} (${job.status}).`
        );
      }
      if (sub === "workers") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        if (values["max-events"] !== undefined && !values.watch) {
          throw new UsageError("--max-events needs --watch.");
        }
        if (!values.watch) {
          const { workers } = await client.endpoint(eid);
          return emit(ctx, { workers }, () => workersTable(workers));
        }
        const maxEvents = intFlag(values, "max-events", 1, 100_000);
        const ctl = new AbortController();
        let seen = 0;
        /** @type {string | null} */
        let lastEventId = null;
        const stamp = () => new Date().toISOString().slice(11, 19);
        // Connections in a row that ended before a first list: each pauses longer, and the fifth gives up.
        let failures = 0;
        /** @type {unknown} */
        let lastError = null;
        while (true) {
          let healthy = false;
          /** @type {number | null} */
          let retryAfter = null;
          try {
            for await (const ev of client.endpointWorkerEvents(eid, {
              signal: ctl.signal,
              lastEventId,
            })) {
              lastEventId = ev.id ?? lastEventId;
              /** @type {any} */
              let data = null;
              try {
                data = JSON.parse(ev.data);
              } catch {
                continue;
              }
              if (ev.event === "error") {
                throw new CliError(
                  data?.code === "not_found"
                    ? "Endpoint not found. Check the id."
                    : "The worker stream stopped. Run the command again."
                );
              }
              if (ev.event === "snapshot") {
                healthy = true;
                failures = 0;
                emit(ctx, { event: "snapshot", workers: data.workers }, () =>
                  workersTable(data.workers)
                );
              } else if (ev.event === "worker") {
                emit(
                  ctx,
                  { event: "worker", change: data.change, worker: data.worker },
                  () =>
                    `${stamp()}  ${data.change.padEnd(7)}  ${workerLine(data.worker)}`
                );
              } else {
                continue;
              }
              seen += 1;
              if (maxEvents !== undefined && seen >= maxEvents) {
                ctl.abort();
                return;
              }
            }
          } catch (e) {
            // A refusal that retrying cannot fix ends the command; a dropped connection or a busy server does not.
            if (
              e instanceof CliError ||
              (e instanceof ApiError && e.status < 500 && e.status !== 429)
            ) {
              throw e;
            }
            lastError = e;
            retryAfter = e instanceof ApiError ? (e.retryAfter ?? null) : null;
          }
          // The server ends each stream after a few minutes (and the network may drop it): open it again.
          if (healthy) {
            await ctx.sleep(3000);
            continue;
          }
          failures += 1;
          // A Retry-After over a minute is the user's to honour, never cut short: reconnecting sooner is refused again.
          if (failures >= 5 || (retryAfter !== null && retryAfter > 60)) {
            throw lastError instanceof Error
              ? lastError
              : new CliError(
                  "The worker stream keeps closing before it sends anything. Try again later."
                );
          }
          // Jitter only adds to the server's Retry-After, so watchers refused together do not all come back at once.
          await ctx.sleep(
            retryAfter
              ? retryAfter * 1000 + Math.random() * 250 * failures
              : Math.min(3000 * 2 ** Math.min(failures, 4), 30_000)
          );
        }
      }
      if (sub === "logs") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const res = await client.endpointLogs(eid, {
          tail: intFlag(values, "tail", 1, 500),
          worker: values.worker,
        });
        return emit(ctx, res, () =>
          res.workers.length === 0
            ? "No workers."
            : res.workers
                .map(
                  (/** @type {any} */ w) =>
                    `==> ${w.serverId} ${w.label} (${w.status})${w.error ? " [log unavailable]" : ""}\n${String(w.logs).replace(/\n$/, "")}`
                )
                .join("\n\n") +
              (res.skipped > 0
                ? `\n\n${res.skipped} more worker(s) not shown.`
                : "")
        );
      }
      if (sub === "job-logs") {
        need(positionals, 3, "endpoint ID and job ID");
        noExtra(positionals, 3);
        const { job } = await client.endpointJobLogs(eid, String(path), {
          tail: intFlag(values, "tail", 1, 500),
        });
        return emit(ctx, { job }, () =>
          job.available
            ? `==> ${job.jobId} (${job.jobStatus}${job.errorCode ? `, ${job.errorCode}` : ""}) on ${job.serverId}\n${String(job.logs).replace(/\n$/, "")}`
            : `${job.jobId}: no log (${job.reason === "not_dispatched" ? "the job never reached a worker" : job.reason === "worker_gone" ? "its worker was released" : "the log cannot be read right now, try again"}).`
        );
      }
      if (sub === "presets") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const data = await client.endpointPresets(eid);
        const usd = (/** @type {string} */ v) =>
          `$${(Number(v) / 1_000_000).toFixed(4)}`;
        return emit(ctx, data, () =>
          renderTable(
            [
              "PRESET",
              "MIN",
              "MAX",
              "WARM",
              "IDLE S",
              "QUEUE S",
              "IDLE/H",
              "FULL/H",
              "",
            ],
            data.presets.map((/** @type {any} */ p) => [
              p.name,
              p.settings.minWorkers,
              p.settings.maxWorkers,
              p.settings.minWarmWorkers,
              p.settings.idleSeconds,
              p.settings.targetQueueSeconds,
              usd(p.idleHourlyMicros),
              usd(p.maxHourlyMicros),
              p.current ? "current" : "",
            ])
          )
        );
      }
      if (sub === "preset") {
        need(
          positionals,
          3,
          "endpoint ID and scale_to_zero, always_warm or burst"
        );
        noExtra(positionals, 3);
        if (!["scale_to_zero", "always_warm", "burst"].includes(String(path))) {
          throw new UsageError(
            "The preset must be scale_to_zero, always_warm or burst."
          );
        }
        const { endpoint } = await client.applyEndpointPreset(
          eid,
          String(path)
        );
        return emit(ctx, { endpoint }, () => endpointLine(endpoint));
      }
      if (sub === "releases") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const data = await client.endpointReleases(eid, {
          limit: intFlag(values, "limit", 1, 50),
        });
        return emit(ctx, data, () =>
          data.releases.length === 0
            ? "No releases yet: one is recorded at the next change."
            : renderTable(
                ["VERSION", "TIME (UTC)", "BY", "SOURCE", "CHANGES", ""],
                data.releases.map((/** @type {any} */ r) => [
                  r.version,
                  when(r.createdAt),
                  r.actor
                    ? (r.actor.name ?? r.actor.email ?? "a team member")
                    : "system",
                  r.restoredFrom
                    ? `${r.source} of ${r.restoredFrom}`
                    : r.source,
                  r.changes.map((/** @type {any} */ c) => c.field).join(", ") ||
                    "-",
                  r.current ? "current" : "",
                ])
              )
        );
      }
      if (sub === "restore") {
        need(positionals, 3, "endpoint ID and release VERSION");
        noExtra(positionals, 3);
        const version = Number(path);
        if (!Number.isInteger(version) || version < 1) {
          throw new UsageError("VERSION must be a release number (1 or more).");
        }
        await confirm(
          ctx,
          values,
          `Restore release ${version} of ${eid}? A change of the worker setup starts a rolling update.`
        );
        const { endpoint, changed } = await client.restoreEndpointRelease(
          eid,
          version
        );
        return emit(ctx, { endpoint, changed }, () =>
          changed
            ? `${endpointLine(endpoint)}\nRelease ${version} restored.`
            : `${eid} already has the settings of release ${version}.`
        );
      }
      if (sub === "requests") {
        need(positionals, 2, "endpoint ID");
        noExtra(positionals, 2);
        const q = {
          status: values.status,
          kind: values.kind,
          before: values.before,
          limit: intFlag(values, "limit", 1, 500),
        };
        if (values.csv) {
          return ctx.out(
            String(await client.endpointRequestsCsv(eid, q)).replace(/\n$/, "")
          );
        }
        const { requests } = await client.endpointRequests(eid, q);
        return emit(ctx, { requests }, () =>
          requests.length === 0
            ? "No requests."
            : renderTable(
                ["TIME (UTC)", "ID", "KIND", "STATUS", "MS"],
                requests.map((/** @type {any} */ r) => [
                  when(r.createdAt ?? r.at),
                  r.id,
                  r.kind,
                  r.status,
                  r.latencyMs,
                ])
              )
        );
      }
      if (sub !== undefined) {
        unknownSub("endpoints", sub);
      }
      const { endpoints } = await client.endpoints();
      emit(ctx, { endpoints }, () =>
        endpoints.length === 0
          ? "No endpoints."
          : `${renderTable(
              ["ID", "NAME", "STATUS", "WORKERS", "URL"],
              endpoints.map((/** @type {any} */ e) => [
                e.id,
                e.name,
                e.keyLimit?.reached === true
                  ? `${e.status} (key limit reached)`
                  : e.status,
                `${e.minWorkers ?? 0}-${e.maxWorkers ?? "?"}`,
                e.url,
              ])
            )}${keyLimitFooter(endpoints)}`
      );
    },
  };
}

/** Mount point of the volume on the short-lived upload server. */
export const UPLOAD_MOUNT = "/volume";

/**
 * `apidly volumes upload`: a volume can only be reached from a server on its own hardware, so this launches the
 * cheapest plan that can start there now with the volume mounted, copies with scp, and destroys the server, also
 * when the copy fails or is stopped. The customer pays for that server like any other (per second, shown first).
 * @param {import("./commands.js").Ctx} ctx @param {Record<string, any>} values @param {string} vid @param {string} local
 */
async function uploadToVolume(ctx, values, vid, local) {
  if (ctx.output !== "table" && !values.yes) {
    throw new UsageError(
      "upload with --json or --output launches a server you pay for: add --yes."
    );
  }
  const dest = typeof values.dest === "string" ? values.dest : "";
  if (dest && !/^[A-Za-z0-9._\-/]+$/.test(dest)) {
    throw new UsageError(
      "--dest: use letters, digits and . _ - / only, for example models/llama."
    );
  }
  const client = api(ctx);
  const { availability } = await client.volumeAvailability(vid);
  if (availability.state !== "available_now" || !availability.plans?.length) {
    throw new CliError(
      `Volume ${vid} cannot take a server now (${availability.state}). ${availability.state === "in_use" ? "It is mounted by a server: copy with `apidly scp` to that server instead." : `Try again later, or check \`apidly volumes availability ${vid}\`.`}`
    );
  }
  const micros = (/** @type {any} */ p) =>
    BigInt(
      p.hourlyPriceMicros ?? usdToMicros(p.hourlyPriceUsd, "hourlyPriceUsd")
    );
  const candidates = values.plan
    ? availability.plans.filter(
        (/** @type {any} */ p) => p.slug === values.plan || p.id === values.plan
      )
    : [...availability.plans].sort(
        (/** @type {any} */ a, /** @type {any} */ b) =>
          micros(a) < micros(b) ? -1 : micros(a) > micros(b) ? 1 : 0
      );
  const picked = candidates[0];
  if (!picked) {
    throw new CliError(
      `Plan "${values.plan}" cannot start on this volume's host now. Plans that can: ${availability.plans.map((/** @type {any} */ p) => p.slug).join(", ")}.`
    );
  }
  const plan = await resolvePlan(ctx, picked.id);
  const template = await resolveTemplate(
    ctx,
    String(values.template ?? "ubuntu-cuda")
  );
  /** @type {string[]} */
  let sshKeyIds = values["ssh-key"] ?? [];
  if (sshKeyIds.length === 0) {
    const defaults = await client
      .orgDefaults()
      .then((/** @type {any} */ r) => r.defaults)
      .catch(() => null);
    sshKeyIds = defaults?.sshKeyIds ?? [];
  }
  if (sshKeyIds.length === 0) {
    const { items: keys } = await client.sshKeys({});
    if (keys.length !== 1) {
      throw new CliError(
        "The upload server needs an SSH key. Pass --ssh-key ID (see `apidly ssh-keys`)."
      );
    }
    sshKeyIds = [keys[0].id];
  }
  const body = {
    planId: plan.id,
    templateId: template.id,
    label: `upload-${vid}`.slice(0, 60),
    diskGb: Math.max(plan.diskGb ?? 10, template.defaultDiskGb ?? 0),
    sshKeyIds,
    env: {},
    volumeId: vid,
    volumeMountPath: UPLOAD_MOUNT,
  };
  const { quote } = await client.estimateServer(body);
  if (quote.blockers?.length) {
    throw new CliError(
      `The upload server would be refused: ${quote.blockers.map((/** @type {any} */ b) => b.message).join(" ")}`
    );
  }
  ctx.err(
    `Upload to ${vid}: a short-lived server (${plan.gpuCount}x ${plan.gpuModel}, ${plan.slug}) on the volume's host at ${rate(quote.totalHourlyUsd)} per hour, billed per second like any server, from its start until it is destroyed right after the copy. The volume keeps its own price.`
  );
  await confirm(ctx, values, "Launch it and upload?");
  const uploadKey = idempotencyKey(undefined);
  const { data } = await atShownPrice(
    ctx,
    values,
    {
      shownHourlyMicros: quote.totalHourlyMicros,
      shownStorageHourlyMicros: quote.storageHourlyMicros,
      shownTransferMicrosPerGb: quote.transferPriceMicrosPerGb,
    },
    (price) => client.deploy({ ...body, ...price }, uploadKey),
    () => "Run the command again to see and accept the new price."
  );
  const server = data.server;
  if (!server) {
    throw new CliError(
      `The upload server was not created (${data.deployment?.status ?? "unknown"}${data.deployment?.reason ? `: ${data.deployment.reason}` : ""}). Nothing is charged for it.`
    );
  }
  let copied = false;
  try {
    const running = await waitForServer(ctx, server.id, "running", values);
    const ssh = running.connection?.ssh;
    if (!ssh) {
      throw new CliError(
        `The upload server ${server.id} has no SSH address. Nothing was copied.`
      );
    }
    assertSafeSshTarget(ssh, "the upload");
    const target = `${ssh.user}@${ssh.host}:${UPLOAD_MOUNT}/${dest.replace(/^\/+/, "")}`;
    const args = [
      "-P",
      String(ssh.port),
      "-o",
      "StrictHostKeyChecking=accept-new",
    ];
    if (values.identity) {
      args.push("-i", values.identity);
    }
    if (values.recursive) {
      args.push("-r");
    }
    args.push(local, target);
    const code = await ctx.runProcess("scp", args);
    if (code !== 0) {
      throw Object.assign(new CliError(`scp exited with code ${code}.`), {
        exitCode: code,
      });
    }
    copied = true;
  } finally {
    // Always destroyed: a copy that failed or was stopped must not leave a paid server behind.
    await client.destroy(server.id).catch(() => {
      ctx.err(
        `Could not destroy the upload server ${server.id}: destroy it with \`apidly destroy ${server.id}\` so it stops costing.`
      );
    });
  }
  return emit(
    ctx,
    { volumeId: vid, serverId: server.id, destroyed: true, copied },
    () =>
      `Uploaded ${local} to volume ${vid}${dest ? ` (${dest})` : ""}. The upload server ${server.id} was destroyed.`
  );
}
