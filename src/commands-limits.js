import { LIMIT_DOCS_URL } from "./errors.js";
import { balanceMoney, money, renderKv, runway } from "./format.js";
import { api, emit, noExtra } from "./helpers.js";

/** @typedef {import("./helpers.js").Command} Command */

/** Shown for anything this key could not read. It is never "unlimited": not knowing is not the same as no limit. */
export const NOT_VISIBLE = "not visible to this key";

/** The reference page that lists every limit and who can change it. */
export const SPENDING_LIMITS_DOCS_URL =
  "https://apidly.com/docs/spending-limits";

/**
 * After sign-in: one line when the key just saved has no monthly spending limit (the API reported the field, and it is
 * null), so a first-time user hears about the limit before the key goes to an agent. Null otherwise (limit set, field
 * not reported, per-server token).
 * @param {any} me the `GET /me` answer @param {string} keysPage the console's API keys page
 * @returns {string | null}
 */
export function noKeyLimitNote(me, keysPage) {
  const k = me?.key;
  if (!k || k.kind === "server" || !("monthlyLimitMicros" in k)) {
    return null;
  }
  if (k.monthlyLimitMicros !== null) {
    return null;
  }
  return `This key has no monthly spending limit. Before an AI agent or a script uses it, set one at ${keysPage}. Every limit: ${SPENDING_LIMITS_DOCS_URL}`;
}

/** Micros (integer string or number) to a decimal USD string with six places, or null. @param {unknown} v */
function usdFromMicros(v) {
  if (v === null || v === undefined || v === "") {
    return null;
  }
  try {
    const n = BigInt(/** @type {any} */ (v));
    const abs = n < 0n ? -n : n;
    return `${n < 0n ? "-" : ""}${abs / 1_000_000n}.${String(abs % 1_000_000n).padStart(6, "0")}`;
  } catch {
    // A figure that is not a whole number of micros is treated as not reported.
    return null;
  }
}

/**
 * One limit with what is used and what is left. `limit` and `used` are decimal USD strings (null = not reported).
 * `reported` says whether the API sent the limit field at all; a reported null limit means no limit is set.
 * @param {boolean} reported @param {string | null} limit @param {string | null} used
 */
function room(reported, limit, used) {
  if (!reported) {
    return { known: false, reason: NOT_VISIBLE };
  }
  if (limit === null) {
    return { known: true, limitUsd: null, usedUsd: used, leftUsd: null };
  }
  const left =
    used === null ? null : Math.max(0, Number(limit) - Number(used)).toFixed(6);
  return { known: true, limitUsd: limit, usedUsd: used, leftUsd: left };
}

/** @param {{ known: boolean, limitUsd?: string | null, usedUsd?: string | null, leftUsd?: string | null }} r */
function line(r) {
  if (!r.known) {
    return NOT_VISIBLE;
  }
  if (r.limitUsd === null || r.limitUsd === undefined) {
    return `no limit set (used ${r.usedUsd === null ? "-" : money(r.usedUsd)} this month)`;
  }
  return `${money(r.limitUsd)} a month, used ${r.usedUsd === null ? "-" : money(r.usedUsd)}, ${r.leftUsd === null ? "-" : money(r.leftUsd)} left`;
}

/** @returns {Command[]} */
export function limitsCommands() {
  return [
    {
      name: "limits",
      summary:
        "Show this key's limit, the member limit, the monthly budget, balance and runway in one view",
      usage: ["apidly limits"],
      async run(ctx, { positionals }) {
        noExtra(positionals, 0);
        const client = api(ctx);
        const me = /** @type {any} */ (await client.me());
        const k = me?.key ?? {};
        if (k.kind === "server") {
          return emit(
            ctx,
            {
              key: { kind: "server", prefix: k.prefix ?? null },
              note: "A per-server token launches nothing, so no spending limit applies to it.",
            },
            () =>
              "This is a per-server token. It launches nothing, so no spending limit applies to it."
          );
        }
        const keyLimit = room(
          "monthlyLimitMicros" in k,
          usdFromMicros(k.monthlyLimitMicros),
          usdFromMicros(k.monthToDateMicros)
        );
        const m = me?.member;
        const memberLimit = room(
          Boolean(m) && "monthlyLimitMicros" in m,
          usdFromMicros(m?.monthlyLimitMicros),
          usdFromMicros(m?.monthToDateMicros)
        );
        /** @type {any} */
        let budget = { known: false, reason: NOT_VISIBLE };
        try {
          const s = /** @type {any} */ (await client.budgetStatus())?.status;
          if (s) {
            budget = {
              ...room(
                true,
                s.budgetMicros === undefined
                  ? (s.budgetUsd ?? null)
                  : usdFromMicros(s.budgetMicros),
                s.spentMicros === undefined
                  ? (s.spentUsd ?? null)
                  : usdFromMicros(s.spentMicros)
              ),
              month: s.month ?? null,
              level: s.level ?? null,
              stopsServersAtBudget: Boolean(s.hardStop),
            };
          }
        } catch (e) {
          if (/** @type {any} */ (e)?.status !== 403) {
            throw e;
          }
          // 403: this key may not read the budget; it stays "not visible to this key".
        }
        const b = me?.balance ?? null;
        const out = {
          key: {
            name: k.name ?? null,
            prefix: k.prefix ?? null,
            scope: k.scope ?? null,
            monthlyLimit: keyLimit,
          },
          member: { monthlyLimit: memberLimit },
          organization: {
            monthlyBudget: budget,
            balanceUsd: b?.balanceUsd ?? null,
            runwayHours: b?.runwayHours ?? null,
          },
          note: "An agent cannot raise any of these. Limits are checked about every minute; once a limit is reached, new launches are refused.",
          docs: LIMIT_DOCS_URL,
        };
        emit(ctx, out, () => {
          const bud =
            budget.known === false
              ? NOT_VISIBLE
              : `${line(budget)}${budget.stopsServersAtBudget ? ", servers stop at the budget" : ""}`;
          return [
            renderKv([
              ["API key", `${k.name ?? "-"} (${k.prefix ?? "-"}...)`],
              ["Key scope", k.scope ?? NOT_VISIBLE],
              ["Key limit", line(keyLimit)],
              ["Member limit", line(memberLimit)],
              ["Monthly budget", bud],
              ["Balance", b ? balanceMoney(b.balanceUsd) : NOT_VISIBLE],
              ["Runway", b ? runway(b.runwayHours) : NOT_VISIBLE],
            ]),
            "",
            "An agent cannot raise these. Limits are checked about every minute; once a limit is reached, new launches are refused.",
            `When one is reached, stop and ask a person: ${LIMIT_DOCS_URL}`,
          ].join("\n");
        });
      },
    },
  ];
}
