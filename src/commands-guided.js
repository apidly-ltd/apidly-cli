import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createClient } from "./client.js";
import { noKeyLimitNote } from "./commands-limits.js";
import {
  configPath,
  DEFAULT_PROFILE,
  loadConfig,
  saveConfig,
  withProfile,
} from "./config.js";
import { ApiError, CliError, NO_CAPACITY, UsageError } from "./errors.js";
import {
  addUsd,
  balanceMoney,
  localTime,
  money,
  rate,
  renderKv,
  renderTable,
  runway,
  timesUsd,
  toMicros,
} from "./format.js";
import {
  api,
  assertKeyMay,
  confirm,
  emit,
  expandHome,
  idempotencyKey,
  loginPairs,
  noExtra,
  requestTimeoutMs,
  shellQuote,
  toNumber,
  tryInsteadLines,
  usdToMicros,
  waitState,
  waitStep,
} from "./helpers.js";
import { atShownPrice, EXPECTED_PRICE } from "./price-guard.js";

/** @typedef {import("./helpers.js").Ctx} Ctx */
/** @typedef {import("./helpers.js").Command} Command */

/**
 * Goals `apidly up` accepts. Names only, for help and completion: the API (`GET /quickstart`) owns the template and plan
 * rules and answers 400 for a goal it does not know.
 */
export const UP_GOALS = [
  "chat",
  "images",
  "notebook",
  "train",
  "api",
  "transcribe",
  "server",
];

/** Where people create an API key in the console. @param {Ctx} ctx */
const keysUrl = (ctx) => `${ctx.apiUrl}/console/api-keys`;

/** Usual places of an SSH public key, most modern first. */
const DEFAULT_PUBLIC_KEYS = ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"];

/** @param {Ctx} ctx @param {string | undefined} given @returns {Promise<{ path: string, text: string } | null>} */
async function findPublicKey(ctx, given) {
  const home = ctx.env.HOME || homedir();
  const candidates = given
    ? [expandHome(ctx, given)]
    : DEFAULT_PUBLIC_KEYS.map((f) => join(home, ".ssh", f));
  for (const path of candidates) {
    try {
      const text = (await readFile(path, "utf8")).trim();
      if (text) {
        return { path, text };
      }
    } catch {
      if (given) {
        throw new CliError(`Could not read ${given}.`);
      }
    }
  }
  return null;
}

/** The cheapest plan that is not unavailable, or null. @param {ReturnType<typeof api>} client */
async function cheapestInStock(client) {
  const { items } = await client.plans({ limit: 50 }, { sort: "price" });
  return (
    items.find((/** @type {any} */ p) => p.availability !== "unavailable") ??
    null
  );
}

/** "1h 05m", "12m 30s". @param {number} sec */
const duration = (sec) => {
  const s = Math.max(0, Math.round(sec));
  if (s >= 3600) {
    return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  }
  return s >= 60
    ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`
    : `${s}s`;
};

/**
 * The STATUS cell of `apidly status`: the state, and while a running server's app is still finishing setup, the API's
 * progress text with its elapsed form ("running, finishing setup: downloading the model, 3 of about 10 min").
 * @param {any} s
 */
export function statusCell(s) {
  const p = s.startProgress;
  return s.status === "running" &&
    p?.stage === "finishing_setup" &&
    typeof p.message === "string"
    ? `running, ${p.message.charAt(0).toLowerCase()}${p.message.slice(1)}`
    : String(s.status);
}

/**
 * "2h", "90m", "1d", "45s" to milliseconds.
 * @param {string} v @param {string} flag
 */
export function parseAge(v, flag = "--older-than") {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i.exec(String(v).trim());
  if (!m) {
    throw new UsageError(
      `${flag} needs a duration like 30m, 2h or 1d, got "${v}".`
    );
  }
  const unit = /** @type {string} */ (m[2]).toLowerCase();
  const factor = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[
    /** @type {"s"|"m"|"h"|"d"} */ (unit)
  ];
  return Number(m[1]) * factor;
}

/**
 * When the time rules stop a running server next (ms), or null: "after N hours" counts from the run's start, "at" is a
 * fixed time. Display only; the platform's own timer does the stopping.
 * @param {any} rules @param {any} server @param {number} now
 */
export function nextStop(rules, server, now) {
  const since = server.startedAt ? Date.parse(server.startedAt) : Number.NaN;
  /** @type {number[]} */
  const times = [];
  if (rules?.maxRuntimeHours && !Number.isNaN(since)) {
    times.push(since + Math.round(rules.maxRuntimeHours * 3_600_000));
  }
  if (rules?.stopAt) {
    const at = Date.parse(rules.stopAt);
    if (!Number.isNaN(at) && at > now - 600_000) {
      times.push(at);
    }
  }
  return times.length ? Math.min(...times) : null;
}

/**
 * When the platform will stop a running server next (ms), or null, from a `GET /servers/{id}/automation` answer: the
 * server's own `nextStopAt` (it also counts the weekly schedule), or, from an older server that does not send it,
 * worked out from the rules with `nextStop`.
 * @param {any} auto @param {any} server @param {number} now
 */
export function autoStopOf(auto, server, now) {
  if (auto && "nextStopAt" in auto) {
    const at = auto.nextStopAt ? Date.parse(auto.nextStopAt) : Number.NaN;
    return Number.isNaN(at) ? null : at;
  }
  return nextStop(auto?.rules, server, now);
}

/**
 * When the weekly schedule will start a stopped server next (ms), or null, from a `GET /servers/{id}/automation`
 * answer's `nextStartAt` (an older server that does not send it: null, never guessed from the rules).
 * @param {any} auto
 */
export function autoStartOf(auto) {
  const at = auto?.nextStartAt ? Date.parse(auto.nextStartAt) : Number.NaN;
  return Number.isNaN(at) ? null : at;
}

/**
 * A plan's price per running hour with its smallest disk, compute and disk together (the figure the console quotes).
 * @param {any} p plan from `GET /plans`
 */
const planAllIn = (p) =>
  addUsd(
    p.hourlyPriceUsd,
    timesUsd(p.storageHourlyUsdPerGb ?? "0", Number(p.diskGb ?? 0))
  );

/** Statuses in which a server pays compute as well as disk (the same as `Spending`). */
const RUNNING = new Set(["running", "restarting"]);

/** Statuses `stop --all` acts on. */
const STOPPABLE = new Set(["running", "starting", "restarting"]);

/**
 * The servers `stop --all` / `destroy --all` would touch (optionally only those created before `--older-than`), and the
 * confirmation text that lists them with what keeps costing money.
 * @param {Ctx} ctx @param {Record<string, any>} values @param {"stop" | "destroy"} action
 */
export async function serversForAll(ctx, values, action) {
  const age =
    values["older-than"] === undefined ? null : parseAge(values["older-than"]);
  const { items } = await api(ctx).servers({});
  const now = Date.now();
  const picked = items.filter(
    (/** @type {any} */ s) =>
      (action === "stop"
        ? STOPPABLE.has(s.status)
        : s.status !== "destroyed") &&
      (age === null || now - Date.parse(s.createdAt) >= age)
  );
  const rows = picked.map((/** @type {any} */ s) => [
    s.id,
    s.label,
    s.status,
    `${s.gpuCount}x ${s.gpuModel}`,
    `${rate(s.hourlyPriceUsd)}/h`,
    `${rate(s.storageHourlyUsd)}/h`,
  ]);
  const diskPerHour = picked.reduce(
    (/** @type {number} */ sum, /** @type {any} */ s) =>
      sum + Number(s.storageHourlyUsd ?? 0),
    0
  );
  const lines = [
    renderTable(["ID", "LABEL", "STATUS", "GPU", "RUNNING", "DISK"], rows),
    "",
    action === "stop"
      ? `Stopping ends the running price. The disks are kept and still cost about ${rate(diskPerHour.toFixed(6))} per hour in total until you destroy the servers (\`apidly destroy --all\`).`
      : "Destroying deletes each server and its disk for good. Nothing more is charged for them afterwards.",
  ];
  return { servers: picked, summary: lines.join("\n") };
}

/**
 * Run `stop` or `destroy` on every matching server after a confirmation that lists them.
 * @param {Ctx} ctx @param {Record<string, any>} values @param {"stop" | "destroy"} action
 * @param {(ids: string[]) => Promise<void>} each
 */
export async function runForAll(ctx, values, action, each) {
  const { servers, summary } = await serversForAll(ctx, values, action);
  if (servers.length === 0) {
    emit(ctx, { servers: [], failed: [] }, () =>
      action === "stop"
        ? "No running servers match. Nothing was changed."
        : "No servers match. Nothing was changed."
    );
    return;
  }
  if (!values.yes) {
    if (!ctx.interactive) {
      throw new UsageError(
        `Not a terminal. Pass --yes to ${action} ${servers.length} server${servers.length === 1 ? "" : "s"} without asking.`
      );
    }
    await (action === "destroy"
      ? assertKeyMay(ctx, "servers.destroy", "delete servers")
      : assertKeyMay(ctx, "servers.manage", "stop servers"));
    ctx.err(summary);
    if (action === "destroy") {
      const typed = await ctx.ask(
        `Type the number ${servers.length} to destroy these servers: `
      );
      if (typed !== String(servers.length)) {
        throw new CliError("Cancelled. Nothing was touched.");
      }
    } else {
      await confirm(
        ctx,
        values,
        `Stop ${servers.length} server${servers.length === 1 ? "" : "s"}?`
      );
    }
  }
  await each(servers.map((/** @type {any} */ s) => s.id));
}

/** Address lines to open the app of a running server. @param {any} s */
export function openLines(s) {
  /** @type {[string, unknown][]} */
  const pairs = [];
  const app =
    s.connection?.appUrl ??
    s.connection?.ports?.find((/** @type {any} */ p) => p.gatewayUrl)
      ?.gatewayUrl;
  if (app) {
    pairs.push(["Open", app]);
  }
  pairs.push(...loginPairs(s.connection?.login));
  if (s.connection?.accessRestricted) {
    pairs.push(["Sign-in", "Ask an admin for access"]);
  }
  if (s.connection?.ssh?.command) {
    pairs.push([
      "SSH",
      `apidly ssh ${s.id}  (or: ${s.connection.ssh.command})`,
    ]);
  }
  return pairs;
}

/** Thrown when Ctrl-C ends the wait: the server is left as it is. Exit code 130, like any interrupted command. */
class Interrupted extends CliError {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.exitCode = 130;
  }
}

/**
 * Wait until the server runs, with one progress line. Ctrl-C stops the waiting only.
 * @param {Ctx} ctx @param {string} serverId @param {number} timeoutSec @param {string} leftRunning text for Ctrl-C
 */
export async function waitRunning(ctx, serverId, timeoutSec, leftRunning) {
  const client = api(ctx);
  /** @type {(v: "int") => void} */
  let interrupt = () => {};
  const interrupted = /** @type {Promise<"int">} */ (
    new Promise((r) => {
      interrupt = r;
    })
  );
  const off = ctx.onInterrupt(() => interrupt("int"));
  const spinner = ctx.tty && ctx.output === "table" && !ctx.quiet;
  const started = Date.now();
  let waited = 0;
  let last = "";
  const clear = () => spinner && process.stderr.write("\r\x1b[K");
  try {
    while (true) {
      const got = await Promise.race([client.server(serverId), interrupted]);
      if (got === "int") {
        clear();
        throw new Interrupted(leftRunning);
      }
      const server = /** @type {any} */ (got).server;
      // Running and usable: a server whose app is still finishing setup (its model downloading) is waited for too.
      if (
        server.status === "running" &&
        server.startProgress?.stage !== "finishing_setup"
      ) {
        clear();
        if (server.setupState === "unconfirmed" && ctx.output === "table") {
          ctx.err(
            `${server.id}: running, but its app did not confirm that setup finished; it may still be downloading its model.`
          );
        }
        return server;
      }
      if (
        ["error", "destroyed", "suspended", "interrupted"].includes(
          server.status
        )
      ) {
        clear();
        throw new CliError(
          [
            `Server ${server.id} is ${server.status}${server.statusMessage ? ` (${server.statusMessage})` : ""}; it will not start.`,
            `See what happened: apidly servers events ${server.id}`,
            `Remove it so its disk stops costing money: apidly destroy ${server.id}`,
          ].join("\n")
        );
      }
      if (waited >= timeoutSec) {
        clear();
        throw new CliError(
          `Still ${server.status} after ${duration(waited)}. The server keeps starting; check it with \`apidly status\`, or stop it with \`apidly stop ${server.id}\`.`
        );
      }
      const elapsed = duration((Date.now() - started) / 1000 || waited);
      // "finishing setup" while the app downloads its model (billed already: the server runs).
      const state =
        server.startProgress?.stage === "finishing_setup"
          ? `running, ${String(server.startProgress.message).toLowerCase()}`
          : waitState(server);
      if (spinner) {
        process.stderr.write(
          `\r\x1b[K${server.id}: ${state}, ${elapsed} so far (Ctrl-C stops waiting, not the server)`
        );
      } else if (
        waitStep(state) !== last &&
        ctx.output === "table" &&
        !ctx.quiet
      ) {
        ctx.err(`${server.id}: ${waitStep(state)}`);
      }
      last = waitStep(state);
      const slept = await Promise.race([
        ctx.sleep(3000).then(() => "ok"),
        interrupted,
      ]);
      if (slept === "int") {
        clear();
        throw new Interrupted(leftRunning);
      }
      waited += 3;
    }
  } finally {
    off();
  }
}

/** The docs page about reviewed requests (the API's `review.docs`). */
export const REVIEW_DOCS =
  "https://apidly.com/docs/why-was-my-request-reviewed";

/**
 * What a request that waits for Apidly's review means (not an approval inside the customer's organization). `review`: the
 * API answer's `review`; its `waitHint.message` (only when every missing step is the person's own, such as verifying the
 * e-mail or adding money) says what starts the server without anyone approving it. Older APIs send none.
 * @param {string | undefined} id
 * @param {any} [review]
 */
/**
 * The `apidly topup` command for a wait hint's amount (micros, a decimal string), rounded up to whole cents, since the
 * command needs AMOUNT and `--accept-terms`. Null when there is no usable amount.
 * @param {unknown} micros
 */
const topUpLine = (micros) => {
  if (typeof micros !== "string" || !/^[0-9]{1,18}$/.test(micros)) {
    return null;
  }
  const cents = (BigInt(micros) + 9999n) / 10_000n;
  if (cents < 1n) {
    return null;
  }
  const usd = `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
  return [`Add money with \`apidly topup ${usd} --accept-terms\`.`];
};

/**
 * @param {string} id
 * @param {any} [review]
 */
export const reviewLines = (id, review) => {
  const hint =
    typeof review?.waitHint?.message === "string" &&
    review.waitHint.message.trim()
      ? review.waitHint.message.trim()
      : null;
  return [
    `Request ${id} is being reviewed before the server starts. This usually takes up to one business day; we e-mail you when it is decided. No server exists and nothing is charged until it runs.`,
    ...(hint ? [hint, ...(topUpLine(review.waitHint.topUpMicros) ?? [])] : []),
    "Meanwhile you can set spending limits (`apidly limits`), read the docs or prepare a launch file.",
    `Check with \`apidly status\`, or cancel it with \`apidly deployments cancel ${id}\`.`,
    `Docs: ${REVIEW_DOCS}`,
  ];
};

/** The error for `apidly up` without a goal where nothing can be asked (stdin is not a terminal). */
const NO_GOAL = [
  `Say what the server is for: apidly up ${UP_GOALS.join("|")}.`,
  "Examples:",
  "  apidly up chat --hours 2          a private chat page in your browser",
  "  apidly up notebook --budget 0.50  a Jupyter notebook, at most $0.50 per running hour",
  "  apidly up images --yes            an image workspace, without the question",
].join("\n");

/**
 * `apidly up` without a goal on a terminal: a numbered menu of the goals from `GET /quickstart` (titles and the all-in
 * price per running hour of what each would start), answered by number or name. Not a terminal: the usage error.
 * @param {Ctx} ctx @returns {Promise<string>}
 */
async function pickGoal(ctx) {
  if (!ctx.interactive) {
    throw new UsageError(NO_GOAL);
  }
  /** @type {{ id: string, title?: string, status?: string, fromHourlyUsd?: string | null }[]} */
  let options = [];
  try {
    const menu = await api(ctx).quickstart(/** @type {any} */ (undefined));
    options = Array.isArray(menu.goalOptions)
      ? menu.goalOptions
      : (menu.goals ?? []).map((/** @type {string} */ id) => ({ id }));
  } catch {
    options = [];
  }
  if (options.length === 0) {
    options = UP_GOALS.map((id) => ({ id }));
  }
  const lines = options.map((o, i) => {
    const price =
      o.status === "ok" && o.fromHourlyUsd
        ? `  from ${rate(o.fromHourlyUsd)} per running hour, disk included`
        : o.status && o.status !== "ok"
          ? "  nothing available right now"
          : "";
    return `  ${String(i + 1).padStart(2)}) ${o.id.padEnd(10)} ${o.title ?? ""}${price}`;
  });
  ctx.err(["What is the server for?", ...lines].join("\n"));
  const a = (await ctx.ask(`Pick 1-${options.length} or a name: `))
    .trim()
    .toLowerCase();
  const n = Number(a);
  const chosen =
    Number.isInteger(n) && n >= 1 && n <= options.length
      ? options[n - 1]
      : options.find((o) => o.id === a);
  if (!chosen) {
    throw new UsageError(
      a ? `"${a}" is not one of the choices. Nothing was started.` : NO_GOAL
    );
  }
  return chosen.id;
}

/** @returns {Command[]} */
export function guidedCommands() {
  return [
    {
      name: "init",
      summary:
        "First run: save an API key, add your SSH key, see balance and prices",
      usage: [
        "apidly init [--key KEY] [--ssh-key-file FILE.pub | --skip-ssh-key] [--upload-ssh-key]",
      ],
      anonymous: true,
      options: {
        key: {
          type: "string",
          description:
            "API key (asked on a terminal; required when stdin is not a terminal unless APIDLY_API_KEY is set)",
        },
        "ssh-key-file": {
          type: "string",
          description:
            "SSH public key to offer (default ~/.ssh/id_ed25519.pub, id_ecdsa.pub or id_rsa.pub)",
        },
        "upload-ssh-key": {
          type: "boolean",
          description:
            "Upload the SSH public key without asking when none is registered",
        },
        "skip-ssh-key": {
          type: "boolean",
          description: "Do not offer to upload an SSH key",
        },
      },
      async run(ctx, { values, positionals }) {
        noExtra(positionals, 0);
        const table = ctx.output === "table";
        const say = (/** @type {string} */ s) => table && ctx.err(s);
        say(
          [
            "Welcome to Apidly. This saves an API key on this computer so the other commands work.",
            `Create a key in the console: ${keysUrl(ctx)} (API keys, then "Create key"). It is shown once.`,
            "",
          ].join("\n")
        );
        let key = values.key || ctx.env.APIDLY_API_KEY || "";
        if (!key) {
          if (!ctx.interactive) {
            throw new CliError(
              `No API key. stdin is not a terminal, so nothing is asked: pass --key KEY or set APIDLY_API_KEY. Create a key at ${keysUrl(ctx)}.`
            );
          }
          key = await ctx.ask("Paste your API key (input hidden): ", {
            secret: true,
          });
        }
        if (!key) {
          throw new CliError(
            `No key given. Create one at ${keysUrl(ctx)}, then run \`apidly init\` again.`
          );
        }
        const client = createClient({
          apiUrl: ctx.apiUrl,
          apiKey: key,
          fetch: ctx.fetch,
          sleep: ctx.sleep,
          timeoutMs: requestTimeoutMs(ctx.env),
        });
        /** @type {any} */
        let me;
        try {
          me = await client.me();
        } catch (e) {
          if (e instanceof ApiError && e.status === 401) {
            e.hints.push(
              `That key was not accepted, so nothing was saved. Copy it again from ${keysUrl(ctx)}, or create a new one.`
            );
          }
          throw e;
        }
        const prev = await loadConfig(ctx.env);
        await saveConfig(
          withProfile(prev, ctx.profile ?? DEFAULT_PROFILE, {
            apiKey: key,
            apiUrl: ctx.apiUrl,
          }),
          ctx.env
        );
        say(
          `Signed in to ${me.org.name} (${me.org.slug}). Key saved to ${configPath(ctx.env)} (readable only by you).`
        );
        const limitNote = noKeyLimitNote(me, keysUrl(ctx));
        if (limitNote) {
          say(limitNote);
        }

        /** @type {{ status: string, id?: string, name?: string, path?: string }} */
        let ssh = { status: "skipped" };
        if (!values["skip-ssh-key"]) {
          const { items: keys } = await client.sshKeys({});
          if (keys.length > 0) {
            ssh = { status: "registered", id: keys[0].id, name: keys[0].name };
            say(
              `SSH: ${keys.length} key${keys.length === 1 ? "" : "s"} already registered (${keys.map((/** @type {any} */ k) => k.name).join(", ")}).`
            );
          } else {
            const found = await findPublicKey(ctx, values["ssh-key-file"]);
            if (found) {
              let upload = Boolean(values["upload-ssh-key"]);
              if (!upload && ctx.interactive) {
                const a = (
                  await ctx.ask(
                    `No SSH key is registered. Upload ${found.path}? (needed for SSH access, not for browser apps) [Y/n] `
                  )
                ).toLowerCase();
                upload = a === "" || a === "y" || a === "yes";
              }
              if (upload) {
                const name =
                  found.text.split(/\s+/)[2] ||
                  found.path.split(/[\\/]/).pop() ||
                  "my-key";
                const { key: added } = await client.addSshKey({
                  name: name.slice(0, 60),
                  publicKey: found.text,
                });
                ssh = {
                  status: "uploaded",
                  id: added.id,
                  name: added.name,
                  path: found.path,
                };
                say(`SSH: uploaded ${found.path} as "${added.name}".`);
              } else {
                ssh = { status: "not_uploaded", path: found.path };
                say(
                  `SSH: not uploaded. Later: apidly ssh-keys add ${shellQuote(found.path)}${ctx.interactive ? "" : " (or run init again with --upload-ssh-key)"}`
                );
              }
            } else {
              ssh = { status: "none_found" };
              say(
                "SSH: no key registered and none found in ~/.ssh. Servers you open in the browser do not need one. For SSH access, run `ssh-keygen -t ed25519`, then `apidly ssh-keys add ~/.ssh/id_ed25519.pub`."
              );
            }
          }
        }
        let cheapest = null;
        try {
          cheapest = await cheapestInStock(client);
        } catch {
          cheapest = null;
        }
        const b = me.balance;
        emit(
          ctx,
          {
            ok: true,
            org: me.org,
            configPath: configPath(ctx.env),
            balance: b ?? null,
            sshKey: ssh,
            cheapestPlan: cheapest,
          },
          () =>
            [
              renderKv([
                ["Organization", `${me.org.name} (${me.org.slug})`],
                ["Balance", b ? balanceMoney(b.balanceUsd) : "-"],
                ...(b && Number(b.balanceUsd) <= 0
                  ? /** @type {[string, unknown][]} */ ([
                      ["Add credit", `${ctx.apiUrl}/console/billing`],
                    ])
                  : []),
                [
                  "Cheapest GPU now",
                  cheapest
                    ? `${cheapest.gpuCount}x ${cheapest.gpuModel} at ${rate(planAllIn(cheapest))}/h with its smallest disk${cheapest.diskGb ? ` (${cheapest.diskGb} GB)` : ""}, compute and disk (${cheapest.slug})`
                    : "nothing available right now",
                ],
              ]),
              "",
              "Next:",
              "  apidly up chat        start a chat server (also: images, notebook, train, api)",
              "  apidly status         balance, running servers and what they cost",
            ].join("\n")
        );
      },
    },
    {
      name: "up",
      summary:
        "One command from a goal to a running server (chat, images, notebook, train, api)",
      usage: [
        "apidly up chat|images|notebook|train|api|transcribe|server [--budget USD_PER_HOUR] [--hours H] [--yes]",
        "  [--no-auto-stop] [--ssh-key ID] [--label L] [--detach] [--timeout SECONDS]",
      ],
      subcommands: UP_GOALS,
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
        "ssh-key": {
          type: "string",
          multiple: true,
          description:
            "SSH key id for templates used over SSH (default: your only key)",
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
        const goal = positionals[0] ?? (await pickGoal(ctx));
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
        let autoStop = !values["no-auto-stop"];
        const client = api(ctx);
        const q = await client
          .quickstart(goal, { maxHourlyUsd: values.budget, hours })
          .catch((/** @type {unknown} */ e) => {
            if (e instanceof ApiError && e.status === 400) {
              e.hints.push(`Goals: ${UP_GOALS.join(", ")}.`);
            }
            throw e;
          });
        if (q.status === "no_template") {
          throw new CliError(
            `No template for "${goal}" is in the catalogue right now. Nothing was started. See \`apidly templates\`.`
          );
        }
        if (q.status === "no_capacity" || !q.plan) {
          throw new CliError(
            `No server that can run ${q.template?.name ?? goal} is in stock right now. Nothing was started or charged. Try again in a few minutes, or see \`apidly plans --sort price\`.`,
            NO_CAPACITY
          );
        }
        const plan = q.plan;
        const template = q.template;
        // The organization's launch defaults (`apidly org defaults`) fill what the flags leave out.
        const defaults = q.defaults ?? null;
        let stopHours = hours;
        if (
          values.hours === undefined &&
          typeof defaults?.autoStopHours === "number"
        ) {
          if (defaults.autoStopHours === 0) {
            autoStop = false;
          } else {
            stopHours = defaults.autoStopHours;
          }
        }
        /** @type {string[]} */
        let sshKeyIds = values["ssh-key"] ?? [];
        if (sshKeyIds.length === 0 && defaults?.sshKeyIds?.length) {
          sshKeyIds = defaults.sshKeyIds;
        }
        if (sshKeyIds.length === 0 && template.launchMode === "ssh") {
          const { items: keys } = await client.sshKeys({});
          if (keys.length === 1) {
            sshKeyIds = [keys[0].id];
          } else if (keys.length === 0) {
            throw new CliError(
              "This goal is used over SSH and you have no SSH key yet. Run `apidly init` (it offers to upload ~/.ssh/id_ed25519.pub), then try again."
            );
          } else {
            throw new CliError(
              "You have several SSH keys. Pass --ssh-key ID (see `apidly ssh-keys`)."
            );
          }
        }
        /** @type {any} */
        let balance = null;
        try {
          balance = (await client.balance()).balance;
        } catch {
          balance = null;
        }
        const lowBalance =
          balance &&
          q.totalUsd &&
          Number(balance.balanceUsd) < Number(q.totalUsd);
        const summary = renderKv([
          ["Goal", goal],
          ["App", `${template.name} (${template.slug})`],
          [
            "Server",
            `${plan.gpuCount}x ${plan.gpuModel}, ${plan.vramGb} GB GPU memory (${plan.slug})`,
          ],
          [
            "Price",
            `${rate(q.hourlyUsd)} per hour while running (disk ${q.diskGb} GB included)`,
          ],
          [
            "For your hours",
            `${money(q.totalUsd)} for ${hours} hour${hours === 1 ? "" : "s"}`,
          ],
          [
            "While stopped",
            `${rate(q.stoppedHourlyUsd)} per hour for the disk, until you destroy it`,
          ],
          [
            "Automatic stop",
            autoStop
              ? `after ${stopHours} hour${stopHours === 1 ? "" : "s"} of running (the disk is kept)`
              : "off: it runs until you stop it",
          ],
          ...(q.budget === "over"
            ? /** @type {[string, unknown][]} */ ([
                [
                  "Budget",
                  `nothing fits within $${values.budget}/h; this is the cheapest that fits`,
                ],
              ])
            : []),
          ...(balance
            ? /** @type {[string, unknown][]} */ ([
                [
                  "Balance",
                  `${balanceMoney(balance.balanceUsd)}${lowBalance ? " (less than the cost of your hours: add credit with `apidly topup 20 --accept-terms`)" : ""}`,
                ],
              ])
            : []),
        ]);
        if (ctx.output === "table" || (ctx.interactive && !values.yes)) {
          ctx.err(summary);
        }
        // `--budget` is a hard ceiling. When nothing fits under it, only an interactive confirmation may accept the
        // higher price: `--yes` or a non-interactive run must not silently launch over budget.
        if (q.budget === "over" && (values.yes || !ctx.interactive)) {
          throw new CliError(
            `Nothing fits within the --budget of $${values.budget}/h. The cheapest that fits is ${rate(q.hourlyUsd)}. Raise --budget to at least that, or drop --budget to accept the shown price.`
          );
        }
        await confirm(ctx, values, "Start this server?", "--yes", {
          permission: "servers.deploy",
          what: "start servers",
        });
        const retryArgs = [
          "--template",
          template.slug,
          "--disk",
          String(q.diskGb),
        ];
        const tryInstead = async (/** @type {any} */ alternatives) => {
          if (!alternatives?.length) {
            return [];
          }
          const { items: plans } = await client
            .plans({})
            .catch(() => ({ items: [] }));
          return tryInsteadLines(alternatives, plans, retryArgs);
        };
        const key = idempotencyKey(undefined);
        const { status, data } = await atShownPrice(
          ctx,
          values,
          {
            shownHourlyMicros: usdToMicros(q.hourlyUsd, "price"),
            shownMaxHourlyMicros: usdToMicros(q.hourlyUsd, "price"),
            ...(q.stoppedHourlyUsd
              ? {
                  shownStorageHourlyMicros: usdToMicros(
                    q.stoppedHourlyUsd,
                    "price"
                  ),
                }
              : {}),
          },
          (price) =>
            client.deploy(
              {
                ...price,
                planId: plan.id,
                templateId: template.id,
                label: String(values.label ?? `${goal}-${template.slug}`).slice(
                  0,
                  60
                ),
                diskGb: q.diskGb,
                sshKeyIds,
                env: {},
                tags: ["quick-start"],
                // Kept with the request when Apidly reviews it first, so the stop is not lost (older APIs ignore it).
                // An explicit `{}` when it is off, so the organization's default stop is not added by the API either.
                automation: autoStop ? { maxRuntimeHours: stopHours } : {},
              },
              key
            )
        ).catch(async (/** @type {unknown} */ e) => {
          if (e instanceof ApiError && e.code === "plan_unavailable") {
            e.hints.push(...(await tryInstead(e.alternatives)));
          }
          throw e;
        });
        if (data.deployment?.status === "failed") {
          throw new CliError(
            [
              `The launch failed (${data.deployment.reason ?? "no_capacity"}). No server was created and nothing is charged.`,
              ...(await tryInstead(data.deployment.alternatives)),
              `Or try again in a few minutes: apidly up ${goal}`,
            ].join("\n"),
            NO_CAPACITY
          );
        }
        /** The API stored the stop with the request (or on the new server). */
        const stopSaved = autoStop && data.automation?.saved === true;
        if (
          status === 202 ||
          data.deployment?.status === "pending_approval" ||
          !data.server
        ) {
          emit(
            ctx,
            {
              goal,
              quickstart: q,
              deployment: data.deployment,
              server: null,
              autoStop: {
                set: stopSaved,
                hours: autoStop ? stopHours : null,
              },
            },
            () =>
              [
                ...reviewLines(data.deployment?.id, data.review),
                ...(stopSaved
                  ? [
                      `Automatic stop: saved with the request. Once the server runs, it stops by itself after ${stopHours} hour${stopHours === 1 ? "" : "s"} (the disk is kept).`,
                    ]
                  : autoStop
                    ? [
                        `The automatic stop could not be saved with the request. Once the server appears, set it: apidly automation set SERVER_ID --max-runtime-hours ${stopHours}`,
                      ]
                    : []),
              ].join("\n")
          );
          return;
        }
        let server = data.server;
        let stopSet = stopSaved;
        if (autoStop && !stopSet) {
          try {
            await client.setAutomation(server.id, {
              maxRuntimeHours: stopHours,
            });
            stopSet = true;
          } catch {
            ctx.err(
              `Warning: the automatic stop could not be set. The server runs until you stop it. Set it with: apidly automation set ${server.id} --max-runtime-hours ${stopHours}`
            );
          }
        }
        if (!values.detach) {
          const left = [
            `Stopped waiting. Server ${server.id} keeps starting and costs ${rate(q.hourlyUsd)} per hour once it runs${stopSet ? `; it stops by itself after ${stopHours} hours` : ""}.`,
            `Stop it now: apidly stop ${server.id}`,
            "Check on it: apidly status",
          ].join("\n");
          if (ctx.output === "table") {
            ctx.err(
              `Starting ${server.id}. The first start downloads the app and can take a few minutes.`
            );
          }
          server = await waitRunning(ctx, server.id, timeout, left);
        }
        const running = server.status === "running";
        emit(
          ctx,
          {
            goal,
            quickstart: q,
            deployment: data.deployment ?? null,
            server,
            autoStop: { set: stopSet, hours: stopSet ? stopHours : null },
          },
          () =>
            [
              running
                ? `Server ${server.id} is running.`
                : `Server ${server.id} is starting (${server.status}). Follow it with \`apidly status\`.`,
              ...(running ? [renderKv(openLines(server))] : []),
              stopSet
                ? `It stops by itself after ${stopHours} hour${stopHours === 1 ? "" : "s"} of running. Stop now: apidly stop ${server.id}`
                : `It runs until you stop it: apidly stop ${server.id}`,
              `Delete it and its disk when done: apidly destroy ${server.id}`,
            ].join("\n")
        );
      },
    },
    {
      name: "status",
      summary:
        "One screen: balance and runway, running servers and their cost, anything that needs you",
      usage: ["apidly status"],
      async run(ctx, { positionals }) {
        noExtra(positionals, 0);
        const client = api(ctx);
        const now = Date.now();
        const [me, { items: servers }, deps] = await Promise.all([
          client.me(),
          client.servers({}),
          client
            .deployments({ status: "failed" }, { limit: 5 })
            .catch(() => ({ items: [] })),
        ]);
        const live = servers.filter(
          (/** @type {any} */ s) => s.status !== "destroyed"
        );
        const rows = await Promise.all(
          live.map(async (/** @type {any} */ s) => {
            const [cost, auto] = await Promise.all([
              client
                .serverCost(s.id)
                .then((r) => r.billing)
                .catch(() => null),
              s.status === "running" || s.status === "stopped"
                ? client.automation(s.id).catch(() => null)
                : Promise.resolve(null),
            ]);
            const at = s.status === "running" ? autoStopOf(auto, s, now) : null;
            const startAt = s.status === "stopped" ? autoStartOf(auto) : null;
            return {
              server: s,
              // What it costs per hour right now: compute and disk while it runs, nothing while provisioning (not
              // billed until it runs), the disk alone otherwise.
              hourlyNowUsd: RUNNING.has(s.status)
                ? addUsd(s.hourlyPriceUsd, s.storageHourlyUsd)
                : s.status === "provisioning"
                  ? addUsd()
                  : addUsd(s.storageHourlyUsd),
              // Provisioning only: what it will cost per hour once it runs, compute and disk (null otherwise).
              onceRunningUsd:
                s.status === "provisioning"
                  ? addUsd(s.hourlyPriceUsd, s.storageHourlyUsd)
                  : null,
              costSoFarUsd: cost?.totalUsd ?? null,
              autoStopAt: at === null ? null : new Date(at).toISOString(),
              // When the weekly schedule starts a stopped server again (null = nothing will).
              autoStartAt:
                startAt === null ? null : new Date(startAt).toISOString(),
            };
          })
        );
        /** @type {{ kind: string, message: string, tryInstead?: string[] }[]} */
        const attention = [];
        const b = me.balance;
        if (
          b &&
          (b.state !== "ok" || (b.runwayHours !== null && b.runwayHours < 24))
        ) {
          attention.push({
            kind: "low_balance",
            message:
              b.runwayHours === null || b.runwayHours === undefined
                ? `Balance is low (${balanceMoney(b.balanceUsd)}). Nothing is costing money right now, but a new server needs credit for at least its first hour. Add credit: apidly topup 20 --accept-terms, or ${ctx.apiUrl}/console/billing`
                : `Balance is low (${balanceMoney(b.balanceUsd)}, about ${runway(b.runwayHours)} left at the current ${rate(b.burnPerHourUsd)} per hour). Add credit: apidly topup 20 --accept-terms, or ${ctx.apiUrl}/console/billing`,
          });
        }
        for (const r of rows) {
          const s = r.server;
          if (["error", "suspended", "interrupted"].includes(s.status)) {
            attention.push({
              kind: "server_problem",
              message: `${s.id} is ${s.status}${s.statusMessage ? ` (${s.statusMessage})` : ""}. ${s.status === "interrupted" ? `Start it again: apidly start ${s.id}` : `See why: apidly servers events ${s.id}`}`,
            });
          }
          if (s.status === "running" && !r.autoStopAt) {
            attention.push({
              kind: "no_auto_stop",
              message: `${s.id} has no automatic stop and costs ${rate(r.hourlyNowUsd)} per hour (compute and disk) until you stop it: apidly automation set ${s.id} --max-runtime-hours 2`,
            });
          }
          // A server that is not running still pays for its disk until it is destroyed: easy to forget after `stop`.
          if (
            !(
              RUNNING.has(s.status) ||
              ["provisioning", "starting"].includes(s.status)
            ) &&
            (toMicros(s.storageHourlyUsd) ?? 0n) > 0n
          ) {
            attention.push({
              kind: "stopped_disk_billing",
              message: `${s.id} (${s.label}) is ${s.status}, but its disk still costs ${rate(s.storageHourlyUsd)} per hour (${money(timesUsd(s.storageHourlyUsd, 24))} a day) until you destroy it. If you no longer need its files: apidly destroy ${s.id}`,
            });
          }
        }
        const recentFailed = deps.items.filter(
          (/** @type {any} */ d) =>
            d.status === "failed" && now - Date.parse(d.createdAt) < 86_400_000
        );
        if (recentFailed.length) {
          const [{ items: plans }, { items: tpls }] = await Promise.all([
            client.plans({}).catch(() => ({ items: [] })),
            client.templates({}).catch(() => ({ items: [] })),
          ]);
          for (const d of recentFailed) {
            const t = tpls.find(
              (/** @type {any} */ x) => x.id === d.templateId
            );
            attention.push({
              kind: "launch_failed",
              // A start that crashed ran and was billed until the error was found: the API's sentence states the
              // ledger amount (or the refund), so "nothing was charged" is said only for a launch that never ran.
              message:
                d.reason === "start_crashed" && d.statusMessage
                  ? `Launch ${d.id} (${d.label}) failed (start_crashed). ${d.statusMessage}`
                  : `Launch ${d.id} (${d.label}) failed (${d.reason ?? "no_capacity"}). Nothing was charged.`,
              tryInstead: tryInsteadLines(d.alternatives, plans, [
                "--template",
                t?.slug ?? d.templateId,
                "--disk",
                String(d.diskGb),
              ]),
            });
          }
        }
        emit(
          ctx,
          {
            balance: b ?? null,
            servers: rows,
            attention,
          },
          () => {
            const head = renderKv([
              ["Organization", me.org.name],
              ["Balance", b ? balanceMoney(b.balanceUsd) : "-"],
              [
                "Spending",
                b
                  ? `${rate(b.burnPerHourUsd)} per hour, compute and disk`
                  : "-",
              ],
              [
                "Runway",
                b
                  ? b.runwayHours === null || b.runwayHours === undefined
                    ? "nothing is costing money right now"
                    : runway(b.runwayHours)
                  : "-",
              ],
            ]);
            const table = rows.length
              ? renderTable(
                  [
                    "ID",
                    "LABEL",
                    "STATUS",
                    "GPU",
                    "COSTS NOW",
                    "COST SO FAR",
                    "AUTO-STOP",
                    "AUTO-START",
                  ],
                  rows.map((r) => [
                    r.server.id,
                    r.server.label,
                    statusCell(r.server),
                    `${r.server.gpuCount}x ${r.server.gpuModel}`,
                    r.onceRunningUsd === null
                      ? `${rate(r.hourlyNowUsd)}/h`
                      : `nothing yet, ${rate(r.onceRunningUsd)}/h once running`,
                    money(r.costSoFarUsd),
                    r.autoStopAt
                      ? localTime(r.autoStopAt, ctx.env.TZ || undefined)
                      : "",
                    r.autoStartAt
                      ? localTime(r.autoStartAt, ctx.env.TZ || undefined)
                      : "",
                  ])
                ) +
                "\nCOSTS NOW: per hour right now, compute and disk together while running, the disk alone while stopped, nothing while provisioning (the total is the Spending line)."
              : "No servers. Start one with `apidly up chat`.";
            const att = attention.length
              ? [
                  "Needs attention:",
                  ...attention.flatMap((a) => [
                    `  - ${a.message}`,
                    ...(a.tryInstead ?? []).map((l) => `    ${l}`),
                  ]),
                ].join("\n")
              : "Nothing needs your attention.";
            return [head, "", table, "", att].join("\n");
          }
        );
      },
    },
  ];
}
