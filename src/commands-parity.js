import { writeFile } from "node:fs/promises";
import { reviewLines } from "./commands-guided.js";
import { exportStack } from "./commands-iac.js";
import { UsageError } from "./errors.js";
import { money, renderKv, renderTable } from "./format.js";
import {
  api,
  confirm,
  emit,
  idempotencyKey,
  need,
  noExtra,
  readJsonInput,
  readSecretEnv,
  SECRET_ENV_OPTIONS,
  toNumber,
} from "./helpers.js";
import { atShownPrice, EXPECTED_PRICE, priceOf } from "./price-guard.js";

/*
 * Commands for console actions that came to the API later: saved plan filters, plan watches, the cost and port check of
 * one server, the printable invoice, CSV exports, refund requests and organization settings.
 */

/** @typedef {import("./helpers.js").Command} Command */

const YES = /** @type {const} */ ({
  type: "boolean",
  short: "y",
  description: "Do not ask",
});
const IDEM = /** @type {const} */ ({
  type: "string",
  description: "Your own Idempotency-Key (a retry with it never repeats)",
});

/** Writes `text` to `--out` (or prints it when there is none; as `{ format, content }` with --json or -o yaml). @param {import("./helpers.js").Ctx} ctx @param {string | undefined} out @param {string} text @param {string} [format] */
async function saveOrPrint(ctx, out, text, format = "csv") {
  if (out && out !== "-") {
    await writeFile(out, text);
    return emit(ctx, { file: out, format }, () => `Wrote ${out}`);
  }
  // With --json / -o yaml the file is one field of the document, so stdout stays machine-readable.
  if (ctx.output !== "table") {
    return emit(ctx, { format, content: text }, () => text);
  }
  return ctx.out(text.replace(/\n$/, ""));
}

/** `none` -> null, anything else as given. @param {string | undefined} v */
const orNone = (v) => (v === undefined ? undefined : v === "none" ? null : v);

/** The CLI's friendly `--group-by` names, as the billing export API spells them. */
function exportGroupBy(/** @type {string | undefined} */ v) {
  if (v === "server") {
    return "instance";
  }
  return v === "api-key" ? "apiKey" : v;
}

/** @returns {Command[]} */
export function parityCommands() {
  return [
    {
      name: "clone",
      summary:
        "Launch a copy of a server: same plan, template, disk, keys, variables and tags",
      usage: [
        "apidly clone SERVER_ID [--label LABEL] [--env K=V ...] [--env-file FILE] [--expected-price USD] [--idempotency-key KEY]",
      ],
      options: {
        label: {
          type: "string",
          description: 'Label of the copy (default: "<label> copy")',
        },
        ...SECRET_ENV_OPTIONS,
        "expected-price": EXPECTED_PRICE,
        "idempotency-key": IDEM,
      },
      async run(ctx, { values, positionals }) {
        need(positionals, 1, "server ID");
        noExtra(positionals, 1);
        const [id] = positionals;
        const secretEnv = await readSecretEnv(ctx, values);
        const key = idempotencyKey(values["idempotency-key"]);
        const client = api(ctx);
        // At most the price of the server it copies: a higher one today is asked about first.
        const { server } = await client.server(/** @type {string} */ (id));
        const res = await atShownPrice(ctx, values, priceOf(server), (price) =>
          client.cloneServer(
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
            `Requested ${res.deployment.id} (${res.deployment.status}), a copy of ${id}.`,
            ...(res.server
              ? [
                  `Server ${res.server.id}. Watch it with \`apidly servers show ${res.server.id}\`.`,
                ]
              : res.deployment.status === "pending_approval"
                ? reviewLines(res.deployment.id, res.review)
                : [
                    res.deployment.status === "failed"
                      ? `No server was created and nothing is charged. See why with \`apidly deployments show ${res.deployment.id}\`.`
                      : `Follow it with \`apidly deployments show ${res.deployment.id}\`.`,
                  ]),
            "Not copied: the volume, automation rules and files on the disk.",
          ].join("\n")
        );
      },
    },
    {
      name: "filters",
      summary:
        "List, save or delete saved plan filters (the deploy wizard's saved searches)",
      usage: [
        "apidly filters",
        "apidly filters save NAME -f FILTERS.json   (FILTERS.json: { core: {...}, hw: {...} }, as `filters --json` prints; every field is optional)",
        `apidly filters save 4090-eu -f - <<< '{"core":{"query":"RTX 4090"},"hw":{"region":"eu"}}'`,
        "apidly filters rm ID [--yes]",
      ],
      subcommands: ["save", "rm"],
      options: {
        file: {
          type: "string",
          short: "f",
          description: "Filter set as JSON (- for stdin)",
        },
        "idempotency-key": IDEM,
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        const [sub, arg] = positionals;
        const client = api(ctx);
        if (sub === "save") {
          need(positionals, 2, "a name");
          noExtra(positionals, 2);
          const filters = await readJsonInput(ctx, values.file);
          const { preset } = await client.savePlanFilter(
            { name: arg, filters },
            idempotencyKey(values["idempotency-key"])
          );
          return emit(
            ctx,
            { preset },
            () => `Saved filter ${preset.id} (${preset.name}).`
          );
        }
        if (sub === "rm") {
          need(positionals, 2, "filter ID");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Delete saved filter ${arg}?`);
          const res = await client.deletePlanFilter(
            /** @type {string} */ (arg)
          );
          return emit(ctx, res, () => `Deleted saved filter ${arg}.`);
        }
        if (sub !== undefined) {
          throw new UsageError(
            `Unknown filters command "${sub}". Run \`apidly filters --help\`.`
          );
        }
        const { presets } = await client.planFilters();
        return emit(ctx, { presets }, () =>
          presets.length === 0
            ? "No saved filters."
            : renderTable(
                ["ID", "NAME", "SAVED (UTC)"],
                presets.map((/** @type {any} */ p) => [
                  p.id,
                  p.name,
                  String(p.createdAt ?? "")
                    .slice(0, 16)
                    .replace("T", " "),
                ])
              )
        );
      },
    },
    {
      name: "watch",
      summary: "Get one email when an unavailable plan is back (14-day watch)",
      usage: [
        "apidly watch",
        "apidly watch add PLAN_ID",
        "apidly watch rm PLAN_ID [--yes]",
      ],
      subcommands: ["add", "rm"],
      options: { yes: YES },
      async run(ctx, { values, positionals }) {
        const [sub, arg] = positionals;
        const client = api(ctx);
        if (sub === "add") {
          need(positionals, 2, "plan ID");
          noExtra(positionals, 2);
          const { watch } = await client.watchPlan(/** @type {string} */ (arg));
          return emit(
            ctx,
            { watch },
            () =>
              `Watching ${watch.planId} until ${watch.expiresAt}: one email when it is available.`
          );
        }
        if (sub === "rm") {
          need(positionals, 2, "plan ID");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Stop watching ${arg}?`);
          const res = await client.unwatchPlan(/** @type {string} */ (arg));
          return emit(ctx, res, () => `Stopped watching ${arg}.`);
        }
        if (sub !== undefined) {
          throw new UsageError(
            `Unknown watch command "${sub}". Run \`apidly watch --help\`.`
          );
        }
        const { planIds } = await client.planWatches();
        return emit(ctx, { planIds }, () =>
          planIds.length === 0 ? "No watched plans." : planIds.join("\n")
        );
      },
    },
    {
      name: "cost",
      summary: "What one server has cost, since creation and this month",
      usage: ["apidly cost SERVER_ID"],
      async run(ctx, { positionals }) {
        need(positionals, 1, "server ID");
        noExtra(positionals, 1);
        const { billing: b } = await api(ctx).serverCost(
          /** @type {string} */ (positionals[0])
        );
        return emit(ctx, { billing: b }, () =>
          renderKv([
            ["Compute", money(b.computeUsd)],
            ["Storage", money(b.storageUsd)],
            ["Data transfer", money(b.transferUsd)],
            ["Total", money(b.totalUsd)],
            ["This month", money(b.monthTotalUsd)],
          ])
        );
      },
    },
    {
      name: "ports",
      summary: "Check whether each port of a running server answers",
      usage: ["apidly ports SERVER_ID"],
      async run(ctx, { positionals }) {
        need(positionals, 1, "server ID");
        noExtra(positionals, 1);
        const res = await api(ctx).portalHealth(
          /** @type {string} */ (positionals[0])
        );
        return emit(ctx, res, () =>
          res.ports.length === 0
            ? "No mapped ports."
            : renderTable(
                ["PORT", "ANSWERS"],
                res.ports.map((/** @type {any} */ p) => [
                  p.internal,
                  p.reachable === null
                    ? "not checked"
                    : p.reachable
                      ? "yes"
                      : "no",
                ])
              )
        );
      },
    },
    {
      name: "invoice",
      summary: "Save one invoice as its printable HTML page",
      usage: ["apidly invoice INVOICE_ID [--out FILE.html] [--lang CODE]"],
      options: {
        out: {
          type: "string",
          description:
            "Output file (default: apidly-invoice-ID.html; - prints it)",
        },
        lang: {
          type: "string",
          description: "Label language (a locale code such as de)",
        },
      },
      async run(ctx, { values, positionals }) {
        need(positionals, 1, "invoice ID");
        noExtra(positionals, 1);
        const iid = /** @type {string} */ (positionals[0]);
        const html = await api(ctx).invoiceHtml(iid, values.lang);
        return saveOrPrint(
          ctx,
          values.out ?? `apidly-invoice-${iid.replace(/[^\w-]/g, "_")}.html`,
          html,
          "html"
        );
      },
    },
    {
      name: "export",
      summary:
        "Write your servers, volumes and SSH keys as an apidly.yaml file, or download usage, ledger or activity as a CSV file",
      usage: [
        "apidly export [stack] [--stack NAME] [--out FILE]",
        "apidly export usage [--group-by server|day|gpu|member|template|tag|api-key|detail] [--from DATE] [--to DATE] [--out FILE]",
        "apidly export ledger [--type TYPE] [--from DATE] [--to DATE] [--out FILE]",
        "apidly export activity [--category C] [--actor ID] [--from DAY] [--to DAY] [--out FILE]",
      ],
      subcommands: ["stack", "usage", "ledger", "activity"],
      options: {
        stack: {
          type: "string",
          description:
            "stack: the stack name to write (default main); servers of other stacks are left out",
        },
        "group-by": {
          type: "string",
          description:
            "usage: how rows are grouped: server (default; also instance), day, gpu, member, template, tag, api-key (also apiKey) or detail",
        },
        type: {
          type: "string",
          description:
            "ledger: topup, usage, refund, adjustment, subscription_credit, promo or reservation",
          whileOff: {
            feature: "reserved",
            description:
              "ledger: topup, usage, refund, adjustment, subscription_credit or promo",
          },
        },
        category: {
          type: "string",
          description:
            "activity: signIn, team, keys, servers, billing or settings",
        },
        actor: {
          type: "string",
          description: "activity: a member user id or an API key id",
        },
        from: {
          type: "string",
          description: "Start (inclusive), e.g. 2026-11-01",
        },
        to: {
          type: "string",
          description: "End (usage and ledger: exclusive; activity: last day)",
        },
        out: {
          type: "string",
          description: "Output file (default: prints the file)",
        },
      },
      async run(ctx, { values, positionals }) {
        const [kind] = positionals;
        noExtra(positionals, 1);
        const client = api(ctx);
        if (kind === undefined || kind === "stack") {
          return exportStack(ctx, values);
        }
        const range = { from: values.from, to: values.to };
        if (kind === "usage" || kind === "ledger") {
          const text = await client.billingExport({
            kind,
            ...range,
            ...(kind === "usage"
              ? {
                  groupBy: exportGroupBy(values["group-by"]),
                }
              : { type: values.type }),
          });
          return saveOrPrint(ctx, values.out, text);
        }
        if (kind === "activity") {
          const text = await client.activityExport({
            category: values.category,
            actor: values.actor,
            ...range,
          });
          return saveOrPrint(ctx, values.out, text);
        }
        throw new UsageError(
          "Use `apidly export` (an apidly.yaml of your account) or `apidly export usage|ledger|activity`."
        );
      },
    },
    {
      name: "refund",
      summary:
        "Ask for a refund (opens a billing ticket; no money moves until a person decides)",
      usage: [
        'apidly refund AMOUNT_USD --reason "TEXT" [--idempotency-key KEY] [--yes]',
      ],
      options: {
        reason: { type: "string", description: "Why, 10 to 2000 characters" },
        "idempotency-key": IDEM,
        yes: YES,
      },
      async run(ctx, { values, positionals }) {
        need(positionals, 1, "amount in USD");
        noExtra(positionals, 1);
        const usd = toNumber(
          /** @type {string} */ (positionals[0]),
          "AMOUNT_USD"
        );
        const amountCents = Math.round(usd * 100);
        if (!(amountCents >= 1)) {
          throw new UsageError("AMOUNT_USD must be at least 0.01.");
        }
        if (!values.reason) {
          throw new UsageError("--reason is required.");
        }
        await confirm(
          ctx,
          values,
          `Ask for a refund of USD ${(amountCents / 100).toFixed(2)}?`
        );
        const res = await api(ctx).requestRefund(
          { amountCents, reason: values.reason },
          idempotencyKey(values["idempotency-key"])
        );
        return emit(
          ctx,
          res,
          () =>
            `Refund request sent as ticket ${res.ticketId}. We answer on the ticket.`
        );
      },
    },
    {
      name: "promo",
      summary: "Redeem a promo code (promotional credit, never refundable)",
      usage: ["apidly promo CODE"],
      async run(ctx, { positionals }) {
        need(positionals, 1, "code");
        noExtra(positionals, 1);
        const res = await api(ctx).redeemPromo(
          /** @type {string} */ (positionals[0])
        );
        return emit(
          ctx,
          res,
          () =>
            `Added USD ${res.promo.amountUsd}. Balance: USD ${res.promo.balanceUsd}.`
        );
      },
    },
    {
      name: "org",
      summary:
        "Rename the organization, change its billing email or country, or its launch defaults",
      usage: [
        "apidly org set [--name TEXT] [--billing-email EMAIL|none] [--country CC|none]",
        "apidly org defaults [--ssh-key ID ...|--ssh-key none|--ssh-key unset] [--auto-stop HOURS|none|unset] [--region na|eu|ap|other|any]",
      ],
      subcommands: ["set", "defaults"],
      options: {
        "ssh-key": {
          type: "string",
          multiple: true,
          description:
            "defaults: SSH key preselected on every launch, repeatable; none = no key, unset = not chosen",
        },
        "auto-stop": {
          type: "string",
          description:
            "defaults: stop new servers after HOURS of running (1 to 720); none = no automatic stop, unset = not chosen",
        },
        region: {
          type: "string",
          description:
            "defaults: preferred region for plan suggestions (na, eu, ap, other); any = no preference",
        },
        name: { type: "string", description: "New organization name" },
        "billing-email": {
          type: "string",
          description: "Billing email, or none",
        },
        country: {
          type: "string",
          description: "Two-letter country code, or none",
        },
      },
      async run(ctx, { values, positionals }) {
        const [sub] = positionals;
        noExtra(positionals, 1);
        if (sub === "defaults") {
          return orgDefaults(ctx, values);
        }
        if (sub !== "set") {
          throw new UsageError(
            "Use `apidly org set ...` or `apidly org defaults`; `apidly me` shows the organization."
          );
        }
        const body = Object.fromEntries(
          Object.entries({
            name: values.name,
            billingEmail: orNone(values["billing-email"]),
            country: orNone(values.country),
          }).filter(([, v]) => v !== undefined)
        );
        if (Object.keys(body).length === 0) {
          throw new UsageError("Pass --name, --billing-email or --country.");
        }
        const { organization: o } = await api(ctx).updateOrganization(body);
        return emit(ctx, { organization: o }, () =>
          renderKv([
            ["ID", o.id],
            ["Name", o.name],
            ["Billing email", o.billingEmail ?? "-"],
            ["Country", o.country ?? "-"],
          ])
        );
      },
    },
    {
      name: "profile",
      summary: "Show or change your display name, language and time zone",
      usage: [
        "apidly profile",
        "apidly profile set [--name TEXT] [--locale CODE] [--time-zone ZONE|utc]",
      ],
      subcommands: ["get", "set"],
      options: {
        name: {
          type: "string",
          description: "set: display name (1 to 80 characters)",
        },
        locale: {
          type: "string",
          description: "set: language of mail, for example de or pt-BR",
        },
        "time-zone": {
          type: "string",
          description:
            "set: IANA time zone for dates in mail (Europe/Berlin), or utc",
        },
      },
      async run(ctx, { values, positionals }) {
        const [sub = "get"] = positionals;
        noExtra(positionals, 1);
        const client = api(ctx);
        let res;
        if (sub === "set") {
          const zone = values["time-zone"];
          const body = Object.fromEntries(
            Object.entries({
              name: values.name,
              locale: values.locale,
              timeZone:
                zone === undefined
                  ? undefined
                  : zone.toLowerCase() === "utc"
                    ? null
                    : zone,
            }).filter(([, v]) => v !== undefined)
          );
          if (Object.keys(body).length === 0) {
            throw new UsageError("Pass --name, --locale or --time-zone.");
          }
          res = await client.updateProfile(body);
        } else if (sub === "get") {
          res = await client.profile();
        } else {
          throw new UsageError(
            "Use `apidly profile` or `apidly profile set ...`."
          );
        }
        const p = res.profile;
        return emit(ctx, { profile: p }, () =>
          renderKv([
            ["Name", p.name],
            ["Language", p.locale],
            ["Time zone", p.timeZone ?? "UTC"],
          ])
        );
      },
    },
  ];
}

/** `apidly org defaults`: shows the launch defaults, or changes the ones passed. @param {any} ctx @param {any} values */
async function orgDefaults(ctx, values) {
  /** @type {Record<string, unknown>} */
  const body = {};
  const keys = /** @type {string[] | undefined} */ (values["ssh-key"]);
  if (keys?.length) {
    if (keys.length === 1 && (keys[0] === "none" || keys[0] === "unset")) {
      body.sshKeyIds = keys[0] === "none" ? [] : null;
    } else if (keys.includes("none") || keys.includes("unset")) {
      throw new UsageError(
        "--ssh-key none or unset cannot be mixed with key IDs."
      );
    } else if (keys.length > 20) {
      throw new UsageError("At most 20 --ssh-key values.");
    } else {
      body.sshKeyIds = keys;
    }
  }
  const stop = values["auto-stop"];
  if (stop !== undefined) {
    if (stop === "none" || stop === "unset") {
      body.autoStopHours = stop === "none" ? 0 : null;
    } else {
      const h = Number(stop);
      if (!Number.isInteger(h) || h < 1 || h > 720) {
        throw new UsageError(
          "--auto-stop must be 1 to 720 hours, none or unset."
        );
      }
      body.autoStopHours = h;
    }
  }
  if (values.region !== undefined) {
    if (!["na", "eu", "ap", "other", "any"].includes(values.region)) {
      throw new UsageError("--region must be na, eu, ap, other or any.");
    }
    body.region = values.region === "any" ? null : values.region;
  }
  const client = api(ctx);
  const { defaults: d } =
    Object.keys(body).length > 0
      ? await client.setOrgDefaults(body)
      : await client.orgDefaults();
  return emit(ctx, { defaults: d }, () =>
    renderKv([
      [
        "SSH keys",
        d.sshKeyIds === null
          ? "not chosen"
          : d.sshKeyIds.length === 0
            ? "none"
            : d.sshKeyIds.join(", "),
      ],
      [
        "Automatic stop",
        d.autoStopHours === null
          ? "not chosen"
          : d.autoStopHours === 0
            ? "none"
            : `after ${d.autoStopHours} h`,
      ],
      ["Preferred region", d.region ?? "any"],
    ])
  );
}
