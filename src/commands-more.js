import { writeFile } from "node:fs/promises";
import { reviewLines } from "./commands-guided.js";
import {
  CREDENTIALS_IN_URL,
  checkProfileName,
  configPath,
  DEFAULT_PROFILE,
  listProfiles,
  loadConfig,
  normalizeApiUrl,
  profileEntry,
  saveConfig,
  selectedProfile,
  urlHasCredentials,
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
  idempotencyKey,
  LIST_OPTIONS,
  microsToUsd,
  moreHint,
  need,
  noExtra,
  noSshMessage,
  onOff,
  pageArgs,
  readJsonInput,
  readSecretEnv,
  SECRET_ENV_OPTIONS,
  shellQuote,
  toNumber,
  tryInsteadLines,
} from "./helpers.js";
import {
  atShownPrice,
  EXPECTED_PRICE,
  listedPrice,
  needsOf,
  priceOf,
  shownOf,
} from "./price-guard.js";

/** USD per token as a string -> USD per million tokens, for the model table. @param {unknown} v */
function perMillion(v) {
  const n = Number(v);
  return Number.isFinite(n) ? String(Math.round(n * 1e6 * 1e6) / 1e6) : "-";
}

const WEBHOOK_FORMATS = ["json", "slack", "discord", "teams", "gchat"];
/** `--format` of `webhooks add|update`, checked here so a typo is a usage error, not a 400. @param {unknown} v */
function webhookFormat(v) {
  if (v === undefined) {
    return;
  }
  const f = String(v).trim().toLowerCase();
  if (!WEBHOOK_FORMATS.includes(f)) {
    throw new UsageError(
      `--format must be one of ${WEBHOOK_FORMATS.join(", ")}.`
    );
  }
  return f;
}

/** @typedef {import("./helpers.js").Command} Command */

/** Options of the commands that save a PDF. */
const PDF_OPTIONS = /** @type {const} */ ({
  out: {
    type: "string",
    description:
      "PDF output file (default: apidly-statement-YYYY-MM.pdf or apidly-receipt-ID.pdf)",
  },
  lang: {
    type: "string",
    description:
      "PDF label language (a locale code such as de; English when the PDF font cannot draw it)",
  },
});

const day = (/** @type {string | null | undefined} */ s) =>
  s?.slice(0, 16).replace("T", " ");

/**
 * Print a list response the same way for every list command.
 * @param {import("./helpers.js").Ctx} ctx
 * @param {string} key
 * @param {any[]} items
 * @param {string | null} nextCursor
 * @param {string} empty
 * @param {string[]} headers
 * @param {(item: any) => (string | number | null | undefined)[]} row
 */
function listOut(ctx, key, items, nextCursor, empty, headers, row) {
  emit(ctx, { [key]: items, nextCursor }, () =>
    items.length === 0 ? empty : renderTable(headers, items.map(row))
  );
  moreHint(ctx, nextCursor);
}

/** "25" or "25.50" to cents. @param {string} v */
export function usdToCents(v) {
  if (!/^\d+(\.\d{1,2})?$/.test(v)) {
    throw new UsageError(
      `AMOUNT must be US dollars like 25 or 25.50, got "${v}".`
    );
  }
  return Math.round(Number(v) * 100);
}

/**
 * The `--tools` file of `model chat`: a JSON list of tool definitions.
 * @param {import("./helpers.js").Ctx} ctx @param {string} file
 */
async function readToolsFile(ctx, file) {
  const tools = await readJsonInput(ctx, file, "--tools");
  if (!Array.isArray(tools)) {
    throw new CliError(`${file} must hold a JSON list of tool definitions.`);
  }
  return tools;
}

/** @returns {Command[]} */
export function moreCommands() {
  return [
    {
      name: "avoided-machines",
      summary:
        "Stop placing your servers on a piece of hardware: mark one by its server, list, remove",
      usage: [
        "apidly avoided-machines",
        "apidly avoided-machines add SERVER [--reason TEXT]",
        "apidly avoided-machines rm ENTRY_ID [--yes]",
      ],
      subcommands: ["add", "rm"],
      options: {
        reason: {
          type: "string",
          description:
            "Why you avoid it, for your own list (up to 200 characters)",
        },
        yes: { type: "boolean", short: "y", description: "Do not ask" },
      },
      async run(ctx, { values, positionals }) {
        const [sub, arg] = positionals;
        const client = api(ctx);
        if (sub === "add") {
          need(positionals, 2, "server ID");
          noExtra(positionals, 2);
          const res = await client.avoidMachine(
            /** @type {string} */ (arg),
            values.reason === undefined ? {} : { reason: values.reason }
          );
          return emit(ctx, res, () =>
            res.created
              ? `Avoided: no later launch of your organization is placed on the hardware of ${arg} (entry ${res.avoided.id}). The server itself keeps running.`
              : `The hardware of ${arg} is already avoided (entry ${res.avoided.id}).`
          );
        }
        if (sub === "rm") {
          need(positionals, 2, "entry ID (see `apidly avoided-machines`)");
          noExtra(positionals, 2);
          await confirm(
            ctx,
            values,
            `Stop avoiding the hardware of entry ${arg}? Later launches may use it again.`
          );
          const res = await client.unavoidMachine(/** @type {string} */ (arg));
          return emit(ctx, res, () => `${arg}: removed.`);
        }
        if (sub !== undefined) {
          throw new UsageError(
            `Unknown avoided-machines command "${sub}". Run \`apidly avoided-machines --help\`.`
          );
        }
        const res = await client.avoidedMachines();
        return emit(ctx, res, () =>
          res.avoided.length === 0
            ? "No avoided hardware. Mark one with `apidly avoided-machines add SERVER`."
            : renderTable(
                ["ID", "FROM SERVER", "LABEL", "REASON", "SINCE"],
                res.avoided.map((/** @type {any} */ e) => [
                  e.id,
                  e.serverId ?? "-",
                  e.serverLabel ?? "",
                  e.reason ?? "",
                  e.createdAt?.slice(0, 10),
                ])
              )
        );
      },
    },
    {
      name: "deployments",
      summary:
        "List server requests, show one, cancel one, or launch one again",
      usage: [
        "apidly deployments [--status STATUS] [--limit N | --all]",
        "apidly deployments show ID",
        "apidly deployments cancel ID",
        "apidly deployments again ID [--label LABEL] [--env K=V ...] [--env-file FILE] [--expected-price USD]   (a new request with the same settings; asks first when today's price is higher)",
      ],
      subcommands: ["show", "cancel", "again"],
      options: {
        ...LIST_OPTIONS,
        label: {
          type: "string",
          description: "again: a label for the new server (default: the same)",
        },
        "expected-price": EXPECTED_PRICE,
        ...SECRET_ENV_OPTIONS,
        "idempotency-key": {
          type: "string",
          description:
            "again: your own Idempotency-Key (a retry with it never repeats)",
        },
        status: {
          type: "string",
          description:
            "pending_approval, approved, provisioning, active, rejected, failed or cancelled",
        },
      },
      async run(ctx, { values, positionals }) {
        const [sub, id] = positionals;
        const client = api(ctx);
        if (sub === "again") {
          need(positionals, 2, "request ID");
          noExtra(positionals, 2);
          const secretEnv = await readSecretEnv(ctx, values);
          const key = idempotencyKey(values["idempotency-key"]);
          // At most the price of the request it repeats: a higher one today is asked about first.
          const { deployment: old } = await client.deployment(
            /** @type {string} */ (id)
          );
          const res = await atShownPrice(ctx, values, priceOf(old), (price) =>
            client.launchAgain(
              /** @type {string} */ (id),
              {
                ...(values.label ? { label: values.label } : {}),
                ...(secretEnv ? { secretEnv } : {}),
                ...price,
              },
              key
            )
          );
          return emit(ctx, res, () =>
            [
              `Requested ${res.deployment.id} (${res.deployment.status}) with the settings of ${id}.${res.server ? ` Server ${res.server.id}.` : ""}`,
              ...(res.deployment.status === "pending_approval"
                ? reviewLines(res.deployment.id, res.review)
                : []),
            ].join("\n")
          );
        }
        if (sub === "show" || sub === "cancel") {
          need(positionals, 2, "request ID");
          noExtra(positionals, 2);
          const { deployment } =
            sub === "show"
              ? await client.deployment(/** @type {string} */ (id))
              : await client.cancelDeployment(/** @type {string} */ (id));
          return emit(
            ctx,
            { deployment },
            () =>
              renderKv([
                ["ID", deployment.id],
                [
                  "Status",
                  deployment.reason
                    ? `${deployment.status} (${deployment.reason})`
                    : deployment.status,
                ],
                ["Label", deployment.label],
                ["Plan", deployment.planId],
                ["Template", deployment.templateId],
                ["Disk", `${deployment.diskGb} GB`],
                ["Price", `${rate(deployment.hourlyPriceUsd)}/h`],
                ["Server", deployment.instanceId],
                ["Created", deployment.createdAt],
              ]) +
              (deployment.alternatives?.length
                ? `\n${tryInsteadLines(
                    deployment.alternatives,
                    [],
                    [
                      "--template",
                      deployment.templateId,
                      "--disk",
                      String(deployment.diskGb),
                      ...(deployment.sshKeyIds ?? []).flatMap(
                        (/** @type {string} */ k) => ["--ssh-key", k]
                      ),
                    ]
                  ).join("\n")}`
                : "")
          );
        }
        if (sub !== undefined) {
          throw new UsageError(
            `Unknown deployments command "${sub}". Run \`apidly deployments --help\`.`
          );
        }
        const { items, nextCursor } = await client.deployments(
          { status: values.status },
          pageArgs(values)
        );
        listOut(
          ctx,
          "deployments",
          items,
          nextCursor,
          "No requests.",
          ["ID", "STATUS", "LABEL", "PRICE/H", "SERVER", "CREATED (UTC)"],
          (d) => [
            d.id,
            d.status,
            d.label,
            rate(d.hourlyPriceUsd),
            d.instanceId,
            day(d.createdAt),
          ]
        );
      },
    },
    {
      name: "balance",
      summary: "Show the prepaid balance, burn rate and runway",
      usage: [
        "apidly balance [--below USD]",
        "apidly balance --watch [--interval SECONDS] [--below USD]",
      ],
      options: {
        below: {
          type: "string",
          description:
            "Exit with code 3 when the balance is below this many US dollars (scripts, cron); with --watch, stop at the first reading below it",
        },
        watch: {
          type: "boolean",
          description:
            "Read the balance again every 60 seconds (or --interval) until Ctrl-C",
        },
        interval: {
          type: "string",
          description: "--watch: seconds between readings, 10 to 3600",
        },
      },
      async run(ctx, { values }) {
        const below =
          values.below === undefined
            ? undefined
            : toNumber(values.below, "--below");
        if (below !== undefined && below < 0) {
          throw new UsageError("--below must be 0 or more US dollars.");
        }
        if (values.interval !== undefined && !values.watch) {
          throw new UsageError("--interval needs --watch.");
        }
        const every =
          values.interval === undefined
            ? 60
            : toNumber(values.interval, "--interval");
        if (every < 10 || every > 3600) {
          throw new UsageError("--interval must be between 10 and 3600.");
        }
        const client = api(ctx);
        /** One reading; true when it is below `--below`. */
        const readOnce = async () => {
          const { balance: b } = await client.balance();
          const low = below !== undefined && Number(b.balanceUsd) < below;
          emit(
            ctx,
            { balance: b, ...(below === undefined ? {} : { below: low }) },
            () =>
              renderKv([
                ["Balance", balanceMoney(b.balanceUsd)],
                ["Burn rate", `${rate(b.burnPerHourUsd)}/hour`],
                ["Runway", runway(b.runwayHours)],
                ["Month to date", money(b.monthToDateUsd)],
                ["State", b.state],
                ["Grace until", b.graceUntil],
                .../** @type {[string, unknown][]} */ (
                  below === undefined
                    ? []
                    : [[`Below ${money(String(below))}`, low ? "yes" : "no"]]
                ),
              ])
          );
          return low;
        };
        if (!values.watch) {
          if (await readOnce()) {
            throw new ExitStatus(3);
          }
          return;
        }
        // One read call per reading (the read limit is 120 a minute per key); nothing is changed.
        while (true) {
          if (ctx.output === "table") {
            ctx.out(
              `${new Date().toISOString().slice(11, 19)} UTC, read every ${every} seconds (Ctrl-C stops)`
            );
          }
          if (await readOnce()) {
            throw new ExitStatus(3);
          }
          await ctx.sleep(every * 1000);
        }
      },
    },
    {
      name: "ledger",
      summary: "List credits and charges, newest first",
      usage: [
        "apidly ledger [--type TYPE] [--server ID] [--from DATE] [--to DATE] [--limit N | --all]",
        "apidly ledger receipt ENTRY_ID [--out FILE] [--lang CODE]",
      ],
      subcommands: ["receipt"],
      options: {
        ...LIST_OPTIONS,
        type: {
          type: "string",
          description:
            "topup, usage, refund, adjustment, subscription_credit, promo or reservation",
          whileOff: {
            feature: "reserved",
            description:
              "topup, usage, refund, adjustment, subscription_credit or promo",
          },
        },
        server: {
          type: "string",
          description: "Only the charges and credits of this server",
        },
        from: {
          type: "string",
          description:
            "From this date or date-time (inclusive), e.g. 2026-11-01",
        },
        to: {
          type: "string",
          description: "Before this date or date-time (exclusive)",
        },
        ...PDF_OPTIONS,
      },
      async run(ctx, { values, positionals }) {
        const [sub, entryId] = positionals;
        if (sub === "receipt") {
          need(positionals, 2, "ledger entry id (a top-up)");
          noExtra(positionals, 2);
          const file = String(
            values.out ??
              `apidly-receipt-${String(entryId).replace(/[^\w-]/g, "_")}.pdf`
          );
          await writeFile(
            file,
            await api(ctx).receiptPdf(
              /** @type {string} */ (entryId),
              /** @type {string | undefined} */ (values.lang)
            )
          );
          return emit(ctx, { file }, () => `Wrote ${file}`);
        }
        if (sub !== undefined) {
          throw new UsageError(
            `Unknown ledger command "${sub}". Run \`apidly ledger --help\`.`
          );
        }
        const { items, nextCursor } = await api(ctx).ledger(
          {
            type: values.type,
            serverId: values.server,
            from: values.from,
            to: values.to,
          },
          pageArgs(values)
        );
        listOut(
          ctx,
          "entries",
          items,
          nextCursor,
          "No entries.",
          ["TIME (UTC)", "TYPE", "AMOUNT", "BALANCE", "DESCRIPTION"],
          (e) => [
            day(e.createdAt),
            e.type,
            money(e.amountUsd),
            balanceMoney(e.balanceAfterUsd),
            e.description,
          ]
        );
      },
    },
    {
      name: "invoices",
      summary: "List invoices, receipts and statements",
      usage: [
        "apidly invoices [--kind topup|subscription|statement] [--from DATE] [--to DATE] [--limit N | --all]",
      ],
      options: {
        ...LIST_OPTIONS,
        kind: {
          type: "string",
          description: "topup, subscription or statement",
        },
        from: {
          type: "string",
          description:
            "From this date or date-time (inclusive), e.g. 2026-11-01",
        },
        to: {
          type: "string",
          description: "Before this date or date-time (exclusive)",
        },
      },
      async run(ctx, { values, positionals }) {
        noExtra(positionals, 0);
        const { items, nextCursor } = await api(ctx).invoices(
          pageArgs(values),
          { kind: values.kind, from: values.from, to: values.to }
        );
        listOut(
          ctx,
          "invoices",
          items,
          nextCursor,
          "No invoices.",
          ["DATE", "NUMBER", "KIND", "AMOUNT", "STATUS", "LINK"],
          (i) => [
            i.createdAt?.slice(0, 10),
            i.number ?? i.id,
            i.kind,
            `${(i.amountCents / 100).toFixed(2)} ${String(i.currency).toUpperCase()}`,
            i.status,
            i.hostedUrl,
          ]
        );
      },
    },
    {
      name: "statements",
      summary:
        "List monthly statements, or show one month (totals, servers, volumes)",
      usage: [
        "apidly statements [--limit N | --all]",
        "apidly statements show YYYY-MM [--csv | --pdf [--out FILE] [--lang CODE]]",
      ],
      subcommands: ["show"],
      options: {
        ...LIST_OPTIONS,
        csv: { type: "boolean", description: "show: print the CSV download" },
        pdf: {
          type: "boolean",
          description: "show: save the statement as a PDF file",
        },
        ...PDF_OPTIONS,
      },
      async run(ctx, { values, positionals }) {
        const [sub, month] = positionals;
        if (sub === "show") {
          need(positionals, 2, "month (YYYY-MM)");
          noExtra(positionals, 2);
          if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(/** @type {string} */ (month))) {
            throw new UsageError(
              `Month must look like 2026-10, got "${month}".`
            );
          }
          const client = api(ctx);
          if (values.pdf) {
            const file = String(values.out ?? `apidly-statement-${month}.pdf`);
            await writeFile(
              file,
              await client.statementPdf(
                /** @type {string} */ (month),
                /** @type {string | undefined} */ (values.lang)
              )
            );
            return emit(ctx, { file }, () => `Wrote ${file}`);
          }
          if (values.csv) {
            return ctx.out(
              String(
                await client.statementCsv(/** @type {string} */ (month))
              ).replace(/\n$/, "")
            );
          }
          const { statement: s } = await client.statement(
            /** @type {string} */ (month)
          );
          return emit(ctx, { statement: s }, () =>
            [
              renderKv([
                ["Month", `${s.month}${s.current ? " (in progress)" : ""}`],
                ["Compute", money(s.computeUsd)],
                ["Storage", money(s.storageUsd)],
                ["Data transfer", money(s.transferUsd)],
                ["Volumes", money(s.volumeUsd)],
                ["Total", money(s.totalUsd)],
                [
                  "Balance",
                  `${balanceMoney(s.openingBalanceUsd)} to ${balanceMoney(s.closingBalanceUsd)}`,
                ],
              ]),
              "",
              s.servers.length === 0
                ? "No server charges."
                : renderTable(
                    ["SERVER", "COMPUTE", "STORAGE", "TRANSFER", "TOTAL"],
                    s.servers.map((/** @type {any} */ r) => [
                      r.label ?? r.key,
                      money(r.computeUsd),
                      money(r.storageUsd),
                      money(r.transferUsd),
                      money(r.totalUsd),
                    ])
                  ),
              ...(s.volumes.length > 0
                ? [
                    "",
                    renderTable(
                      ["VOLUME", "SIZE", "HOURS", "CHARGE"],
                      s.volumes.map((/** @type {any} */ v) => [
                        v.name,
                        v.sizeGb === null ? "" : `${v.sizeGb} GB`,
                        Math.round(v.hours),
                        money(v.amountUsd),
                      ])
                    ),
                  ]
                : []),
            ].join("\n")
          );
        }
        if (sub !== undefined) {
          throw new UsageError(
            `Unknown statements command "${sub}". Run \`apidly statements --help\`.`
          );
        }
        const { items, nextCursor } = await api(ctx).statements(
          pageArgs(values)
        );
        listOut(
          ctx,
          "statements",
          items,
          nextCursor,
          "No statements.",
          ["MONTH", "STATE"],
          (m) => [m.month, m.current ? "in progress" : "closed"]
        );
      },
    },
    {
      name: "topup",
      summary: "Start a checkout to add credit (prints the payment link)",
      usage: ["apidly topup AMOUNT --accept-terms [--idempotency-key KEY]"],
      options: {
        "accept-terms": {
          type: "boolean",
          description:
            "Confirm the express request and acknowledgement the console asks for",
        },
        "idempotency-key": {
          type: "string",
          description: "Reuse to make a retry safe (default: random)",
        },
      },
      async run(ctx, { values, positionals }) {
        need(positionals, 1, "AMOUNT in US dollars");
        noExtra(positionals, 1);
        const cents = usdToCents(/** @type {string} */ (positionals[0]));
        if (cents < 1 || cents > 500_000) {
          throw new UsageError("AMOUNT must be between $0.01 and $5000.");
        }
        if (!values["accept-terms"]) {
          throw new UsageError(
            "Adding credit needs your express request and acknowledgement of the terms. Read them in the console, then pass --accept-terms."
          );
        }
        const { topup } = await api(ctx).topup(
          cents,
          idempotencyKey(values["idempotency-key"])
        );
        emit(
          ctx,
          { topup },
          () =>
            `Open this link in a browser to pay $${(topup.amountCents / 100).toFixed(2)}:\n${topup.checkoutUrl}\nNothing is charged until you finish there.`
        );
      },
    },
    {
      name: "team",
      summary: "List the members and roles of your organization",
      usage: [
        "apidly team [members] [--limit N | --all]",
        "apidly team roles",
        "apidly team invitations [--limit N | --all]",
        "apidly team invite EMAIL [--role admin|member|ROLE_ID] [--idempotency-key KEY]",
        "apidly team revoke INVITATION_ID [--yes]",
        "apidly team resend INVITATION_ID",
        "apidly team role-create NAME --permissions a,b,c [--description TEXT]",
        "apidly team role-update ROLE_ID NAME --permissions a,b,c [--description TEXT]",
        "apidly team role-rm ROLE_ID [--yes]",
        "apidly team role USER_ID ROLE",
        "apidly team remove USER_ID [--yes]",
        "apidly team limit USER_ID USD | --clear   (monthly spending limit of the servers the member launches; only where spending limits are available)",
      ],
      subcommands: [
        "members",
        "roles",
        "invitations",
        "invite",
        "revoke",
        "resend",
        "role-create",
        "role-update",
        "role-rm",
        "role",
        "remove",
        "limit",
      ],
      options: {
        ...LIST_OPTIONS,
        clear: {
          type: "boolean",
          description: "limit: remove the member's spending limit",
        },
        permissions: {
          type: "string",
          description:
            "role-create, role-update: comma-separated permission names (see `team roles`)",
        },
        description: {
          type: "string",
          description:
            "role-create, role-update: short note, up to 200 characters",
        },
        role: {
          type: "string",
          description: "invite: admin, member (default) or a custom role id",
        },
        "idempotency-key": {
          type: "string",
          description: "invite: reuse a key to make a retry safe",
        },
        yes: { type: "boolean", short: "y", description: "Do not ask" },
      },
      async run(ctx, { values, positionals }) {
        const [sub = "members", arg, arg2] = positionals;
        if (sub === "invitations") {
          noExtra(positionals, 1);
          const { items, nextCursor } = await api(ctx).invitations(
            pageArgs(values)
          );
          return listOut(
            ctx,
            "invitations",
            items,
            nextCursor,
            "No pending invitations.",
            ["ID", "EMAIL", "ROLE", "EXPIRES (UTC)", "STATE"],
            (i) => [
              i.id,
              i.email,
              i.roleName ?? i.roleKey,
              i.expiresAt?.slice(0, 10),
              i.expired ? "expired" : "pending",
            ]
          );
        }
        if (sub === "invite") {
          need(positionals, 2, "email address");
          noExtra(positionals, 2);
          const { invitation } = await api(ctx).invite(
            { email: arg, ...(values.role ? { role: values.role } : {}) },
            idempotencyKey(values["idempotency-key"])
          );
          return emit(
            ctx,
            { invitation },
            () =>
              `Invited ${invitation.email} as ${invitation.roleName} (${invitation.id})${invitation.mailSent ? "" : "; the mail could not be sent"}.`
          );
        }
        if (sub === "resend") {
          need(positionals, 2, "invitation ID");
          noExtra(positionals, 2);
          await api(ctx).resendInvitation(/** @type {string} */ (arg));
          return emit(
            ctx,
            { ok: true },
            () => `${arg}: invitation sent again.`
          );
        }
        if (sub === "role-create" || sub === "role-update") {
          const update = sub === "role-update";
          need(
            positionals,
            update ? 3 : 2,
            update ? "role ID and a name" : "role name"
          );
          noExtra(positionals, update ? 3 : 2);
          if (!values.permissions) {
            throw new UsageError(
              "--permissions a,b,c is required (names are listed by `apidly team roles`)."
            );
          }
          const body = {
            name: update ? arg2 : arg,
            permissions: String(values.permissions)
              .split(",")
              .map((p) => p.trim())
              .filter(Boolean),
            ...(values.description === undefined
              ? {}
              : { description: values.description }),
          };
          const { role } = update
            ? await api(ctx).updateRole(/** @type {string} */ (arg), body)
            : await api(ctx).createRole(body);
          return emit(
            ctx,
            { role },
            () =>
              `${update ? "Updated" : "Created"} role ${role.name} (${role.id}).`
          );
        }
        if (sub === "role-rm") {
          need(positionals, 2, "role ID");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Delete role ${arg}?`);
          const res = await api(ctx).deleteRole(/** @type {string} */ (arg));
          return emit(ctx, res, () => `${arg}: deleted.`);
        }
        if (sub === "revoke") {
          need(positionals, 2, "invitation ID");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Revoke invitation ${arg}?`);
          const res = await api(ctx).revokeInvitation(
            /** @type {string} */ (arg)
          );
          return emit(ctx, res, () => `${arg}: revoked.`);
        }
        if (sub === "role") {
          need(positionals, 3, "user ID and role");
          noExtra(positionals, 3);
          const res = await api(ctx).setMemberRole(
            /** @type {string} */ (arg),
            /** @type {string} */ (arg2)
          );
          return emit(ctx, res, () => `${res.userId}: now ${res.roleName}.`);
        }
        if (sub === "limit") {
          need(positionals, 2, "user ID");
          noExtra(positionals, 3);
          if (values.clear ? arg2 !== undefined : arg2 === undefined) {
            throw new UsageError(
              "Give the monthly limit in US dollars (e.g. 200), or pass --clear."
            );
          }
          const cents = arg2 === undefined ? null : dollarsToCents(arg2, "USD");
          const res = await api(ctx).setMemberLimit(
            /** @type {string} */ (arg),
            { monthlyLimitCents: cents }
          );
          const lim = res.spendingLimit;
          return emit(ctx, res, () =>
            lim.monthlyLimitUsd === null
              ? `${res.userId}: no spending limit.`
              : `${res.userId}: limit $${lim.monthlyLimitUsd} a month, $${lim.monthToDateUsd} used this month.`
          );
        }
        if (sub === "remove") {
          need(positionals, 2, "user ID");
          noExtra(positionals, 2);
          await confirm(
            ctx,
            values,
            `Remove member ${arg} from the organization?`
          );
          const res = await api(ctx).removeMember(/** @type {string} */ (arg));
          return emit(ctx, res, () => `${arg}: removed.`);
        }
        noExtra(positionals, 1);
        if (sub === "roles") {
          const { roles } = await api(ctx).teamRoles();
          return emit(ctx, { roles }, () =>
            roles.length === 0
              ? "No roles."
              : renderTable(
                  ["ID", "NAME", "KIND", "MEMBERS", "PERMISSIONS"],
                  roles.map((/** @type {any} */ r) => [
                    r.id,
                    r.name,
                    r.builtin ? "built-in" : "custom",
                    r.memberCount,
                    (r.permissions ?? []).length,
                  ])
                )
          );
        }
        if (sub !== "members") {
          throw new UsageError(
            `Unknown team command "${sub}". Run \`apidly team --help\`.`
          );
        }
        const { items, nextCursor } = await api(ctx).team(pageArgs(values));
        listOut(
          ctx,
          "members",
          items,
          nextCursor,
          "No members.",
          // While spending limits are on, the answer carries each member's limit: shown as one more column.
          items.some((/** @type {any} */ m) => m.spendingLimit)
            ? ["NAME", "EMAIL", "ROLE", "JOINED", "LIMIT / USED (USD)"]
            : ["NAME", "EMAIL", "ROLE", "JOINED"],
          // email is null when the owner hides addresses from this key (no team.manage).
          (m) => [
            m.name,
            m.email ?? "(hidden)",
            m.roleName ?? m.role,
            m.joinedAt?.slice(0, 10),
            ...(m.spendingLimit
              ? [
                  `${m.spendingLimit.monthlyLimitUsd ?? "none"} / ${m.spendingLimit.monthToDateUsd}`,
                ]
              : []),
          ]
        );
      },
    },
    {
      name: "benchmarks",
      summary: "Measured performance per GPU class (our own benchmark runs)",
      usage: ["apidly benchmarks [--gpu MODEL] [--limit N | --all]"],
      options: {
        ...LIST_OPTIONS,
        gpu: {
          type: "string",
          description: "Only this GPU model (exact name)",
        },
      },
      async run(ctx, { values }) {
        const q = values.gpu ? { gpu: String(values.gpu) } : {};
        const { items, nextCursor } = await api(ctx).benchmarks(
          pageArgs(values),
          q
        );
        const fig = (/** @type {any} */ g, /** @type {string} */ id) => {
          const m = (g.metrics ?? []).find(
            (/** @type {any} */ x) => x.id === id
          );
          return m ? String(Math.round(m.median * 100) / 100) : "-";
        };
        listOut(
          ctx,
          "benchmarks",
          items,
          nextCursor,
          "No measured benchmarks yet.",
          [
            "GPU",
            "RUNS",
            "FP16 TFLOPS",
            "RESNET-50 IMG/S",
            "TRANSFORMER TOK/S",
            "VRAM GB/S",
          ],
          (g) => [
            g.gpuModel,
            g.runs,
            fig(g, "fp16"),
            fig(g, "resnet"),
            fig(g, "transformer"),
            fig(g, "vram"),
          ]
        );
      },
    },
    {
      name: "gpus",
      summary: "List GPU models with the lowest price and availability",
      usage: ["apidly gpus [--limit N | --all]"],
      options: { ...LIST_OPTIONS },
      async run(ctx, { values, positionals }) {
        noExtra(positionals, 0);
        const { items, nextCursor } = await api(ctx).gpus(pageArgs(values));
        listOut(
          ctx,
          "gpus",
          items,
          nextCursor,
          "No GPUs.",
          ["GPU", "VRAM", "FROM/H", "STATUS", "GPU COUNTS", "PLANS"],
          (g) => [
            g.gpuModel,
            `${g.vramGb} GB`,
            rate(g.fromHourlyPriceUsd),
            g.availability,
            (g.gpuCounts ?? []).join(","),
            g.plans,
          ]
        );
      },
    },
    {
      name: "regions",
      summary: "List the regions your servers run in",
      usage: ["apidly regions [--limit N | --all]"],
      options: { ...LIST_OPTIONS },
      async run(ctx, { values, positionals }) {
        noExtra(positionals, 0);
        const { items, nextCursor } = await api(ctx).regions(pageArgs(values));
        listOut(
          ctx,
          "regions",
          items,
          nextCursor,
          "No regions yet.",
          ["REGION", "CODE", "SERVERS"],
          (r) => [r.region, r.regionCode ?? "-", r.servers]
        );
      },
    },
    {
      name: "model",
      summary:
        "Call the per-token Model API: list models, chat, complete text, embed",
      usage: [
        "apidly model list",
        "apidly model chat MODEL PROMPT [--system TEXT] [--max-tokens N] [--max-completion-tokens N] [--n N] [--tools FILE.json] [--stream] [--include-usage]",
        "apidly model complete MODEL PROMPT [--max-tokens N] [--n N] [--stream] [--include-usage]",
        "apidly model embed MODEL TEXT [--dimensions N] [--encoding-format float|base64]",
      ],
      subcommands: ["list", "chat", "complete", "embed"],
      options: {
        system: {
          type: "string",
          description: "chat: a system message placed before the prompt",
        },
        "max-tokens": {
          type: "string",
          description: "chat, complete: the most tokens to generate",
        },
        "max-completion-tokens": {
          type: "string",
          description:
            "chat: the most tokens to generate, counting reasoning tokens (the newer name of --max-tokens)",
        },
        n: {
          type: "string",
          description: "chat, complete: how many answers to generate (1 to 8)",
        },
        tools: {
          type: "string",
          description:
            "chat: a JSON file holding a list of tool (function) definitions, sent unchanged (- reads stdin)",
        },
        stream: {
          type: "boolean",
          description:
            "chat, complete: print the answer as it is generated (with --json, one chunk per line)",
        },
        "include-usage": {
          type: "boolean",
          description:
            "chat, complete: with --stream, ask for a last chunk with the token usage",
        },
        dimensions: {
          type: "string",
          description:
            "embed: the length of each vector, for models that can shorten it",
        },
        "encoding-format": {
          type: "string",
          description: "embed: float (default) or base64",
        },
      },
      async run(ctx, { values, positionals }) {
        const [sub = "list", model, input] = positionals;
        const client = api(ctx);
        if (sub === "list") {
          noExtra(positionals, 1);
          const res = await client.modelApiModels();
          return emit(ctx, res, () =>
            (res.data ?? []).length === 0
              ? "No models are available yet."
              : renderTable(
                  ["MODEL", "TYPE", "CONTEXT", "USD/M IN", "USD/M OUT"],
                  res.data.map((/** @type {any} */ m) => [
                    m.id,
                    m.type ?? "-",
                    m.context_length ?? "-",
                    perMillion(m.pricing?.prompt),
                    perMillion(m.pricing?.completion),
                  ])
                )
          );
        }
        if (!["chat", "complete", "embed"].includes(sub)) {
          throw new UsageError(
            `Unknown model command "${sub}". Use list, chat, complete or embed.`
          );
        }
        need(
          positionals,
          3,
          sub === "embed" ? "model and text" : "model and prompt"
        );
        noExtra(positionals, 3);
        /** @param {string} k */
        const num = (k) =>
          values[k] === undefined ? undefined : toNumber(values[k], `--${k}`);
        /** @param {string[]} flags @param {...string} subs */
        const only = (flags, ...subs) => {
          for (const f of flags) {
            if (values[f] !== undefined && !subs.includes(sub)) {
              throw new UsageError(
                `--${f} is for \`model ${subs.join("` and `model ")}\`.`
              );
            }
          }
        };
        only(
          ["max-tokens", "n", "stream", "include-usage"],
          "chat",
          "complete"
        );
        only(["max-completion-tokens", "tools", "system"], "chat");
        only(["dimensions", "encoding-format"], "embed");
        if (values["include-usage"] && !values.stream) {
          throw new UsageError("--include-usage needs --stream.");
        }
        if (
          values["encoding-format"] !== undefined &&
          !["float", "base64"].includes(String(values["encoding-format"]))
        ) {
          throw new UsageError("--encoding-format must be float or base64.");
        }
        const maxTokens = num("max-tokens");
        const common = {
          ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
          ...(num("n") === undefined ? {} : { n: num("n") }),
          ...(values.stream && values["include-usage"]
            ? { stream_options: { include_usage: true } }
            : {}),
        };
        if (sub === "embed") {
          const res = await client.modelApiEmbed({
            model,
            input,
            ...(num("dimensions") === undefined
              ? {}
              : { dimensions: num("dimensions") }),
            ...(values["encoding-format"] === undefined
              ? {}
              : { encoding_format: values["encoding-format"] }),
          });
          return emit(ctx, res, () =>
            (res.data ?? [])
              .map((/** @type {any} */ d) =>
                typeof d.embedding === "string"
                  ? `${d.embedding.length} base64 characters (index ${d.index ?? 0})`
                  : `${d.embedding?.length ?? 0} numbers (index ${d.index ?? 0})`
              )
              .join("\n")
          );
        }
        const isChat = sub === "chat";
        const body = isChat
          ? {
              model,
              messages: [
                ...(values.system
                  ? [{ role: "system", content: String(values.system) }]
                  : []),
                { role: "user", content: input },
              ],
              ...common,
              ...(num("max-completion-tokens") === undefined
                ? {}
                : { max_completion_tokens: num("max-completion-tokens") }),
              ...(values.tools === undefined
                ? {}
                : { tools: await readToolsFile(ctx, values.tools) }),
            }
          : { model, prompt: input, ...common };
        if (values.stream) {
          const write = ctx.write ?? ((/** @type {string} */ s) => ctx.out(s));
          let wrote = false;
          for await (const chunk of client.modelApiStream(
            isChat ? "/chat/completions" : "/completions",
            body
          )) {
            if (ctx.output !== "table") {
              ctx.out(JSON.stringify(chunk));
              continue;
            }
            for (const c of chunk.choices ?? []) {
              const text = isChat ? c.delta?.content : c.text;
              if (typeof text === "string" && text !== "") {
                write(text);
                wrote = true;
              }
            }
          }
          if (ctx.output === "table" && wrote) {
            write("\n");
          }
          return;
        }
        const res = isChat
          ? await client.modelApiChat(body)
          : await client.modelApiComplete(body);
        return emit(ctx, res, () =>
          isChat
            ? (res.choices?.[0]?.message?.content ?? "")
            : (res.choices?.[0]?.text ?? "")
        );
      },
    },
    {
      name: "webhooks",
      summary:
        "List, add or remove webhook endpoints and read their deliveries",
      usage: [
        "apidly webhooks list",
        "apidly webhooks add URL --events a,b [--format json|slack|discord|teams|gchat] [--description TEXT]",
        "apidly webhooks update ID [--url URL] [--format json|slack|discord|teams|gchat] [--events a,b] [--description TEXT] [--active on|off]",
        "apidly webhooks rotate-secret ID",
        "apidly webhooks test ID",
        "apidly webhooks redeliver DELIVERY_ID",
        "apidly webhooks rm ID [--yes]",
        "apidly webhooks deliveries ID [--limit N]",
      ],
      subcommands: [
        "list",
        "add",
        "update",
        "rotate-secret",
        "test",
        "redeliver",
        "rm",
        "deliveries",
      ],
      options: {
        url: { type: "string", description: "update: the new HTTPS address" },
        format: {
          type: "string",
          description:
            "json (signed envelope, default), slack, discord, teams or gchat (Google Chat; a short message posted to that app's incoming-webhook URL, no signature)",
        },
        active: {
          type: "string",
          description: "update: on or off (off pauses deliveries)",
        },
        events: {
          type: "string",
          description: "Comma-separated event types (see `webhooks list`)",
        },
        description: {
          type: "string",
          description: "Short note, up to 120 characters",
        },
        limit: { type: "string", description: "Deliveries to show, 1 to 100" },
        yes: { type: "boolean", short: "y", description: "Do not ask" },
      },
      async run(ctx, { values, positionals }) {
        const [sub = "list", arg] = positionals;
        const client = api(ctx);
        if (sub === "list") {
          noExtra(positionals, 1);
          const data = await client.webhooks();
          return emit(
            ctx,
            data,
            () =>
              `${
                data.webhooks.length === 0
                  ? "No webhooks."
                  : renderTable(
                      ["ID", "FORMAT", "URL", "EVENTS", "ACTIVE"],
                      data.webhooks.map((/** @type {any} */ w) => [
                        w.id,
                        w.format ?? "json",
                        w.url,
                        (w.events ?? []).join(","),
                        w.active === false ? "no" : "yes",
                      ])
                    )
              }\n\nEvent types: ${(data.events ?? []).join(", ")}`
          );
        }
        if (sub === "add") {
          need(positionals, 2, "webhook URL");
          noExtra(positionals, 2);
          if (!values.events) {
            throw new UsageError(
              "--events a,b is required (see `apidly webhooks list` for the types)."
            );
          }
          const events = String(values.events)
            .split(",")
            .map((e) => e.trim())
            .filter(Boolean);
          const format = webhookFormat(values.format);
          const res = await client.createWebhook({
            url: arg,
            events,
            ...(format ? { format } : {}),
            ...(values.description ? { description: values.description } : {}),
          });
          const created = res.webhook ?? res.endpoint;
          return emit(ctx, res, () =>
            created.format && created.format !== "json"
              ? `Created ${created.id} (${created.format}). Chat apps get no signature; keep the webhook URL private.`
              : `Created ${created.id}.\nSigning secret (shown once, store it now): ${res.secret}`
          );
        }
        if (sub === "update") {
          need(positionals, 2, "webhook ID");
          noExtra(positionals, 2);
          /** @type {Record<string, unknown>} */
          const body = {};
          if (values.url !== undefined) {
            body.url = values.url;
          }
          if (values.format !== undefined) {
            body.format = webhookFormat(values.format);
          }
          if (values.description !== undefined) {
            body.description = values.description;
          }
          if (values.events !== undefined) {
            body.events = String(values.events)
              .split(",")
              .map((e) => e.trim())
              .filter(Boolean);
          }
          if (values.active !== undefined) {
            body.active = onOff(values.active, "--active");
          }
          if (Object.keys(body).length === 0) {
            throw new UsageError(
              "Pass --url, --format, --events, --description or --active."
            );
          }
          const res = await client.updateWebhook(
            /** @type {string} */ (arg),
            body
          );
          return emit(ctx, res, () => `${arg}: updated.`);
        }
        if (sub === "rotate-secret") {
          need(positionals, 2, "webhook ID");
          noExtra(positionals, 2);
          const res = await client.rotateWebhookSecret(
            /** @type {string} */ (arg)
          );
          return emit(
            ctx,
            res,
            () =>
              `New signing secret (shown once, store it now): ${res.secret}\nThe old secret keeps signing for 24 hours.`
          );
        }
        if (sub === "test") {
          need(positionals, 2, "webhook ID");
          noExtra(positionals, 2);
          const { delivery } = await client.testWebhook(
            /** @type {string} */ (arg)
          );
          emit(
            ctx,
            { delivery },
            () =>
              `${delivery.id}: ${delivery.status}${delivery.responseCode ? ` (HTTP ${delivery.responseCode})` : ""}`
          );
          // A script that tests an endpoint must see a failed delivery as a failure (the output above says why).
          if (delivery.status !== "success") {
            throw new ExitStatus(1);
          }
          return;
        }
        if (sub === "redeliver") {
          need(positionals, 2, "delivery ID");
          noExtra(positionals, 2);
          const { delivery } = await client.redeliverWebhook(
            /** @type {string} */ (arg)
          );
          return emit(
            ctx,
            { delivery },
            () => `${delivery.id}: ${delivery.status}`
          );
        }
        if (sub === "rm") {
          need(positionals, 2, "webhook ID");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Delete webhook ${arg}?`);
          const res = await client.deleteWebhook(/** @type {string} */ (arg));
          return emit(ctx, res, () => `${arg}: deleted.`);
        }
        if (sub === "deliveries") {
          need(positionals, 2, "webhook ID");
          noExtra(positionals, 2);
          const limit =
            values.limit === undefined
              ? 50
              : Math.trunc(toNumber(values.limit, "--limit"));
          if (limit < 1 || limit > 100) {
            throw new UsageError(
              "--limit must be between 1 and 100 for deliveries."
            );
          }
          const { deliveries } = await client.webhookDeliveries(
            /** @type {string} */ (arg),
            limit
          );
          return emit(ctx, { deliveries }, () =>
            deliveries.length === 0
              ? "No deliveries."
              : renderTable(
                  ["TIME (UTC)", "EVENT", "STATUS", "HTTP", "TRIES", "MS"],
                  deliveries.map((/** @type {any} */ d) => [
                    day(d.createdAt),
                    d.type,
                    d.status,
                    d.responseCode,
                    d.attempts,
                    d.durationMs,
                  ])
                )
          );
        }
        throw new UsageError(
          `Unknown webhooks command "${sub}". Run \`apidly webhooks --help\`.`
        );
      },
    },
    {
      name: "support",
      summary: "Open, read, reply to and close support tickets",
      usage: [
        "apidly support [--status open|pending|closed] [--limit N | --all]",
        "apidly support show ID",
        "apidly support open SUBJECT --message TEXT|- [--category C] [--priority low|normal|high] [--server ID]",
        "apidly support reply ID MESSAGE|-",
        "apidly support close ID [--yes]",
      ],
      subcommands: ["show", "open", "reply", "close"],
      options: {
        ...LIST_OPTIONS,
        status: {
          type: "string",
          description: "Only open, pending or closed tickets",
        },
        message: {
          type: "string",
          description: "open: the text of the ticket (- reads stdin)",
        },
        category: { type: "string", description: "open: ticket category" },
        priority: { type: "string", description: "open: low, normal or high" },
        server: { type: "string", description: "open: a related server ID" },
        yes: { type: "boolean", short: "y", description: "Do not ask" },
      },
      async run(ctx, { values, positionals }) {
        const [sub, arg, arg2] = positionals;
        const client = api(ctx);
        const text = async (/** @type {string | undefined} */ v) =>
          v === "-" ? (await ctx.readStdin()).trim() : v;
        if (sub === "show") {
          need(positionals, 2, "ticket ID");
          noExtra(positionals, 2);
          const { ticket } = await client.ticket(/** @type {string} */ (arg));
          return emit(ctx, { ticket }, () =>
            [
              `${ticket.id}  ${ticket.status}  ${ticket.priority}  ${ticket.subject}`,
              ...(ticket.messages ?? []).map(
                (/** @type {any} */ m) =>
                  `\n[${day(m.createdAt)}] ${m.authorRole === "staff" ? "Support" : (m.authorName ?? "You")}:\n${m.body}`
              ),
            ].join("\n")
          );
        }
        if (sub === "open") {
          need(positionals, 2, "subject");
          noExtra(positionals, 2);
          const message = await text(values.message);
          if (!message) {
            throw new UsageError(
              "--message TEXT is required (at least 10 characters; - reads stdin)."
            );
          }
          const { ticket } = await client.openTicket({
            subject: arg,
            message,
            ...(values.category ? { category: values.category } : {}),
            ...(values.priority ? { priority: values.priority } : {}),
            ...(values.server ? { serverId: values.server } : {}),
          });
          return emit(ctx, { ticket }, () => `Opened ticket ${ticket.id}.`);
        }
        if (sub === "reply") {
          need(positionals, 3, "ticket ID and the message");
          noExtra(positionals, 3);
          const { message } = await client.replyTicket(
            /** @type {string} */ (arg),
            /** @type {string} */ ((await text(arg2)) ?? "")
          );
          return emit(ctx, { message }, () => `Reply added to ${arg}.`);
        }
        if (sub === "close") {
          need(positionals, 2, "ticket ID");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Close ticket ${arg}?`);
          const res = await client.closeTicket(/** @type {string} */ (arg));
          return emit(ctx, res, () => `${arg}: closed.`);
        }
        if (sub !== undefined) {
          throw new UsageError(
            `Unknown support command "${sub}". Run \`apidly support --help\`.`
          );
        }
        const { items, nextCursor } = await client.tickets(
          { status: values.status },
          pageArgs(values)
        );
        return listOut(
          ctx,
          "tickets",
          items,
          nextCursor,
          "No tickets.",
          ["ID", "STATUS", "PRIORITY", "UPDATED (UTC)", "SUBJECT"],
          (t) => [t.id, t.status, t.priority, day(t.updatedAt), t.subject]
        );
      },
    },
    {
      name: "groups",
      summary: "Manage server groups (a desired number of identical servers)",
      usage: [
        "apidly groups [list]",
        "apidly groups create -f FILE.json [--cpu FAMILY] [--min-pcie GBPS] [--static-ip] [--expected-price USD] ...",
        "apidly groups show ID",
        "apidly groups scale ID N",
        "apidly groups update ID [-f FILE.json] [--cpu FAMILY] [--min-disk-speed MBPS] ... [--clear-constraints]",
        "apidly groups env ID [--node RANK]",
        "apidly groups pause ID",
        "apidly groups resume ID",
        "apidly groups rm ID [--yes]",
      ],
      subcommands: [
        "list",
        "create",
        "show",
        "scale",
        "update",
        "env",
        "pause",
        "resume",
        "rm",
      ],
      options: {
        file: {
          type: "string",
          short: "f",
          description: "JSON body for create/update (- for stdin)",
        },
        node: {
          type: "string",
          description: "env: print only this node rank, as export lines",
        },
        // Hardware requirements of every server the group launches; on top of "constraints" in the -f file.
        ...CONSTRAINT_OPTIONS,
        "clear-constraints": {
          type: "boolean",
          description: "update: remove the group's hardware requirements",
        },
        "expected-price": EXPECTED_PRICE,
        yes: { type: "boolean", short: "y", description: "Do not ask" },
      },
      async run(ctx, { values, positionals }) {
        const [sub = "list", id] = positionals;
        const client = api(ctx);
        const gid = /** @type {string} */ (id);
        /** The -f body with the hardware flags merged into its `constraints`. @param {boolean} fileRequired */
        const groupBody = async (fileRequired) => {
          /** @type {Record<string, any>} */
          const body =
            values.file !== undefined || fileRequired
              ? await readJsonInput(ctx, values.file)
              : {};
          const constraints = buildConstraints(values);
          if (values["clear-constraints"]) {
            if (constraints) {
              throw new UsageError(
                "--clear-constraints cannot be combined with hardware flags."
              );
            }
            body.constraints = null;
          } else if (constraints) {
            body.constraints = { ...(body.constraints ?? {}), ...constraints };
          }
          return body;
        };
        const line = (/** @type {any} */ g) =>
          `${g.id}: ${g.name}, desired ${g.desiredCount}${g.status ? `, ${g.status}` : ""}`;
        if (sub === "list") {
          noExtra(positionals, 1);
          const { items, nextCursor } = await client.groups({});
          return listOut(
            ctx,
            "groups",
            items,
            nextCursor,
            "No groups.",
            ["ID", "NAME", "DESIRED", "MIN", "MAX", "STATUS"],
            (g) => [
              g.id,
              g.name,
              g.desiredCount,
              g.minCount,
              g.maxCount,
              g.status,
            ]
          );
        }
        if (sub === "create") {
          noExtra(positionals, 1);
          if (values["clear-constraints"]) {
            throw new UsageError("--clear-constraints is for update only.");
          }
          const body = await groupBody(true);
          const [{ items: plans }, { items: templates }] = await Promise.all([
            client.plans({}),
            client.templates({}),
          ]);
          const plan = plans.find(
            (/** @type {any} */ p) => p.id === body.planId
          );
          const listed = plan
            ? listedPrice(
                plan,
                Number(body.diskGb) || Number(plan.diskGb) || 0,
                "on_demand",
                needsOf(
                  templates.find(
                    (/** @type {any} */ t) => t.id === body.templateId
                  ),
                  body.constraints
                )
              )
            : null;
          if (listed) {
            ctx.err(
              `One server costs ${rate(microsToUsd(String(listed.total)))} per running hour, disk included.`
            );
          }
          const { group } = await atShownPrice(
            ctx,
            values,
            shownOf(listed),
            ({ shownHourlyMicros }) =>
              client.createGroup({
                ...body,
                ...(shownHourlyMicros ? { shownHourlyMicros } : {}),
              })
          );
          return emit(ctx, { group }, () => `Created ${line(group)}`);
        }
        if (sub === "show") {
          need(positionals, 2, "group ID");
          noExtra(positionals, 2);
          const data = await client.group(gid);
          return emit(
            ctx,
            data,
            () =>
              `${renderKv([
                ["ID", data.group.id],
                ["Name", data.group.name],
                [
                  "Status",
                  data.group.pausedReason
                    ? `${data.group.status} (${data.group.pausedReason})`
                    : data.group.status,
                ],
                [
                  "Desired",
                  `${data.group.desiredCount} (now ${data.effectiveDesired})`,
                ],
                [
                  "Min / max",
                  `${data.group.minCount ?? "-"} / ${data.group.maxCount ?? "-"}`,
                ],
                ["Disk", `${data.group.diskGb} GB`],
                [
                  "Hardware",
                  Object.entries(data.group.constraints ?? {})
                    .map(([k, v]) => (v === true ? k : `${k}=${v}`))
                    .join(", ") || "-",
                ],
              ])}\n\n${
                (data.members ?? []).length === 0
                  ? "No servers yet."
                  : renderTable(
                      ["SERVER", "LABEL", "STATUS", "PRICE/H"],
                      data.members.map((/** @type {any} */ m) => [
                        m.id,
                        m.label,
                        m.status,
                        rate(m.hourlyPriceUsd),
                      ])
                    )
              }`
          );
        }
        if (sub === "scale") {
          need(positionals, 3, "group ID and the number of servers");
          noExtra(positionals, 3);
          const n = Math.trunc(
            toNumber(/** @type {string} */ (positionals[2]), "N")
          );
          if (n < 0) {
            throw new UsageError("N must be 0 or more.");
          }
          const { group } = await client.updateGroup(gid, { desiredCount: n });
          return emit(ctx, { group }, () => line(group));
        }
        if (sub === "update") {
          need(positionals, 2, "group ID");
          noExtra(positionals, 2);
          const body = await groupBody(false);
          if (Object.keys(body).length === 0) {
            throw new UsageError(
              "Nothing to change. Pass -f FILE.json, hardware flags or --clear-constraints."
            );
          }
          const { group } = await client.updateGroup(gid, body);
          return emit(ctx, { group }, () => line(group));
        }
        if (sub === "env") {
          need(positionals, 2, "group ID");
          noExtra(positionals, 2);
          const { distributed: d } = await client.group(gid);
          /** @param {any} n */
          const exports = (n) =>
            Object.entries(n.env)
              .map(([k, v]) => `export ${k}=${v}`)
              .join("\n");
          const only =
            values.node === undefined
              ? undefined
              : Math.trunc(toNumber(String(values.node), "--node"));
          const nodes =
            only === undefined
              ? d.nodes
              : d.nodes.filter((/** @type {any} */ n) => n.rank === only);
          if (only !== undefined && nodes.length === 0) {
            throw new UsageError(`The group has no node with rank ${only}.`);
          }
          return emit(ctx, { distributed: { ...d, nodes } }, () =>
            [
              ...(d.note ? [`Note: ${d.note}`] : []),
              ...nodes.map(
                (/** @type {any} */ n) =>
                  `# rank ${n.rank}: ${n.label} (${n.id}) ${n.host ?? "no address yet"}\n${exports(n)}`
              ),
            ].join("\n\n")
          );
        }
        if (sub === "pause" || sub === "resume") {
          need(positionals, 2, "group ID");
          noExtra(positionals, 2);
          const { group } = await client.groupAction(gid, sub);
          return emit(ctx, { group }, () => line(group));
        }
        if (sub === "rm") {
          need(positionals, 2, "group ID");
          noExtra(positionals, 2);
          await confirm(
            ctx,
            values,
            `Delete group ${gid}? Its servers keep running, unmanaged.`
          );
          const res = await client.deleteGroup(gid);
          return emit(ctx, res, () => `${gid}: deleted.`);
        }
        throw new UsageError(
          `Unknown groups command "${sub}". Run \`apidly groups --help\`.`
        );
      },
    },
    {
      name: "exec",
      summary:
        "Run a command on a server: over your own ssh when it runs, ls/du/rm through the API when it is stopped",
      usage: [
        "apidly exec ID [-i KEYFILE] [--print] -- COMMAND [ARGS...]",
        "apidly exec ID -- ls|du|rm [ARGS...]   (stopped server)",
      ],
      options: {
        identity: {
          type: "string",
          short: "i",
          description: "Private key file passed to ssh -i (running server)",
        },
        print: {
          type: "boolean",
          description:
            "Print the ssh command instead of running it (running server)",
        },
      },
      async run(ctx, { values, positionals }) {
        need(positionals, 2, "server ID and a command after --");
        const [id, ...rest] = /** @type {string[]} */ (positionals);
        const client = api(ctx);
        const { server } = await client.server(/** @type {string} */ (id));
        const ssh = server.connection?.ssh;
        if (ssh) {
          // Running: use the customer's own ssh binary and keys, like `apidly ssh`.
          assertSafeSshTarget(ssh, "the command");
          const args = [
            "-p",
            String(ssh.port),
            ...(values.identity ? ["-i", values.identity] : []),
            `${ssh.user}@${ssh.host}`,
            ...rest.map(shellQuote),
          ];
          if (values.print) {
            return emit(
              ctx,
              { command: "ssh", args },
              () => `ssh ${args.map(shellQuote).join(" ")}`
            );
          }
          if (ctx.output !== "table") {
            const r = await ctx.captureProcess("ssh", args);
            emit(
              ctx,
              {
                via: "ssh",
                exitCode: r.code,
                output: r.stdout,
                stderr: r.stderr,
              },
              () => ""
            );
            if (r.code !== 0) {
              throw Object.assign(
                new CliError(`ssh exited with code ${r.code}.`),
                {
                  exitCode: r.code,
                }
              );
            }
            return;
          }
          const code = await ctx.runProcess("ssh", args);
          if (code !== 0) {
            throw Object.assign(new CliError(`ssh exited with code ${code}.`), {
              exitCode: code,
            });
          }
          return;
        }
        if (server.status === "running") {
          // Running without a direct SSH port: the API runs commands only on a stopped server.
          throw new CliError(noSshMessage(server, "exec"));
        }
        const res = await client.exec(
          /** @type {string} */ (id),
          rest.join(" ")
        );
        if (ctx.output === "table") {
          if (res.output) {
            ctx.out(res.output.replace(/\n$/, ""));
          }
          if (res.truncated) {
            ctx.err("Output was cut at 64 KB.");
          }
        } else {
          emit(ctx, res, () => "");
        }
        if (res.timedOut) {
          throw new CliError(
            "No result within 60 seconds; the command may still be running."
          );
        }
      },
    },
    {
      name: "terminal",
      summary:
        "Address and password of a running server's browser terminal (deploy with --web-terminal)",
      usage: ["apidly terminal ID [--show-password]"],
      options: {
        "show-password": {
          type: "boolean",
          description:
            "Print the password in the table output (JSON output always includes it)",
        },
      },
      async run(ctx, { values, positionals }) {
        need(positionals, 1, "server ID");
        const { terminal } = await api(ctx).terminal(
          /** @type {string} */ (positionals[0])
        );
        emit(ctx, { terminal }, () =>
          [
            `URL:       ${terminal.url}`,
            `User:      ${terminal.username}`,
            `Password:  ${values["show-password"] ? terminal.password : "(hidden; add --show-password)"}`,
            "",
            "The page is served by the server over HTTPS with a certificate it made itself, so your browser will warn once.",
            ...(terminal.reachable === false
              ? [
                  "It is not answering yet. It starts a few seconds after the server; if it stays silent, use `apidly ssh` (the server itself is unaffected).",
                ]
              : []),
          ].join("\n")
        );
      },
    },
    {
      name: "save-image",
      summary:
        "Script that saves a running server as an image in your own registry (you run it on the server)",
      usage: [
        "apidly save-image ID --registry REGISTRY_ID --name REPOSITORY [--tag TAG] [--include-workspace] [--script]",
      ],
      options: {
        registry: {
          type: "string",
          description:
            "Registry login to push to (`apidly registries` lists them)",
        },
        name: {
          type: "string",
          description:
            "Image name on that registry, without the host (for example myteam/my-model)",
        },
        tag: { type: "string", description: "Image tag (default latest)" },
        "include-workspace": {
          type: "boolean",
          description:
            "Also save the /workspace folder (usually large data; anyone who can pull the image can read it)",
        },
        script: {
          type: "boolean",
          description: "Print only the script (to read it or keep it)",
        },
      },
      async run(ctx, { values, positionals }) {
        need(positionals, 1, "server ID");
        if (!(values.registry && values.name)) {
          throw new CliError(
            "Pass --registry REGISTRY_ID and --name REPOSITORY."
          );
        }
        const { imageSave } = await api(ctx).saveImage(
          /** @type {string} */ (positionals[0]),
          {
            registryId: String(values.registry),
            repository: String(values.name),
            ...(values.tag ? { tag: String(values.tag) } : {}),
            ...(values["include-workspace"] ? { includeWorkspace: true } : {}),
          }
        );
        if (values.script) {
          emit(ctx, { imageSave }, () => imageSave.script.replace(/\n$/, ""));
          return;
        }
        emit(ctx, { imageSave }, () =>
          [
            `Target:    ${imageSave.target}`,
            `Based on:  ${imageSave.base}`,
            "",
            "1. Open a shell on the server (`apidly ssh ID`, or its browser terminal).",
            "2. Paste this command and press Enter:",
            "",
            imageSave.command,
            "",
            `3. When asked, type the token of ${imageSave.registry.username} on ${imageSave.registry.host}. It is not shown and never sent to us.`,
            ...(imageSave.baseLoginNeeded
              ? [
                  "   The original image is private on another registry: the script also asks for that registry's token.",
                ]
              : []),
            "",
            "Stop programs that write files first. Files deleted from the original image come back.",
            `To launch it later, make a template with image ${imageSave.template.image}, tag ${imageSave.template.tag} and registry ${imageSave.template.registryId}.`,
            "Read the script first with --script.",
          ].join("\n")
        );
      },
    },
    {
      name: "gateway",
      summary:
        "HTTPS addresses of a server's ports: list, add, public or private, IP allowlist, domains",
      usage: [
        "apidly gateway SERVER",
        "apidly gateway add SERVER PORT [--public]",
        "apidly gateway access SERVER PORT public|private",
        "apidly gateway allow SERVER PORT CIDR [CIDR...] | --clear   (only these networks reach the address; up to 20 blocks)",
        "apidly gateway rm SERVER PORT [--yes]",
        "apidly gateway link SERVER PORT",
        "apidly gateway domain add SERVER PORT DOMAIN",
        "apidly gateway domain check SERVER PORT DOMAIN_ID",
        "apidly gateway domain rm SERVER PORT DOMAIN_ID [--yes]",
      ],
      subcommands: ["add", "access", "allow", "rm", "link", "domain"],
      options: {
        public: {
          type: "boolean",
          description:
            "With add: make the new address public (default: private)",
        },
        clear: {
          type: "boolean",
          description:
            "With allow: remove the IP allowlist (anyone may reach the address again)",
        },
        yes: { type: "boolean", short: "y", description: "Do not ask" },
      },
      async run(ctx, { values, positionals }) {
        const sub = ["add", "access", "allow", "rm", "link", "domain"].includes(
          positionals[0] ?? ""
        )
          ? positionals[0]
          : undefined;
        const client = api(ctx);
        const port = (/** @type {number} */ at) =>
          Math.trunc(toNumber(String(positionals[at] ?? ""), "PORT"));
        const sid = () => /** @type {string} */ (positionals[1]);
        if (sub === "add") {
          need(positionals, 3, "server ID and port");
          noExtra(positionals, 3);
          const route = await client.gatewayExpose(
            sid(),
            port(2),
            values.public ? "public" : "private"
          );
          return emit(ctx, route, () => `${route.url} (${route.access})`);
        }
        if (sub === "access") {
          need(positionals, 4, "server ID, port and public or private");
          noExtra(positionals, 4);
          const access = positionals[3];
          if (access !== "public" && access !== "private") {
            throw new UsageError("Access must be public or private.");
          }
          const route = await client.gatewayAccess(sid(), port(2), access);
          return emit(ctx, route, () => `${route.url} is now ${route.access}.`);
        }
        if (sub === "allow") {
          need(positionals, 3, "server ID and port");
          const blocks = positionals.slice(3);
          if (values.clear ? blocks.length > 0 : blocks.length === 0) {
            throw new UsageError(
              "Name one or more CIDR blocks or addresses (e.g. 203.0.113.0/24), or pass --clear."
            );
          }
          if (blocks.length > 20) {
            throw new UsageError("At most 20 blocks per address.");
          }
          const route = await client.gatewayAllowIps(
            sid(),
            port(2),
            values.clear ? null : blocks
          );
          return emit(ctx, route, () =>
            route.allowedIps?.length
              ? `${route.url} now accepts visitors only from ${route.allowedIps.join(", ")}.`
              : `${route.url} accepts visitors from any network.`
          );
        }
        if (sub === "rm") {
          need(positionals, 3, "server ID and port");
          noExtra(positionals, 3);
          await confirm(
            ctx,
            values,
            `Remove the HTTPS address of port ${positionals[2]}?`
          );
          const res = await client.gatewayRemove(sid(), port(2));
          return emit(ctx, res, () => "Removed.");
        }
        if (sub === "link") {
          need(positionals, 3, "server ID and port");
          noExtra(positionals, 3);
          const link = await client.gatewayLink(sid(), port(2));
          return emit(
            ctx,
            link,
            () => `${link.url}\nValid until ${link.expiresAt}.`
          );
        }
        if (sub === "domain") {
          const [, action] = positionals;
          if (action === "add") {
            need(positionals, 5, "server ID, port and domain");
            noExtra(positionals, 5);
            const out = await client.gatewayDomainAdd(
              /** @type {string} */ (positionals[2]),
              Math.trunc(toNumber(String(positionals[3] ?? ""), "PORT")),
              /** @type {string} */ (positionals[4])
            );
            return emit(ctx, out, () =>
              [
                `Domain added (${out.domainId}). Create these DNS records, then run \`apidly gateway domain check\`:`,
                `  TXT    ${out.txt.name}  ${out.txt.value}`,
                `  CNAME  ${out.cname.name}  ${out.cname.value}`,
              ].join("\n")
            );
          }
          if (action === "check" || action === "rm") {
            need(positionals, 5, "server ID, port and domain ID");
            noExtra(positionals, 5);
            const args = /** @type {const} */ ([
              /** @type {string} */ (positionals[2]),
              Math.trunc(toNumber(String(positionals[3] ?? ""), "PORT")),
              /** @type {string} */ (positionals[4]),
            ]);
            if (action === "rm") {
              await confirm(ctx, values, `Remove domain ${args[2]}?`);
              const res = await client.gatewayDomainRemove(...args);
              return emit(ctx, res, () => "Removed.");
            }
            const res = await client.gatewayDomainCheck(...args);
            return emit(
              ctx,
              res,
              () =>
                `Status: ${res.status} (TXT ${res.checks.txt ? "found" : "not found"}, CNAME ${res.checks.cname ? "found" : "not found"}).`
            );
          }
          throw new UsageError(
            "Use `apidly gateway domain add|check|rm`. Run `apidly gateway --help`."
          );
        }
        // No subcommand: the argument is the server ID.
        need(positionals, 1, "server ID");
        noExtra(positionals, 1);
        const view = await client.gatewayView(
          /** @type {string} */ (positionals[0])
        );
        if (!view.enabled) {
          // Switched off: the API answers `enabled: false` rather than an error; report it like the other off features
          // (code `feature_unavailable`, so `--json` carries the real code instead of a generic "error").
          throw new ApiError({
            status: 404,
            code: "feature_unavailable",
            message:
              "HTTPS addresses are not available on your account yet. Contact support if you need them.",
          });
        }
        emit(ctx, view, () =>
          view.enabled
            ? [
                view.routes.length === 0
                  ? "No port has an HTTPS address yet."
                  : renderTable(
                      ["PORT", "ADDRESS", "ACCESS", "ALLOWED IPS", "DOMAINS"],
                      view.routes.map((/** @type {any} */ r) => [
                        String(r.port),
                        r.url,
                        r.access,
                        r.allowedIps?.length ? r.allowedIps.join(", ") : "any",
                        (r.domains ?? [])
                          .map(
                            (/** @type {any} */ d) =>
                              `${d.txt.name.replace("_gateway.", "")} (${d.status})`
                          )
                          .join(", "),
                      ])
                    ),
                view.available.length > 0
                  ? `Can still be added: ${view.available.join(", ")}`
                  : "",
              ]
                .filter(Boolean)
                .join("\n")
            : ""
        );
      },
    },
    {
      name: "secrets",
      summary:
        "List, set or delete organization secrets (values are write-only)",
      usage: [
        "apidly secrets ls",
        'printf %s "$VALUE" | apidly secrets set NAME',
        "apidly secrets rm NAME [--yes]",
      ],
      subcommands: ["ls", "set", "rm"],
      options: {
        yes: { type: "boolean", short: "y", description: "Do not ask" },
      },
      async run(ctx, { values, positionals }) {
        const [sub = "ls", name] = positionals;
        const client = api(ctx);
        if (sub === "ls" || sub === "list") {
          noExtra(positionals, 1);
          const { secrets } = await client.secrets();
          return emit(ctx, { secrets }, () =>
            secrets.length === 0
              ? "No secrets. Create one with `apidly secrets set NAME`."
              : renderTable(
                  ["NAME", "LAST 4", "UPDATED (UTC)"],
                  secrets.map((/** @type {any} */ s) => [
                    s.name,
                    s.last4,
                    day(s.updatedAt),
                  ])
                )
          );
        }
        if (sub === "set") {
          need(positionals, 2, "secret NAME");
          noExtra(positionals, 2);
          // The value is never an argument: it would land in shell history and the process list.
          const raw = ctx.interactive
            ? await ctx.ask(`Value for ${name} (input hidden): `, {
                secret: true,
              })
            : (await ctx.readStdin()).replace(/\r?\n$/, "");
          if (!raw) {
            throw new CliError(
              'No value given. Pipe it in: printf %s "$VALUE" | apidly secrets set NAME'
            );
          }
          const res = await client.setSecret(/** @type {string} */ (name), raw);
          return emit(
            ctx,
            res,
            () => `${res.name}: ${res.created ? "created" : "updated"}.`
          );
        }
        if (sub === "rm") {
          need(positionals, 2, "secret NAME");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Delete secret ${name}?`);
          const res = await client.deleteSecret(/** @type {string} */ (name));
          return emit(ctx, res, () => `${name}: deleted.`);
        }
        throw new UsageError(
          `Unknown secrets command "${sub}". Run \`apidly secrets --help\`.`
        );
      },
    },
    {
      name: "scp",
      summary: "Copy files to or from a running server with scp",
      usage: [
        "apidly scp ID SRC DST [-i KEYFILE] [-r] [--print]",
        "  a path starting with : is on the server, for example:",
        "  apidly scp ins_abc ./data.tar :/workspace/",
        "  apidly scp ins_abc :/workspace/out ./out -r",
      ],
      options: {
        print: {
          type: "boolean",
          description: "Print the scp command instead of running it",
        },
        identity: {
          type: "string",
          short: "i",
          description: "Private key file passed to scp -i",
        },
        recursive: {
          type: "boolean",
          short: "r",
          description: "Copy directories",
        },
      },
      async run(ctx, { values, positionals }) {
        need(positionals, 3, "server ID, source and destination");
        noExtra(positionals, 3);
        const [id, src, dst] = /** @type {[string, string, string]} */ (
          positionals
        );
        const remote = [src, dst].filter((p) => p.startsWith(":"));
        if (remote.length !== 1) {
          throw new UsageError(
            "Exactly one of SRC and DST must be on the server: start its path with a colon, like :/workspace/file."
          );
        }
        const { server } = await api(ctx).server(id);
        const ssh = server.connection?.ssh;
        if (!ssh) {
          throw new CliError(noSshMessage(server, "scp"));
        }
        assertSafeSshTarget(ssh, "the copy");
        const fix = (/** @type {string} */ p) =>
          p.startsWith(":")
            ? `${ssh.user}@${ssh.host.includes(":") ? `[${ssh.host}]` : ssh.host}${p}`
            : p;
        const args = ["-P", String(ssh.port)];
        if (values.identity) {
          args.push("-i", values.identity);
        }
        if (values.recursive) {
          args.push("-r");
        }
        args.push(fix(src), fix(dst));
        if (ctx.output !== "table" || values.print) {
          return emit(
            ctx,
            { command: "scp", args },
            () => `scp ${args.map(shellQuote).join(" ")}`
          );
        }
        const code = await ctx.runProcess("scp", args);
        if (code !== 0) {
          throw Object.assign(new CliError(`scp exited with code ${code}.`), {
            exitCode: code,
          });
        }
      },
    },
    {
      name: "openapi",
      summary: "Print the address of the OpenAPI document, or download it",
      usage: ["apidly openapi [--fetch]"],
      anonymous: true,
      options: {
        fetch: {
          type: "boolean",
          description: "Download the document and print it as JSON",
        },
      },
      async run(ctx, { values }) {
        const url = `${ctx.apiUrl}/api/v1/openapi.json`;
        if (values.fetch) {
          return ctx.out(toJson(await api(ctx).openapi()));
        }
        emit(ctx, { url }, () => url);
      },
    },
    {
      name: "config",
      summary:
        "Read or change saved settings (api-url) and switch between saved profiles",
      usage: [
        "apidly config get [api-url]",
        "apidly config set api-url URL",
        "apidly config profiles",
        "apidly config use NAME",
        "apidly config profiles rm NAME [--yes]",
        "  (add a profile with `apidly login --profile NAME`; pick one per command with --profile NAME or APIDLY_PROFILE)",
      ],
      subcommands: ["get", "set", "profiles", "use"],
      anonymous: true,
      options: {
        yes: {
          type: "boolean",
          short: "y",
          description: "Do not ask before removing a profile",
        },
      },
      async run(ctx, { values, positionals }) {
        const [sub, key, value] = positionals;
        const saved = await loadConfig(ctx.env);
        const profile = ctx.profile ?? DEFAULT_PROFILE;
        /** @param {string} name */
        const validName = (name) => {
          try {
            return checkProfileName(name);
          } catch (e) {
            throw new UsageError(/** @type {Error} */ (e).message);
          }
        };
        if (sub === "get") {
          noExtra(positionals, 2);
          if (key !== undefined && key !== "api-url") {
            throw new UsageError(
              `Unknown setting "${key}". The only setting is api-url.`
            );
          }
          const data = {
            "api-url": ctx.apiUrl,
            path: configPath(ctx.env),
            profile,
          };
          return emit(ctx, data, () =>
            key ? ctx.apiUrl : renderKv(Object.entries(data))
          );
        }
        if (sub === "set") {
          need(positionals, 3, "setting and value");
          noExtra(positionals, 3);
          if (key !== "api-url") {
            throw new UsageError(
              `Unknown setting "${key}". The only setting is api-url.`
            );
          }
          const apiUrl = normalizeApiUrl(/** @type {string} */ (value));
          if (urlHasCredentials(apiUrl)) {
            throw new UsageError(CREDENTIALS_IN_URL);
          }
          if (!/^https?:\/\/[^\s/]+/.test(apiUrl)) {
            throw new UsageError(
              "api-url must start with https:// (or http:// for local use)."
            );
          }
          await saveConfig(withProfile(saved, profile, { apiUrl }), ctx.env);
          return emit(ctx, { "api-url": apiUrl, profile }, () =>
            profile === DEFAULT_PROFILE
              ? `api-url set to ${apiUrl}`
              : `api-url of profile "${profile}" set to ${apiUrl}`
          );
        }
        if (sub === "profiles" && key === undefined) {
          const current = selectedProfile(undefined, {}, saved);
          const rows = listProfiles(saved).map((name) => {
            const e = profileEntry(saved, name) ?? {};
            return {
              name,
              current: name === current,
              inUse: name === profile,
              apiUrl: e.apiUrl ?? null,
              // Never the key itself: only whether one is saved and its first characters.
              keySaved: Boolean(e.apiKey),
              keyPrefix: e.apiKey ? String(e.apiKey).slice(0, 12) : null,
            };
          });
          return emit(ctx, { profiles: rows, path: configPath(ctx.env) }, () =>
            renderTable(
              ["", "PROFILE", "API", "KEY"],
              rows.map((r) => [
                r.current ? "*" : "",
                r.name,
                r.apiUrl ?? "(default)",
                r.keyPrefix ? `${r.keyPrefix}...` : "none",
              ])
            )
          );
        }
        if (sub === "profiles" && (key === "rm" || key === "remove")) {
          need(positionals, 3, "profile name");
          noExtra(positionals, 3);
          const name = validName(/** @type {string} */ (value));
          if (name === DEFAULT_PROFILE) {
            throw new UsageError(
              'The "default" profile is the top of the file; remove its key with `apidly logout`.'
            );
          }
          if (!saved.profiles?.[name]) {
            throw new UsageError(`No saved profile "${name}".`);
          }
          if (!values.yes) {
            if (!ctx.interactive) {
              throw new UsageError(
                `Add --yes to remove profile "${name}" without a question.`
              );
            }
            const typed = await ctx.ask(
              `Remove profile "${name}" and its saved key? [y/N] `
            );
            if (!/^y(es)?$/i.test(typed.trim())) {
              throw new CliError("Nothing removed.");
            }
          }
          const { [name]: _gone, ...rest } = saved.profiles;
          const next = { ...saved, profiles: rest };
          if (next.profile === name) {
            next.profile = undefined;
          }
          await saveConfig(next, ctx.env);
          return emit(
            ctx,
            { ok: true, removed: name },
            () => `Profile "${name}" removed.`
          );
        }
        if (sub === "profiles") {
          throw new UsageError(
            "Use `apidly config profiles` or `apidly config profiles rm NAME`."
          );
        }
        if (sub === "use") {
          need(positionals, 2, "profile name");
          noExtra(positionals, 2);
          const name = validName(/** @type {string} */ (key));
          if (profileEntry(saved, name) === null) {
            throw new UsageError(
              `No saved profile "${name}". Create it with \`apidly login --profile ${name}\`.`
            );
          }
          /** @type {Record<string, unknown>} */
          const next = { ...saved, profile: name };
          if (name === DEFAULT_PROFILE) {
            next.profile = undefined;
          }
          await saveConfig(next, ctx.env);
          return emit(
            ctx,
            { ok: true, profile: name },
            () =>
              `Commands now use profile "${name}" unless --profile or APIDLY_PROFILE says otherwise.`
          );
        }
        throw new UsageError(
          "Use `apidly config get`, `config set api-url URL`, `config profiles` or `config use NAME`."
        );
      },
    },
  ];
}
