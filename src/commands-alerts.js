import { renderTable } from "./format.js";
import {
  api,
  confirm,
  dollarsToCents,
  emit,
  intFlag,
  need,
  noExtra,
  onOff,
  unknownSub,
} from "./helpers.js";

/*
 * `apidly alerts`: notify-only alerts on servers (GPU idle, disk or GPU memory above a level, server no longer running,
 * spend today). An alert sends one email and the `alert.triggered` webhook per episode; it never stops a server.
 */

/** @typedef {import("./helpers.js").Command} Command */

const KINDS = [
  "gpu_idle",
  "disk_full",
  "gpu_memory",
  "server_stopped",
  "spend_today",
];

/** One line for an alert's condition. @param {any} a */
function condition(a) {
  switch (a.kind) {
    case "gpu_idle":
      return `GPU under ${a.thresholdPercent}% for ${a.minutes} min`;
    case "disk_full":
      return `disk at ${a.thresholdPercent}% or more`;
    case "gpu_memory":
      return `GPU memory at ${a.thresholdPercent}% or more`;
    case "server_stopped":
      return "stopped, failed or paused (not by your team)";
    case "spend_today":
      return `spend today reaches $${a.amountUsd}`;
    default:
      return a.kind;
  }
}

/** @param {any[]} alerts */
const table = (alerts) =>
  alerts.length === 0
    ? "No alerts."
    : renderTable(
        ["ID", "WHEN", "SERVER", "ON", "STATE"],
        alerts.map((a) => [
          a.id,
          condition(a),
          a.serverId ?? "all",
          a.enabled ? "yes" : "no",
          a.state,
        ])
      );

/** @returns {Command[]} */
export function alertCommands() {
  return [
    {
      name: "alerts",
      summary:
        "Notify-only alerts: GPU idle, disk or GPU memory full, server stopped, spend today",
      usage: [
        "apidly alerts [--server ID]",
        "apidly alerts idle SERVER_ID|all   (one click: tell me when it is idle for 30 minutes)",
        "apidly alerts add KIND [--server ID] [--percent N] [--minutes N] [--amount USD]",
        "apidly alerts set ID [--percent N] [--minutes N] [--amount USD] [--enabled on|off]",
        "apidly alerts rm ID [--yes]",
      ],
      subcommands: ["idle", "add", "set", "rm"],
      options: {
        server: {
          type: "string",
          description: "One server (default: every server of the organization)",
        },
        percent: {
          type: "string",
          description:
            "gpu_idle: under this (1-50); disk_full, gpu_memory: at or above (50-99)",
        },
        minutes: {
          type: "string",
          description: "gpu_idle: 10, 15, 30, 60, 120, 240, 480, 720 or 1440",
        },
        amount: { type: "string", description: "spend_today: US dollars" },
        enabled: { type: "string", description: "on or off" },
        yes: { type: "boolean", short: "y", description: "Do not ask" },
      },
      async run(ctx, { values, positionals }) {
        const [sub, arg] = positionals;
        const client = api(ctx);
        /** @param {Record<string, unknown>} body */
        const levels = (body) => {
          const percent = intFlag(values, "percent", 1, 99);
          const minutes = intFlag(values, "minutes", 10, 1440);
          if (percent !== undefined) {
            body.thresholdPercent = percent;
          }
          if (minutes !== undefined) {
            body.minutes = minutes;
          }
          if (values.amount !== undefined) {
            body.amountCents = dollarsToCents(values.amount, "--amount");
          }
          return body;
        };
        if (sub === "idle") {
          need(positionals, 2, "server ID or all");
          noExtra(positionals, 2);
          const body = /** @type {Record<string, unknown>} */ ({
            kind: "gpu_idle",
            thresholdPercent: 5,
            minutes: 30,
          });
          if (arg !== "all") {
            body.serverId = arg;
          }
          const { alert } = await client.createAlert(body);
          return emit(
            ctx,
            { alert },
            () =>
              `Alert ${alert.id}: one email when ${arg === "all" ? "any server" : arg} is idle for 30 minutes. Nothing is stopped.`
          );
        }
        if (sub === "add") {
          need(positionals, 2, `kind (${KINDS.join(", ")})`);
          noExtra(positionals, 2);
          const body = levels({ kind: arg });
          if (values.server) {
            body.serverId = values.server;
          }
          const { alert } = await client.createAlert(body);
          return emit(
            ctx,
            { alert },
            () => `Alert ${alert.id} added: ${condition(alert)}.`
          );
        }
        if (sub === "set") {
          need(positionals, 2, "alert ID");
          noExtra(positionals, 2);
          const body = levels({});
          if (values.enabled !== undefined) {
            body.enabled = onOff(values.enabled, "--enabled");
          }
          const { alert } = await client.updateAlert(
            /** @type {string} */ (arg),
            body
          );
          return emit(ctx, { alert }, () => table([alert]));
        }
        if (sub === "rm") {
          need(positionals, 2, "alert ID");
          noExtra(positionals, 2);
          await confirm(ctx, values, `Delete alert ${arg}?`);
          const res = await client.deleteAlert(/** @type {string} */ (arg));
          return emit(ctx, res, () => `Deleted alert ${arg}.`);
        }
        if (sub !== undefined) {
          if (sub.startsWith("alr_")) {
            noExtra(positionals, 1);
            const { alert } = await client.getAlert(sub);
            return emit(ctx, { alert }, () => table([alert]));
          }
          unknownSub("alerts", sub);
        }
        const { alerts } = await client.listAlerts(
          values.server ? { serverId: values.server } : {}
        );
        return emit(ctx, { alerts }, () => table(alerts));
      },
    },
  ];
}
