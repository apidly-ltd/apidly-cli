import { UsageError } from "./errors.js";
import { balanceMoney, money, renderKv, renderTable } from "./format.js";
import {
  api,
  confirm,
  dollarsToCents,
  emit,
  idempotencyKey,
  need,
  noExtra,
  toNumber,
} from "./helpers.js";

/*
 * Sub-accounts, credit transfers between an organization and its sub-accounts, your own sign-in history and the networks
 * an organization was used from. Each belongs to a platform switch that is off by default; while it is off the API
 * answers 404 `feature_unavailable` and the command prints that sentence.
 */

/** @typedef {import("./helpers.js").Command} Command */

const YES = /** @type {const} */ ({
  type: "boolean",
  short: "y",
  description: "Do not ask",
});

/** `--limit 25.50` -> 2550 cents, `--limit none` -> null. @param {string | undefined} v */
function limitCents(v) {
  if (v === undefined) {
    return;
  }
  return v === "none" ? null : dollarsToCents(v, "--limit");
}

/**
 * @param {any} c
 * @returns {[string, unknown][]}
 */
const childRows = (c) => [
  ["ID", c.id],
  ["Name", c.name],
  ["Status", c.status],
  ["Balance", balanceMoney(c.balanceUsd)],
  ["Usage this month", money(c.monthSpendUsd)],
  ["Monthly limit", c.spendLimitUsd ? money(c.spendLimitUsd) : "none"],
  ["Members", c.members],
  ["Servers", c.servers],
];

/** @returns {Command[]} */
export function accountCommands() {
  return [
    {
      name: "sub-accounts",
      summary:
        "List, create, limit, pause, resume and close sub-accounts of your organization",
      usage: [
        "apidly sub-accounts",
        "apidly sub-accounts usage",
        "apidly sub-accounts show ID",
        "apidly sub-accounts create NAME [--limit USD|none]",
        "apidly sub-accounts set ID [--name TEXT] [--limit USD|none]",
        "apidly sub-accounts pause|resume|close ID [--yes]",
      ],
      subcommands: [
        "list",
        "usage",
        "show",
        "create",
        "set",
        "pause",
        "resume",
        "close",
      ],
      options: {
        limit: {
          type: "string",
          description:
            "create, set: monthly spending limit in US dollars, or none",
        },
        name: { type: "string", description: "set: new name" },
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub = "list", id] = positionals;
        const client = api(ctx);
        if (sub === "list") {
          noExtra(positionals, 1);
          const { children } = await client.listChildren();
          return emit(ctx, { children }, () =>
            children.length === 0
              ? "No sub-accounts yet. Create one with `apidly sub-accounts create NAME`."
              : renderTable(
                  ["ID", "NAME", "STATUS", "BALANCE", "THIS MONTH", "LIMIT"],
                  children.map((/** @type {any} */ c) => [
                    c.id,
                    c.name,
                    c.status,
                    balanceMoney(c.balanceUsd),
                    money(c.monthSpendUsd),
                    c.spendLimitUsd ? money(c.spendLimitUsd) : "none",
                  ])
                )
          );
        }
        if (sub === "usage") {
          noExtra(positionals, 1);
          const { usage: u } = await client.childrenUsage();
          return emit(ctx, { usage: u }, () =>
            renderTable(
              ["ORGANIZATION", "BALANCE", `USAGE ${u.month}`],
              [
                [
                  u.parent.name,
                  balanceMoney(u.parent.balanceUsd),
                  money(u.parent.monthSpendUsd),
                ],
                ...u.children.map((/** @type {any} */ c) => [
                  `  ${c.name}`,
                  balanceMoney(c.balanceUsd),
                  money(c.monthSpendUsd),
                ]),
                [
                  "Total",
                  balanceMoney(u.total.balanceUsd),
                  money(u.total.monthSpendUsd),
                ],
              ]
            )
          );
        }
        if (sub === "create") {
          need(positionals, 2, "name");
          noExtra(positionals, 2);
          const body = /** @type {Record<string, unknown>} */ ({ name: id });
          const limit = limitCents(values.limit);
          if (limit !== undefined) {
            body.spendLimitCents = limit;
          }
          const { child } = await client.createChild(
            body,
            idempotencyKey(undefined)
          );
          return emit(ctx, { child }, () => renderKv(childRows(child)));
        }
        need(positionals, 2, "sub-account ID");
        noExtra(positionals, 2);
        const childId = /** @type {string} */ (id);
        let res;
        if (sub === "show") {
          res = await client.getChild(childId);
        } else if (sub === "set") {
          const body = /** @type {Record<string, unknown>} */ ({});
          if (values.name !== undefined) {
            body.name = values.name;
          }
          const limit = limitCents(values.limit);
          if (limit !== undefined) {
            body.spendLimitCents = limit;
          }
          if (Object.keys(body).length === 0) {
            throw new UsageError("Pass --name or --limit.");
          }
          res = await client.updateChild(childId, body);
        } else if (sub === "pause" || sub === "resume" || sub === "close") {
          if (sub !== "resume") {
            await confirm(
              ctx,
              values,
              sub === "pause"
                ? `Pause ${childId}? Its servers stop and changes there are refused.`
                : `Close ${childId}? Its API keys are revoked. This cannot be undone.`
            );
          }
          res = await client.childAction(
            childId,
            sub === "pause" ? "suspend" : sub
          );
        } else {
          throw new UsageError(
            "Use list, usage, show, create, set, pause, resume or close."
          );
        }
        return emit(ctx, { child: res.child }, () =>
          renderKv(childRows(res.child))
        );
      },
    },
    {
      name: "credit-transfers",
      summary:
        "Move paid credit between your organization and its sub-accounts",
      usage: [
        "apidly credit-transfers [--limit N] [--cursor CURSOR]",
        "apidly credit-transfers to SUB_ACCOUNT_ID USD [--note TEXT] [--idempotency-key KEY] [--yes]",
        "apidly credit-transfers from SUB_ACCOUNT_ID USD [--note TEXT] [--idempotency-key KEY] [--yes]",
      ],
      subcommands: ["list", "to", "from"],
      options: {
        note: {
          type: "string",
          description:
            "to, from: note on both statements (up to 200 characters)",
        },
        limit: {
          type: "string",
          description: "Return at most N items (default 50)",
        },
        cursor: {
          type: "string",
          description: "Continue from a nextCursor",
        },
        "idempotency-key": {
          type: "string",
          description:
            "Your own Idempotency-Key (a retry with it never repeats)",
        },
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub = "list", childId, amount] = positionals;
        const client = api(ctx);
        if (sub === "list") {
          noExtra(positionals, 1);
          const limit =
            values.limit === undefined
              ? undefined
              : Math.trunc(toNumber(values.limit, "--limit"));
          if (limit !== undefined && (limit < 1 || limit > 200)) {
            throw new UsageError("--limit must be 1 to 200.");
          }
          const res = await client.listCreditTransfers({
            ...(limit === undefined ? {} : { limit }),
            ...(values.cursor ? { cursor: values.cursor } : {}),
          });
          if (res.nextCursor && ctx.output === "table" && !ctx.quiet) {
            ctx.err(`More transfers exist. Use --cursor ${res.nextCursor}`);
          }
          return emit(ctx, res, () =>
            [
              renderKv([
                ["Paid credit left", balanceMoney(res.available.paidUsd)],
                [
                  "Promotional (not transferable)",
                  balanceMoney(res.available.promoUsd),
                ],
                [
                  "Transferable now",
                  balanceMoney(res.available.transferableUsd),
                ],
                [
                  "Per transfer",
                  `${money(res.limits.minUsd)} to ${money(res.limits.maxUsd)}`,
                ],
                [
                  "Today",
                  `${money(res.limits.dailyUsedUsd)} of ${money(res.limits.dailyCapUsd)}`,
                ],
              ]),
              "",
              res.transfers.length === 0
                ? "No transfers yet."
                : renderTable(
                    ["WHEN", "FROM", "TO", "AMOUNT", "NOTE"],
                    res.transfers.map((/** @type {any} */ t) => [
                      t.createdAt,
                      t.direction === "to_child" ? t.parentName : t.childName,
                      t.direction === "to_child" ? t.childName : t.parentName,
                      money(t.amountUsd),
                      t.note,
                    ])
                  ),
            ].join("\n")
          );
        }
        if (sub !== "to" && sub !== "from") {
          throw new UsageError("Use list, to or from.");
        }
        need(positionals, 3, "sub-account ID and amount in US dollars");
        noExtra(positionals, 3);
        const cents = dollarsToCents(/** @type {string} */ (amount), "USD");
        await confirm(
          ctx,
          values,
          sub === "to"
            ? `Move ${money(cents / 100)} to ${childId}?`
            : `Move ${money(cents / 100)} from ${childId} back to this organization?`
        );
        const res = await client.createCreditTransfer(
          {
            childId,
            direction: sub === "to" ? "to_child" : "to_parent",
            amountCents: cents,
            ...(values.note ? { note: values.note } : {}),
          },
          idempotencyKey(values["idempotency-key"])
        );
        const t = res.transfer;
        return emit(ctx, res, () =>
          res.created
            ? `Moved ${money(t.amountUsd)} (${t.id}).`
            : `Already done with this key: ${money(t.amountUsd)} (${t.id}).`
        );
      },
    },
    {
      name: "sign-ins",
      summary:
        "Your recent sign-ins: time, method, network and device family (needs a full key)",
      usage: ["apidly sign-ins"],
      async run(ctx, { positionals }) {
        noExtra(positionals, 0);
        const { signIns } = await api(ctx).signIns();
        return emit(ctx, { signIns }, () =>
          signIns.length === 0
            ? "No sign-ins in the last 90 days."
            : renderTable(
                ["WHEN", "METHOD", "NETWORK", "DEVICE"],
                signIns.map((/** @type {any} */ s) => [
                  s.at,
                  s.method,
                  s.network,
                  s.commandLine
                    ? "command line"
                    : [s.browser, s.os].filter(Boolean).join(" on "),
                ])
              )
        );
      },
    },
    {
      name: "networks",
      summary: "Networks your organization was used from in the last 90 days",
      usage: ["apidly networks"],
      async run(ctx, { positionals }) {
        noExtra(positionals, 0);
        const { networks } = await api(ctx).networks();
        return emit(ctx, { networks }, () =>
          networks.length === 0
            ? "No activity with a recorded network in the last 90 days."
            : renderTable(
                [
                  "NETWORK",
                  "LAST USED",
                  "FIRST USED",
                  "EVENTS",
                  "SIGN-INS",
                  "KEYS",
                ],
                networks.map((/** @type {any} */ n) => [
                  n.network,
                  n.lastSeenAt,
                  n.firstSeenAt,
                  n.events,
                  n.signIns,
                  n.keys,
                ])
              )
        );
      },
    },
  ];
}
