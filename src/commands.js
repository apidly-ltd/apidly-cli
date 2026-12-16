import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { createClient } from "./client.js";
import { accountCommands } from "./commands-accounts.js";
import { alertCommands } from "./commands-alerts.js";
import { listBenchmarks, runBenchmark } from "./commands-benchmark.js";
import { doctorCommand } from "./commands-doctor.js";
import { guidedCommands, reviewLines, runForAll } from "./commands-guided.js";
import { iacCommands } from "./commands-iac.js";
import { limitsCommands, noKeyLimitNote } from "./commands-limits.js";
import { moreCommands } from "./commands-more.js";
import { parityCommands } from "./commands-parity.js";
import { resourceCommands } from "./commands-resources.js";
import { runCommand } from "./commands-run.js";
import { scheduleCommands } from "./commands-schedule.js";
import { skillCommand } from "./commands-skill.js";
import { sshConfigCommand } from "./commands-ssh-config.js";
import { updateCommand } from "./commands-update.js";
import { completeWordsCommand, completionCommand } from "./completion.js";
import {
  clearConfig,
  configPath,
  DEFAULT_PROFILE,
  loadConfig,
  saveConfig,
  withProfile,
} from "./config.js";
import { CONSOLE_BILLING_PATH } from "./constants.js";
import {
  ApiError,
  CliError,
  describeError,
  NO_CAPACITY,
  UsageError,
} from "./errors.js";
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
  assertKeyMay,
  assertSafeSshTarget,
  buildConstraints,
  CONSTRAINT_OPTIONS,
  confirm,
  emit,
  expandHome,
  hostingTier,
  idempotencyKey,
  intFlag,
  LIST_OPTIONS,
  loginPairs,
  microsToUsd,
  moreHint,
  need,
  noExtra,
  noSshMessage,
  pageArgs,
  parseEnvFile,
  parseEnvPairs,
  planHardwareFilters,
  readJsonInput,
  readText,
  requestTimeoutMs,
  shellQuote,
  timeoutError,
  toNumber,
  tryInsteadLines,
  usdToMicros,
  WAIT_OPTIONS,
  waitForServer,
} from "./helpers.js";
import { launchInputProblems } from "./launch-input.js";
import { COMMAND_META } from "./meta.js";
import {
  atShownPrice,
  EXPECTED_PRICE,
  listedPrice,
  needsOf,
  shownOf,
} from "./price-guard.js";

export { loginPairs, parseEnvPairs };

/** @typedef {import("./helpers.js").Ctx} Ctx */
/** @typedef {import("./helpers.js").Command} Command */

/**
 * What a person must know about an exported launch file: the variables to send again and what it cannot carry.
 * @param {any} res @returns {string[]}
 */
export function launchFileNotes(res) {
  /** @type {Record<string, string>} */
  const why = {
    volume: "the volume (a volume belongs to one server at a time)",
    one_off_times: "the planned stop or destroy time",
    port_overrides: "the port overrides",
    start_command: "the start-command override",
  };
  const lines = [];
  if (res.secretsToFill?.length) {
    lines.push(
      `Not in the file (send them when you launch, e.g. --env NAME=VALUE): ${res.secretsToFill.join(", ")}`
    );
  }
  if (res.valuesCopied === false) {
    lines.push(
      "Only variable names were exported: the server is another member's and your key lacks servers.manage."
    );
  }
  if (res.notCopied?.length) {
    lines.push(
      `Not carried by a launch file: ${res.notCopied.map((/** @type {string} */ c) => why[c] ?? c).join(", ")}`
    );
  }
  return lines;
}

/**
 * A launch file for `apidly deploy -f`: a `POST /servers` body (what `apidly servers export ID` writes, or the
 * `launchFile` member of the API answer). The export's whole answer is accepted too, so piping it works.
 * @param {Ctx} ctx @param {string} file @returns {Promise<Record<string, any>>}
 */
export async function readLaunchFile(ctx, file) {
  const raw = await readJsonInput(ctx, file);
  const body =
    raw && typeof raw === "object" && raw.launchFile ? raw.launchFile : raw;
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof body.planId !== "string" ||
    typeof body.templateId !== "string"
  ) {
    throw new CliError(
      `${file} is not a launch file: it needs planId and templateId. Write one with \`apidly servers export ID -f FILE.json\`.`
    );
  }
  return body;
}

/**
 * The options of `deploy` with the launch file filling what the command line leaves out (the command line wins).
 * Variables, hardware requirements and automation rules are merged by `deploy` itself.
 * @param {Record<string, any>} file @param {Record<string, any>} given @returns {Record<string, any>}
 */
export function launchFileValues(file, given) {
  const pricingGiven = given.interruptible || given["on-demand"];
  return {
    ...given,
    plan: given.plan ?? file.planId,
    template: given.template ?? file.templateId,
    label: given.label ?? file.label,
    disk:
      given.disk ??
      (Number.isInteger(file.diskGb) ? String(file.diskGb) : undefined),
    "ssh-key": given["ssh-key"]?.length
      ? given["ssh-key"]
      : Array.isArray(file.sshKeyIds)
        ? file.sshKeyIds
        : undefined,
    tag: given.tag?.length
      ? given.tag
      : Array.isArray(file.tags)
        ? file.tags
        : undefined,
    "fallback-plan": given["fallback-plan"]?.length
      ? given["fallback-plan"]
      : Array.isArray(file.fallbackPlanIds)
        ? file.fallbackPlanIds
        : undefined,
    interruptible: pricingGiven
      ? given.interruptible
      : file.pricing === "interruptible",
    "web-terminal": given["web-terminal"] ?? file.webTerminal === true,
    vm: given.vm ?? file.kind === "vm",
    "self-stop": given["self-stop"] ?? file.allowSelfStop === true,
  };
}

/**
 * `recreate` (and its deprecated name `recycle`) erases every file on the server, /workspace included, and gives it new
 * SSH and app ports: the person types the server id (or the count for several) unless `--yes`. Without a terminal and
 * without `--yes` it refuses.
 * @param {Ctx} ctx @param {Record<string, any>} values @param {string[]} ids
 */
export async function confirmRecreate(ctx, values, ids) {
  if (values.yes) {
    return;
  }
  if (!ctx.interactive) {
    throw new UsageError(
      "Not a terminal. Recreate erases every file on the server, /workspace included; pass --yes to recreate without asking."
    );
  }
  const single = ids.length === 1;
  const typed = await ctx.ask(
    `${single ? `Recreating ${ids[0]}` : `Recreating ${ids.length} servers (${ids.join(", ")})`} erases every file on ${single ? "it" : "them"}, /workspace included, and cannot be undone. Attached volumes and cloud copies are not affected. The SSH and app ports change. ${single ? "Type the server id" : `Type the number ${ids.length}`} to confirm: `
  );
  if (typed !== (single ? ids[0] : String(ids.length))) {
    throw new CliError("Cancelled. Nothing was touched.");
  }
}

/** `apidly servers --watch`: seconds between redraws. */
const WATCH_SECONDS = 5;

/**
 * What `apidly deploy --dry-run` prints: the price the request would lock, and what would refuse it today.
 * @param {any} q the answer's `quote` @param {any} plan @param {any} template
 */
function estimateLines(q, plan, template) {
  return [
    `Plan:      ${plan.gpuCount}x ${plan.gpuModel} (${plan.slug})${q.pricing === "interruptible" ? ", interruptible" : ""}`,
    `Template:  ${template.name} (${template.slug})`,
    `Disk:      ${q.diskGb} GB`,
    `Running:   ${rate(q.totalHourlyUsd)} per hour (${rate(q.hourlyPriceUsd)} compute + ${rate(q.storageHourlyUsd)} disk)`,
    `Stopped:   ${rate(q.storageHourlyUsd)} per hour for the disk, until you destroy the server`,
    ...(q.consentHourlyUsd
      ? [
          `At most:   ${rate(q.consentHourlyUsd)} per hour if a fallback plan is used`,
        ]
      : []),
    ...(q.blockers?.length
      ? [
          "Would be refused today:",
          ...q.blockers.map(
            (/** @type {{ code: string, message: string }} */ b) =>
              `  ${b.code}: ${b.message}`
          ),
        ]
      : ["The request passes every check."]),
    `Nothing was created. Run the same command without --dry-run to deploy; add --expected-price ${q.consentHourlyUsd ?? q.totalHourlyUsd} to be refused if the price is higher by then.`,
  ];
}

/**
 * `apidly deploy --count N` (N above 1): one line per server of the batch, waiting for each one with --wait. A server
 * that could not be requested is listed with its error and makes the command exit non-zero once every line is printed.
 * @param {any} ctx @param {any} data the 202 answer (`servers`) @param {any} values @param {string} key the Idempotency-Key sent
 */
async function deployBatchResult(ctx, data, values, key) {
  if (values.wait) {
    for (const item of data.servers) {
      if (item.server) {
        item.server = await waitForServer(
          ctx,
          item.server.id,
          "running",
          values
        );
      }
    }
  }
  emit(ctx, data, () =>
    [
      `${data.launched} of ${data.count} servers requested.`,
      ...data.servers.map((/** @type {any} */ item) => {
        if (item.error) {
          return `  ${item.label}: not requested (${item.error.code}: ${item.error.message})`;
        }
        if (item.deployment?.status === "failed") {
          return `  ${item.label}: request ${item.deployment.id} failed (${item.deployment.reason ?? "no_capacity"}); nothing is charged`;
        }
        if (item.server) {
          return `  ${item.label}: server ${item.server.id} (${item.server.status})`;
        }
        return `  ${item.label}: request ${item.deployment?.id} is waiting for review`;
      }),
      "Watch them with `apidly servers`.",
    ].join("\n")
  );
  if (data.failed > 0) {
    throw new CliError(
      `${data.failed} of ${data.count} servers could not be requested. Repeat the command with --idempotency-key ${key} to request only the missing ones.`
    );
  }
}

/** @param {any} s server */
function serverRow(s) {
  return [
    s.id,
    s.label,
    s.status,
    `${s.gpuCount}x ${s.gpuModel}`,
    rate(s.hourlyPriceUsd),
    s.createdAt?.slice(0, 16).replace("T", " "),
  ];
}

/**
 * Tags from a repeatable option whose values may also be comma-separated: lower-cased, de-duplicated, at most 10.
 * @param {string[] | undefined} raw
 * @param {string} flag
 */
function tagList(raw, flag) {
  const out = [
    ...new Set(
      (raw ?? [])
        .flatMap((v) => String(v).split(","))
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  for (const t of out) {
    if (!/^[a-z0-9][a-z0-9\-_.:]{0,31}$/.test(t)) {
      throw new UsageError(
        `${flag}: "${t}" is not a tag. Use 1 to 32 characters of a-z, 0-9, - _ . : (first one a letter or digit).`
      );
    }
  }
  if (out.length > 10) {
    throw new UsageError(`${flag}: at most 10 tags.`);
  }
  return out;
}

/**
 * A TCP port for `apidly tunnel` (1 to 65535, digits only: it lands in an ssh argument).
 * @param {string | undefined} raw
 * @param {string} what
 */
function tunnelPort(raw, what) {
  const v = String(raw ?? "").trim();
  const n = /^\d{1,5}$/.test(v) ? Number(v) : 0;
  if (n < 1 || n > 65_535) {
    throw new UsageError(`${what}: give a port from 1 to 65535.`);
  }
  return n;
}

/** @param {any} s */
function serverDetail(s) {
  const pairs = /** @type {[string, unknown][]} */ ([
    ["ID", s.id],
    ["Label", s.label],
    ["Status", s.statusMessage ? `${s.status} (${s.statusMessage})` : s.status],
    ["GPU", `${s.gpuCount}x ${s.gpuModel} (${s.vramGb} GB VRAM)`],
    ["CPU / RAM / disk", `${s.vcpus} vCPU / ${s.ramGb} GB / ${s.diskGb} GB`],
    ["Region", s.region],
    [
      "Price",
      `${rate(s.hourlyPriceUsd)}/h running + ${rate(s.storageHourlyUsd)}/h storage`,
    ],
    ["Tags", (s.tags ?? []).join(", ")],
    ...(s.note ? /** @type {[string, unknown][]} */ ([["Note", s.note]]) : []),
    ["Created", s.createdAt],
  ]);
  const ssh = s.connection?.ssh;
  if (ssh) {
    pairs.push(["SSH", ssh.command]);
  }
  for (const p of s.connection?.ports ?? []) {
    // Behind the gateway the https address is shown; the direct address stays in the API payload and in `--json`.
    pairs.push([
      `Port ${p.internal}`,
      p.gatewayUrl ??
        `${p.host.includes(":") ? `[${p.host}]` : p.host}:${p.external}`,
    ]);
  }
  if (s.connection?.appUrl) {
    pairs.push(["App URL", s.connection.appUrl]);
  }
  pairs.push(...loginPairs(s.connection?.login));
  if (s.connection?.accessRestricted) {
    pairs.push(["Sign-in", "Ask an admin for access"]);
  }
  return renderKv(pairs);
}

/** @param {Ctx} ctx */
const billingUrl = (ctx) => `${ctx.apiUrl}${CONSOLE_BILLING_PATH}`;

/** Actions of `apidly servers bulk` (`POST /servers/bulk`, behind `servers.bulkActions`). */
const BULK_ACTIONS = ["start", "stop", "restart", "destroy"];

/** `--since` / `--until`: a zoned ISO 8601 date-time, or a span back from now. */
const LOG_TIME =
  /^(?:\d{1,6}[smhd]|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))$/;

/** Lines in `next` that were not already printed (`prev`), assuming a sliding window. @param {string} prev @param {string} next */
export function newLogLines(prev, next) {
  const a = prev
    .split("\n")
    .filter((l, i, all) => l !== "" || i < all.length - 1);
  const b = next
    .split("\n")
    .filter((l, i, all) => l !== "" || i < all.length - 1);
  for (let k = Math.min(a.length, b.length); k > 0; k--) {
    if (a.slice(a.length - k).join("\n") === b.slice(0, k).join("\n")) {
      return b.slice(k);
    }
  }
  return b;
}

/**
 * Run one action on every server id, in order, and print the result. A failure on one id does not
 * stop the rest; the exit code is 1 if any failed. One id prints `{ server }`, several `{ servers, failed }`.
 * @param {Ctx} ctx @param {string[]} ids @param {(id: string) => Promise<any>} action
 */
export async function eachServer(ctx, ids, action) {
  /** @type {any[]} */
  const servers = [];
  /** @type {{ id: string, error: string }[]} */
  const failed = [];
  for (const id of ids) {
    try {
      servers.push(await action(id));
    } catch (e) {
      if (ids.length === 1) {
        throw e;
      }
      failed.push({ id, error: describeError(e) });
    }
  }
  if (ids.length === 1) {
    const server = servers[0];
    return emit(ctx, { server }, () => `${server.id}: ${server.status}`);
  }
  emit(ctx, { servers, failed }, () =>
    [
      ...servers.map((s) => `${s.id}: ${s.status}`),
      ...failed.map((f) => `${f.id}: FAILED ${f.error}`),
    ].join("\n")
  );
  if (failed.length > 0) {
    throw new CliError(`${failed.length} of ${ids.length} servers failed.`);
  }
}

/** `--all` and `--older-than` of `stop` and `destroy`. */
const ALL_OPTIONS = /** @type {const} */ ({
  all: {
    type: "boolean",
    description:
      "Every server (stop: the running ones); lists them and asks first",
  },
  "older-than": {
    type: "string",
    description:
      "With --all: only servers created at least this long ago (30m, 2h, 1d)",
  },
  yes: {
    type: "boolean",
    short: "y",
    description: "With --all: do not ask first",
  },
});

/** Sites whose public `<user>.keys` list `ssh-keys import` reads (plain text, one OpenSSH public key per line). */
const KEY_SOURCES =
  /** @type {Record<string, { label: string, url: (u: string) => string }>} */ ({
    github: {
      label: "GitHub",
      url: (u) => `https://github.com/${encodeURIComponent(u)}.keys`,
    },
    gitlab: {
      label: "GitLab",
      url: (u) => `https://gitlab.com/${encodeURIComponent(u)}.keys`,
    },
  });
/** Most keys one import adds. */
const IMPORT_MAX_KEYS = 20;
/** Most bytes of the public list read; the rest is never downloaded. */
const IMPORT_MAX_BYTES = 256 * 1024;

/**
 * The body as text, reading at most `max` bytes (a huge or endless answer is cut, not held in memory whole).
 * @param {Response} res @param {number} max
 */
async function readCapped(res, max) {
  const reader = res.body?.getReader?.();
  if (!reader) {
    return (await res.text()).slice(0, max);
  }
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  while (bytes < max) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const part =
      value.byteLength > max - bytes ? value.subarray(0, max - bytes) : value;
    bytes += part.byteLength;
    text += decoder.decode(part, { stream: true });
  }
  text += decoder.decode();
  await reader.cancel().catch(() => undefined);
  return text;
}
const KEY_LINE =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/=]+$/;

/**
 * `apidly ssh-keys import USER`: reads the public keys a code-hosting account publishes and adds the ones the account
 * does not carry yet (compared by the key itself, not the name). Client-only: one read of the public list, then one
 * `POST /ssh-keys` per new key. Private keys never pass through here.
 * @param {any} ctx @param {any} client @param {{ user: string, site?: string }} o
 */
export async function importSshKeys(ctx, client, o) {
  const from = String(o.site ?? "github").toLowerCase();
  const source = KEY_SOURCES[from];
  if (!source) {
    throw new UsageError("--site must be github or gitlab.");
  }
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,38})$/.test(o.user)) {
    throw new UsageError(
      `"${o.user}" is not a user name (letters, digits, ".", "_" and "-", up to 39 characters).`
    );
  }
  const signal = AbortSignal.timeout(requestTimeoutMs(ctx.env));
  /** @type {Response} */
  let res;
  try {
    res = await (ctx.fetch ?? globalThis.fetch)(source.url(o.user), {
      headers: { accept: "text/plain" },
      redirect: "follow",
      signal,
    });
  } catch (e) {
    throw (
      timeoutError(e, source.label, ctx.env) ??
      new CliError(
        `Could not reach ${source.label}: ${/** @type {Error} */ (e).message}`
      )
    );
  }
  if (res.status === 404) {
    throw new CliError(`${source.label} has no user called ${o.user}.`);
  }
  if (!res.ok) {
    throw new CliError(
      `${source.label} answered ${res.status}. Try again later, or add the key file with \`apidly ssh-keys add\`.`
    );
  }
  let text;
  try {
    text = await readCapped(res, IMPORT_MAX_BYTES);
  } catch (e) {
    throw (
      timeoutError(e, source.label, ctx.env) ??
      new CliError(
        `Could not read the answer from ${source.label}: ${/** @type {Error} */ (e).message}`
      )
    );
  }
  const found = [
    ...new Set(
      text
        .split(/\r?\n/)
        .map((l) => l.trim().split(/\s+/).slice(0, 2).join(" "))
        .filter((l) => KEY_LINE.test(l))
    ),
  ].slice(0, IMPORT_MAX_KEYS);
  const { items: have } = await client.sshKeys({});
  const known = new Set(
    have.map((/** @type {any} */ k) =>
      String(k.publicKey ?? "")
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .join(" ")
    )
  );
  const added = [];
  let skipped = 0;
  let n = 0;
  for (const publicKey of found) {
    n += 1;
    if (known.has(publicKey)) {
      skipped += 1;
      continue;
    }
    const name = `${o.user}-${from}-${n}`.slice(0, 60);
    try {
      const { key } = await client.addSshKey({ name, publicKey });
      added.push(key);
    } catch (e) {
      // Already on the account under a key the list did not show (another member's, or added meanwhile): the API
      // compares by fingerprint across the organization. Counted as skipped instead of stopping halfway.
      if (e instanceof ApiError && e.code === "key_duplicate") {
        skipped += 1;
        continue;
      }
      throw e;
    }
  }
  return { source: source.label, user: o.user, added, skipped };
}

/** @type {Command[]} */
export const commands = [
  {
    name: "login",
    summary: "Save your API key",
    usage: ["apidly login [--api-url URL] [--key KEY] [--profile NAME]"],
    anonymous: true,
    options: {
      key: {
        type: "string",
        description: "API key (otherwise asked, or read from piped stdin)",
      },
    },
    async run(ctx, { values }) {
      const keysPage = `${ctx.apiUrl}/console/api-keys`;
      let key = values.key || ctx.env.APIDLY_API_KEY || "";
      if (!key) {
        if (ctx.interactive) {
          ctx.err(
            `Create a key at ${keysPage} (API keys, then "Create key"); it is shown once.`
          );
        }
        key = ctx.interactive
          ? await ctx.ask("Paste your API key (input hidden): ", {
              secret: true,
            })
          : (await ctx.readStdin()).trim();
      }
      if (!key) {
        throw new CliError(
          ctx.interactive
            ? `No key given. Create one at ${keysPage}, then run \`apidly login\` again.`
            : `No key given. stdin is not a terminal, so nothing is asked: pipe the key on stdin, pass --key KEY or set APIDLY_API_KEY. Create one at ${keysPage}.`
        );
      }
      const client = createClient({
        apiUrl: ctx.apiUrl,
        apiKey: key,
        fetch: ctx.fetch,
        timeoutMs: requestTimeoutMs(ctx.env),
      });
      /** @type {any} */
      let me;
      try {
        me = await client.me();
      } catch (e) {
        // "Run `apidly login`" would send the reader back here: say what to check instead. Nothing was saved.
        if (e instanceof ApiError && e.status === 401) {
          const refused = new CliError(
            `The API at ${ctx.apiUrl} refused this key (HTTP 401), so nothing was saved. Check that the whole key was pasted and that it was not revoked, or create a new one at ${keysPage}.${e.requestId ? ` (request id ${e.requestId})` : ""}`
          );
          Object.assign(refused, {
            code: e.code,
            status: 401,
            requestId: e.requestId,
            exitCode: 4,
          });
          throw refused;
        }
        throw e;
      }
      const prev = await loadConfig(ctx.env);
      const profile = ctx.profile ?? DEFAULT_PROFILE;
      await saveConfig(
        withProfile(prev, profile, { apiKey: key, apiUrl: ctx.apiUrl }),
        ctx.env
      );
      const limitNote = noKeyLimitNote(me, keysPage);
      const chosen =
        profile === DEFAULT_PROFILE ||
        profile === (prev.profile ?? DEFAULT_PROFILE) ||
        profile === ctx.env.APIDLY_PROFILE;
      emit(
        ctx,
        { ok: true, org: me.org, configPath: configPath(ctx.env), profile },
        () =>
          [
            `Signed in to ${me.org.name} (${me.org.slug}).`,
            `Saved to ${configPath(ctx.env)}${profile === DEFAULT_PROFILE ? "" : ` as profile "${profile}"`}.`,
            ...(chosen
              ? []
              : [
                  `Use it with --profile ${profile}, or make it the default with \`apidly config use ${profile}\`.`,
                ]),
            ...(limitNote ? [limitNote] : []),
          ].join("\n")
      );
    },
  },
  {
    name: "logout",
    summary: "Remove the saved API key",
    usage: ["apidly logout [--profile NAME]"],
    anonymous: true,
    async run(ctx, { positionals }) {
      if (positionals.length > 0) {
        throw new UsageError(
          `Unexpected argument: ${positionals[0]}. Use \`apidly logout --profile ${positionals[0]}\`.`
        );
      }
      const profile = ctx.profile ?? DEFAULT_PROFILE;
      const prev = await loadConfig(ctx.env);
      const named = Object.keys(prev.profiles ?? {});
      const hadKey =
        profile === DEFAULT_PROFILE
          ? Boolean(prev.apiKey)
          : Boolean(prev.profiles?.[profile]);
      if (!hadKey) {
        emit(ctx, { ok: true, profile, wasSignedIn: false }, () =>
          profile === DEFAULT_PROFILE
            ? "Nobody was signed in: there was no saved key to remove."
            : `Nobody was signed in: there is no saved profile "${profile}".`
        );
        return;
      }
      if (profile === DEFAULT_PROFILE && named.length === 0) {
        // No profiles: the file holds one account, and signing out removes it (as before profiles existed).
        await clearConfig(ctx.env);
      } else if (profile === DEFAULT_PROFILE) {
        await saveConfig(
          withProfile(prev, profile, { apiKey: undefined }),
          ctx.env
        );
      } else {
        const { [profile]: _gone, ...rest } = prev.profiles ?? {};
        const next = { ...prev, profiles: rest };
        if (next.profile === profile) {
          next.profile = undefined;
        }
        await saveConfig(next, ctx.env);
      }
      emit(ctx, { ok: true, profile }, () =>
        profile === DEFAULT_PROFILE
          ? "Signed out. The saved key was removed."
          : `Signed out. Profile "${profile}" was removed.`
      );
    },
  },
  {
    name: "whoami",
    aliases: ["me"],
    summary: "Show the organization, balance and runway",
    usage: ["apidly whoami"],
    async run(ctx, { positionals }) {
      noExtra(positionals, 0);
      const me = await api(ctx).me();
      emit(ctx, me, () => {
        const b = me.balance;
        return renderKv([
          ["Organization", `${me.org.name} (${me.org.slug})`],
          ["Status", me.org.status],
          .../** @type {[string, unknown][]} */ (
            typeof me.org.requireTwoFactor === "boolean"
              ? [
                  [
                    "Two-factor",
                    me.org.requireTwoFactor
                      ? "required for every member"
                      : "not required",
                  ],
                ]
              : []
          ),
          ["API key", `${me.key.name} (${me.key.prefix}...)`],
          ["Balance", balanceMoney(b.balanceUsd)],
          ["Burn rate", `${rate(b.burnPerHourUsd)}/hour`],
          ["Runway", runway(b.runwayHours)],
          ["Month to date", money(b.monthToDateUsd)],
          ["Balance state", b.state],
          ["API", ctx.apiUrl],
          .../** @type {[string, unknown][]} */ (
            ctx.profile && ctx.profile !== DEFAULT_PROFILE
              ? [["Profile", ctx.profile]]
              : []
          ),
        ]);
      });
    },
  },
  {
    name: "plans",
    summary:
      "List GPU plans with price and availability, or one plan's price history",
    usage: [
      "apidly plans [--gpu NAME] [--gpus N] [--tier T] [--min-vram GB] [--max-vram GB] [--min-gpus N] [--max-gpus N] [--min-ram GB] [--min-cpu N] [--min-disk GB] [--cpu FAMILY] [--min-disk-speed MBPS] [--min-pcie GBPS] [--static-ip] [--min-down MBPS] [--min-up MBPS] [--min-cuda MAJOR] [--direct-ports] [--reliability high] [--max-price USD_PER_HOUR] [--max-interruptible-price USD_PER_HOUR] [--region R] [--hosting H] [--min-perf INDEX] [--availability A] [--available] [--sort KEY] [--limit N]",
      "apidly plans history SLUG|ID",
      "apidly plans public [--gpu NAME] [--min-vram GB]",
      "apidly plans search 'vram>=24 gpus>=2 price<1.5 region=eu sort=perf_per_dollar' [other flags]",
    ],
    subcommands: ["history", "public", "search"],
    options: {
      query: {
        type: "string",
        short: "q",
        description:
          "All filters as one line, for example 'vram>=24 gpus>=2 price<1.5' (keys: gpu, gpus, vram, ram, cpu, disk, cpu_family, disk_speed, pcie, down, up, cuda, direct_ports, reliability, fixed_ip, price, interruptible_price, perf, region, hosting, availability, sort)",
      },
      gpu: {
        type: "string",
        description: "GPU model contains NAME (case-insensitive)",
      },
      gpus: { type: "string", description: "Exactly N GPUs per server" },
      tier: {
        type: "string",
        description: "standard, performance or enterprise",
      },
      "min-vram": {
        type: "string",
        description: "Minimum VRAM of each GPU in GB (filtered by the API)",
      },
      "max-vram": {
        type: "string",
        description: "Maximum VRAM of each GPU in GB (filtered by the API)",
      },
      "min-gpus": {
        type: "string",
        description: "At least N GPUs per server (filtered by the API)",
      },
      "max-gpus": {
        type: "string",
        description: "At most N GPUs per server (filtered by the API)",
      },
      "min-ram": {
        type: "string",
        description: "Minimum system RAM in GB (filtered by the API)",
      },
      "min-cpu": {
        type: "string",
        description: "Minimum vCPUs (filtered by the API)",
      },
      "min-disk": { type: "string", description: "Minimum disk in GB" },
      cpu: {
        type: "string",
        description:
          "CPU family: amd-epyc, amd-ryzen, amd-threadripper, intel-xeon, intel-core or other (filtered by the API)",
      },
      "min-disk-speed": {
        type: "string",
        description: "Minimum disk read speed in MB/s (filtered by the API)",
      },
      "min-pcie": {
        type: "string",
        description:
          "Minimum GPU link (PCIe) bandwidth in GB/s, 0.1 to 1000 (filtered by the API)",
      },
      "static-ip": {
        type: "boolean",
        description: "Only plans with a fixed IP address (filtered by the API)",
      },
      "min-down": {
        type: "string",
        description: "Minimum inbound bandwidth, Mbps (filtered by the API)",
      },
      "min-up": {
        type: "string",
        description: "Minimum outbound bandwidth, Mbps (filtered by the API)",
      },
      "min-cuda": {
        type: "string",
        description: "Minimum CUDA major, 11 to 30 (filtered by the API)",
      },
      "direct-ports": {
        type: "boolean",
        description: "Require direct port access (filtered by the API)",
      },
      reliability: {
        type: "string",
        description: "Filter by reliability tier: high (filtered by the API)",
      },
      "max-price": {
        type: "string",
        description: "Maximum price per hour in USD (filtered by the API)",
      },
      "max-interruptible-price": {
        type: "string",
        description:
          "Maximum interruptible price per hour in USD (filtered by the API)",
      },
      region: {
        type: "string",
        description: "na, eu, ap or other (filtered by the API)",
      },
      hosting: {
        type: "string",
        description:
          "Infrastructure tier: enhanced, standard or any (filtered by the API)",
      },
      "min-perf": {
        type: "string",
        description:
          "Minimum Apidly performance index, reference GPU = 100 (filtered by the API)",
      },
      availability: {
        type: "string",
        description: "available, limited or unavailable (filtered by the API)",
      },
      available: {
        type: "boolean",
        description: "Only plans that can be requested now",
      },
      sort: {
        type: "string",
        description:
          "recommended (default), price (cheapest first), perf, perf-per-dollar, vram, price-desc, ram, cpu, gpus or name",
      },
      limit: { type: "string", description: "Show at most N plans" },
    },
    async run(ctx, { values, positionals }) {
      const client = api(ctx);
      if (positionals[0] === "public") {
        noExtra(positionals, 1);
        const list = await client.publicPlans({
          gpu: values.gpu,
          min_vram:
            values["min-vram"] === undefined
              ? undefined
              : toNumber(values["min-vram"], "--min-vram"),
        });
        return emit(ctx, list, () =>
          renderTable(
            ["PLAN", "GPU", "VRAM", "VCPUS", "RAM", "USD/HOUR"],
            (list.plans ?? []).map((/** @type {any} */ p) => [
              p.id,
              `${p.gpu_count}x ${p.gpu_model}`,
              `${p.vram_gb} GB`,
              p.vcpus,
              `${p.ram_gb} GB`,
              p.price_per_hour_usd,
            ])
          )
        );
      }
      if (positionals[0] === "history") {
        need(positionals, 2, "plan slug or id");
        noExtra(positionals, 2);
        const ref = /** @type {string} */ (positionals[1]);
        const { items } = await client.plans({});
        const found = items.find(
          (/** @type {any} */ p) => p.slug === ref || p.id === ref
        );
        const h = await client.planHistory(found?.id ?? ref);
        // Show the interruptible column only when the plan offered interruptible on at least one observed day.
        const interruptibleOf = (/** @type {any} */ d) =>
          d.interruptibleUsd ?? null;
        const anyInterruptible = (h.days ?? []).some(
          (/** @type {any} */ d) => d && interruptibleOf(d) != null
        );
        const minI = h.interruptibleMinUsd ?? null;
        const maxI = h.interruptibleMaxUsd ?? null;
        const interruptibleRange =
          minI != null && maxI != null
            ? `; interruptible ${rate(minI)} to ${rate(maxI)} per hour`
            : "";
        return emit(ctx, h, () =>
          [
            h.observedDays > 0
              ? `${ref}: ${h.observedDays} days observed, ${rate(h.minUsd)} to ${rate(h.maxUsd)} per hour${interruptibleRange}`
              : `${ref}: no price history recorded yet`,
            renderTable(
              anyInterruptible
                ? ["DAY", "PRICE/H", "INTERRUPTIBLE/H", "STATUS"]
                : ["DAY", "PRICE/H", "STATUS"],
              (h.days ?? [])
                .filter((/** @type {any} */ d) => d)
                .map((/** @type {any} */ d) =>
                  anyInterruptible
                    ? [
                        d.day,
                        money(d.priceUsd),
                        interruptibleOf(d) == null
                          ? "—"
                          : money(interruptibleOf(d)),
                        d.availability,
                      ]
                    : [d.day, money(d.priceUsd), d.availability]
                )
            ),
          ].join("\n")
        );
      }
      let query = values.query === undefined ? undefined : String(values.query);
      if (positionals[0] === "search") {
        need(positionals, 2, "query, for example 'vram>=24 gpus>=2'");
        if (query !== undefined) {
          throw new UsageError(
            "Give the query once: either after `search` or with --query."
          );
        }
        query = positionals.slice(1).join(" ");
      } else if (positionals.length > 0) {
        throw new UsageError(
          `Unknown plans command "${positionals[0]}". Run \`apidly plans --help\`.`
        );
      }
      /** @param {string} k */
      const num = (k) =>
        values[k] === undefined ? null : toNumber(values[k], `--${k}`);
      const minDisk = num("min-disk");
      const gpus = num("gpus");
      const tier = values.tier ? String(values.tier).toLowerCase() : null;
      /** @param {string} k @param {string[]} allowed @param {(v: any) => any} [read] */
      const oneOf = (k, allowed, read = (v) => v) => {
        const v = read(values[k]);
        if (v !== undefined && !allowed.includes(String(v))) {
          throw new UsageError(`--${k} must be one of ${allowed.join(", ")}.`);
        }
        return v;
      };
      // Filters the API understands run on the server; the rest (exact GPU count, tier, "can be requested") run here.
      /** @type {Record<string, string | number | undefined>} */
      const filters = {
        gpu: values.gpu,
        minVramGb: num("min-vram") ?? undefined,
        maxVramGb: num("max-vram") ?? undefined,
        minGpus: num("min-gpus") ?? undefined,
        maxGpus: num("max-gpus") ?? undefined,
        minDiskGb: minDisk ?? undefined,
        minRamGb: num("min-ram") ?? undefined,
        minVcpus: num("min-cpu") ?? undefined,
        // Same names and checks as the launch requirements (`apidly deploy --cpu ... --static-ip`).
        ...planHardwareFilters(values),
        maxPriceUsd: values["max-price"],
        maxInterruptiblePriceUsd: values["max-interruptible-price"],
        region: oneOf("region", ["na", "eu", "ap", "other"]),
        // The old names (datacenter, independent) are still read as aliases.
        hosting: oneOf("hosting", ["enhanced", "standard", "any"], hostingTier),
        minPerfIndex: num("min-perf") ?? undefined,
        availability: oneOf("availability", [
          "available",
          "limited",
          "unavailable",
        ]),
        // Read by the API (`GET /plans?query=`), which explains a line it cannot read.
        query: query?.trim() || undefined,
      };
      /** Sort keys the API orders itself. @type {Record<string, string>} */
      const serverSorts = {
        recommended: "recommended",
        price: "price",
        perf: "perf",
        "perf-per-dollar": "perf_per_dollar",
        vram: "vram",
      };
      // A sort inside the query is the API's; only an explicit --sort orders here.
      const sortKey = values.sort ?? "recommended";
      const max =
        values.limit === undefined
          ? Number.POSITIVE_INFINITY
          : pageArgs({ limit: values.limit }).limit;
      /** @type {Record<string, (a: any, b: any) => number>} */
      const sorts = {
        recommended: () => 0,
        price: () => 0,
        perf: () => 0,
        "perf-per-dollar": () => 0,
        vram: () => 0,
        "price-desc": (a, b) =>
          Number(b.hourlyPriceUsd) - Number(a.hourlyPriceUsd),
        ram: (a, b) => b.ramGb - a.ramGb,
        cpu: (a, b) => b.vcpus - a.vcpus,
        gpus: (a, b) => b.gpuCount - a.gpuCount,
        name: (a, b) => String(a.slug).localeCompare(String(b.slug)),
      };
      const cmp = sorts[sortKey];
      if (!cmp) {
        throw new UsageError(
          `--sort must be one of ${Object.keys(sorts).join(", ")}.`
        );
      }
      const { items: plans } = await client.plans(
        {},
        {
          ...filters,
          sort:
            values.sort === undefined && filters.query
              ? undefined
              : serverSorts[sortKey],
        }
      );
      const rows = plans
        .filter(
          (/** @type {any} */ p) =>
            (gpus === null || p.gpuCount === gpus) &&
            (!tier || p.tier === tier) &&
            (minDisk === null || p.diskGb * 1 >= minDisk) &&
            (!values.available || p.availability !== "unavailable")
        )
        .sort(cmp)
        .slice(0, max);
      emit(ctx, { plans: rows, nextCursor: null }, () =>
        rows.length === 0
          ? "No plans match."
          : renderTable(
              [
                "SLUG",
                "GPU",
                "VRAM",
                "VCPU",
                "RAM",
                "DISK",
                "PRICE/H",
                "STATUS",
              ],
              rows.map((/** @type {any} */ p) => [
                p.slug,
                `${p.gpuCount}x ${p.gpuModel}`,
                `${p.vramGb} GB`,
                p.vcpus,
                `${p.ramGb} GB`,
                `${p.diskGb} GB`,
                rate(p.hourlyPriceUsd),
                p.availability,
              ])
            )
      );
    },
  },
  {
    name: "templates",
    summary: "List, show, create, update or delete templates",
    usage: [
      "apidly templates [--search TEXT] [--category C] [--own | --builtin] [--vram GB] [--limit N | --all]",
      "apidly templates show ID",
      "apidly templates create -f FILE.json",
      "apidly templates update ID -f FILE.json",
      "apidly templates rm ID [--yes]",
      "apidly templates share ID [--name TEXT] [--include-start-script] [--expires-days N]",
      "apidly templates unshare ID [--share-id ID] [--yes]",
      "apidly templates duplicate ID",
      "apidly templates save SERVER_ID [--name TEXT] [--summary TEXT] [--idempotency-key KEY]   (secret values are not copied)",
      "apidly templates revisions ID",
      "apidly templates restore ID REVISION",
      "apidly templates export ID [-f FILE.json]",
      "apidly templates import -f FILE.json   (an exported file, or a create body)",
      "apidly templates shares ID",
      "apidly templates use SHARE_TOKEN",
      'apidly templates report SHARE_TOKEN --reason malware|illegal|secrets|other [--details "TEXT"]',
    ],
    subcommands: [
      "show",
      "create",
      "update",
      "rm",
      "share",
      "unshare",
      "duplicate",
      "save",
      "revisions",
      "restore",
      "export",
      "import",
      "shares",
      "use",
      "report",
    ],
    options: {
      ...LIST_OPTIONS,
      reason: {
        type: "string",
        description: "report: malware, illegal, secrets or other",
      },
      details: { type: "string", description: "report: what you saw" },
      search: {
        type: "string",
        description:
          "List: only templates whose name, slug, summary, image or category contains this text",
      },
      category: {
        type: "string",
        description:
          "List: only this category (base, llm, image, notebook, training or custom)",
      },
      own: {
        type: "boolean",
        description: "List: only your organization's own templates",
      },
      builtin: {
        type: "boolean",
        description: "List: only the public catalogue",
      },
      vram: {
        type: "string",
        description:
          "List: only templates that run on a GPU with this much memory (GB)",
      },
      file: {
        type: "string",
        short: "f",
        description: "JSON body for create/update (- for stdin)",
      },
      name: {
        type: "string",
        description:
          "Display name on a share link; save: the new template's name (default: the server's label)",
      },
      summary: {
        type: "string",
        description: "save: a short summary of the new template",
      },
      "idempotency-key": {
        type: "string",
        description:
          "save: your own Idempotency-Key (a retry with it never repeats)",
      },
      "include-start-script": {
        type: "boolean",
        description: "Let people who open the share link see the start script",
      },
      "expires-days": {
        type: "string",
        description:
          "Share link lifetime in days, 1 to 365 (default: no expiry)",
      },
      "share-id": {
        type: "string",
        description: "unshare: revoke only this share link (default: all)",
      },
      yes: { type: "boolean", short: "y", description: "Do not ask" },
    },
    async run(ctx, { values, positionals }) {
      const [sub, id] = positionals;
      const client = api(ctx);
      if (sub === "share") {
        need(positionals, 2, "template ID");
        noExtra(positionals, 2);
        const days = intFlag(values, "expires-days", 1, 365);
        const { share } = await client.shareTemplate(
          /** @type {string} */ (id),
          {
            ...(values.name ? { displayName: values.name } : {}),
            includeStartScript: Boolean(values["include-start-script"]),
            expiresInDays: days ?? null,
          }
        );
        return emit(
          ctx,
          { share },
          () =>
            `Share link ${share.id} (${share.status}), token: ${share.token}${share.expiresAt ? `\nExpires ${share.expiresAt}` : ""}`
        );
      }
      if (sub === "unshare") {
        need(positionals, 2, "template ID");
        noExtra(positionals, 2);
        await confirm(
          ctx,
          values,
          values["share-id"]
            ? `Revoke share link ${values["share-id"]} of template ${id}?`
            : `Revoke every share link of template ${id}?`
        );
        const res = await client.unshareTemplate(
          /** @type {string} */ (id),
          values["share-id"]
        );
        return emit(ctx, res, () => `${id}: ${res.revoked} link(s) revoked.`);
      }
      if (sub === "duplicate") {
        need(positionals, 2, "template ID");
        noExtra(positionals, 2);
        const { template } = await client.duplicateTemplate(
          /** @type {string} */ (id)
        );
        return emit(
          ctx,
          { template },
          () => `Copied ${id} to ${template.id} (${template.slug}).`
        );
      }
      if (sub === "save") {
        need(positionals, 2, "server ID");
        noExtra(positionals, 2);
        const res = await client.saveServerTemplate(
          /** @type {string} */ (id),
          {
            ...(values.name ? { name: values.name } : {}),
            ...(values.summary ? { summary: values.summary } : {}),
          },
          idempotencyKey(values["idempotency-key"])
        );
        return emit(ctx, res, () =>
          [
            `Saved server ${id} as template ${res.template.id} (${res.template.slug}).`,
            res.secretsToFill.length > 0
              ? `Secret values were not copied. Fill in before use: ${res.secretsToFill.join(", ")} (\`apidly templates update ${res.template.id} -f FILE.json\`, or as launch secrets).`
              : "No secret values to fill in.",
            ...(res.secretRefs.length > 0
              ? [`Reads from your secrets store: ${res.secretRefs.join(", ")}.`]
              : []),
          ].join("\n")
        );
      }
      if (sub === "revisions") {
        need(positionals, 2, "template ID");
        noExtra(positionals, 2);
        const { revisions } = await client.templateRevisions(
          /** @type {string} */ (id)
        );
        return emit(ctx, { revisions }, () =>
          revisions.length === 0
            ? "No revisions."
            : renderTable(
                ["REV", "WHEN (UTC)", "KIND", "BY", "SERVERS", ""],
                revisions.map((/** @type {any} */ r) => [
                  r.rev,
                  String(r.createdAt ?? "")
                    .slice(0, 19)
                    .replace("T", " "),
                  r.kind,
                  r.createdByName ?? "",
                  r.servers,
                  r.current ? "current" : "",
                ])
              )
        );
      }
      if (sub === "restore") {
        need(positionals, 3, "template ID and revision number");
        noExtra(positionals, 3);
        const rev = Number(positionals[2]);
        if (!Number.isInteger(rev) || rev < 1) {
          throw new UsageError("REVISION must be a whole number of 1 or more.");
        }
        const res = await client.restoreTemplateRevision(
          /** @type {string} */ (id),
          rev
        );
        return emit(
          ctx,
          res,
          () => `${id}: revision ${rev} restored as revision ${res.revision}.`
        );
      }
      if (sub === "export") {
        need(positionals, 2, "template ID");
        noExtra(positionals, 2);
        // The portable file the console downloads: no secret values, no registry login.
        const file = await client.exportTemplate(/** @type {string} */ (id));
        if (values.file && values.file !== "-") {
          await writeFile(values.file, `${toJson(file)}\n`);
          return emit(ctx, { file: values.file }, () => `Wrote ${values.file}`);
        }
        return ctx.out(toJson(file));
      }
      if (sub === "import") {
        noExtra(positionals, 1);
        const body = await readJsonInput(ctx, values.file);
        // An exported file goes to the import route (secrets arrive blank); anything else is a create body.
        const { template } =
          body && body.format === "apidly-template"
            ? await client.importTemplateFile(
                JSON.stringify(body),
                idempotencyKey(undefined)
              )
            : await client.createTemplate(body);
        return emit(
          ctx,
          { template },
          () => `Imported template ${template.id} (${template.slug}).`
        );
      }
      if (sub === "shares") {
        need(positionals, 2, "template ID");
        noExtra(positionals, 2);
        const { shares } = await client.templateShares(
          /** @type {string} */ (id)
        );
        return emit(ctx, { shares }, () =>
          shares.length === 0
            ? "No share links."
            : renderTable(
                ["ID", "STATUS", "TOKEN", "VIEWS", "IMPORTS", "EXPIRES"],
                shares.map((/** @type {any} */ x) => [
                  x.id,
                  x.status,
                  x.token,
                  x.viewCount,
                  x.importCount,
                  x.expiresAt ?? "-",
                ])
              )
        );
      }
      if (sub === "use") {
        need(positionals, 2, "share token");
        noExtra(positionals, 2);
        const { template } = await client.importSharedTemplate(
          /** @type {string} */ (id),
          idempotencyKey(undefined)
        );
        return emit(
          ctx,
          { template },
          () =>
            `Copied the shared template to ${template.id} (${template.slug}).`
        );
      }
      if (sub === "report") {
        need(positionals, 2, "share token");
        noExtra(positionals, 2);
        if (!values.reason) {
          throw new UsageError(
            "--reason is required: malware, illegal, secrets or other."
          );
        }
        const res = await client.reportSharedTemplate(
          /** @type {string} */ (id),
          { reason: values.reason, details: values.details ?? "" },
          idempotencyKey(undefined)
        );
        return emit(
          ctx,
          res,
          () => `Reported. Our staff look at it in ticket ${res.ticketId}.`
        );
      }
      if (sub === "show") {
        need(positionals, 2, "template ID");
        noExtra(positionals, 2);
        const { template } = await client.template(/** @type {string} */ (id));
        return emit(ctx, { template }, () =>
          renderKv([
            ["ID", template.id],
            ["Slug", template.slug],
            ["Name", template.name],
            ["Category", template.category],
            ["Image", `${template.image}:${template.tag ?? "latest"}`],
            ["Launch mode", template.launchMode],
            ...(template.kind === "vm"
              ? [
                  /** @type {[string, unknown]} */ ([
                    "Kind",
                    "full VM (SSH only)",
                  ]),
                ]
              : []),
            ["Default disk", `${template.defaultDiskGb} GB`],
            ["Min VRAM", template.minVramGb ? `${template.minVramGb} GB` : "-"],
            [
              "Ports",
              (template.ports ?? [])
                .map(
                  (/** @type {any} */ p) => `${p.port}/${p.protocol ?? "tcp"}`
                )
                .join(", "),
            ],
            ["Custom", template.custom ? "yes" : "no"],
            ["Summary", template.summary],
          ])
        );
      }
      if (sub === "create") {
        noExtra(positionals, 1);
        const body = await readJsonInput(ctx, values.file);
        const { template } = await client.createTemplate(body);
        return emit(
          ctx,
          { template },
          () => `Created template ${template.id} (${template.slug}).`
        );
      }
      if (sub === "update") {
        need(positionals, 2, "template ID");
        noExtra(positionals, 2);
        const body = await readJsonInput(ctx, values.file);
        const { template } = await client.updateTemplate(
          /** @type {string} */ (id),
          body
        );
        return emit(
          ctx,
          { template },
          () => `Updated template ${template.id}.`
        );
      }
      if (sub === "rm") {
        need(positionals, 2, "template ID");
        noExtra(positionals, 2);
        await confirm(ctx, values, `Delete template ${id}?`);
        const res = await client.deleteTemplate(/** @type {string} */ (id));
        return emit(ctx, res, () =>
          res.hidden
            ? `${id}: still used by servers, so it was hidden.`
            : `${id}: deleted.`
        );
      }
      if (sub !== undefined) {
        throw new UsageError(
          `Unknown templates command "${sub}". Run \`apidly templates --help\`.`
        );
      }
      if (values.own && values.builtin) {
        throw new UsageError(
          "Use --own or --builtin, not both. Run `apidly templates --help`."
        );
      }
      const { items: templates, nextCursor } = await client.templates(
        pageArgs(values),
        {
          q: values.search,
          category: values.category,
          source: values.own ? "own" : values.builtin ? "builtin" : undefined,
          vramGb: intFlag(values, "vram", 1, 2048),
        }
      );
      emit(ctx, { templates, nextCursor }, () =>
        templates.length === 0
          ? values.own
            ? "No templates of your own. Make one with `apidly templates create -f FILE.json` or `apidly templates save SERVER_ID`."
            : "No templates match."
          : renderTable(
              [
                "ID",
                "SLUG",
                "NAME",
                "CATEGORY",
                "MODE",
                "DISK",
                "MIN VRAM",
                "CUSTOM",
              ],
              templates.map((/** @type {any} */ t) => [
                t.id,
                t.slug,
                t.name,
                t.category,
                t.kind === "vm" ? "ssh (VM)" : t.launchMode,
                `${t.defaultDiskGb} GB`,
                t.minVramGb ? `${t.minVramGb} GB` : "-",
                t.custom ? "yes" : "",
              ])
            )
      );
      moreHint(ctx, nextCursor);
    },
  },
  {
    name: "ssh-keys",
    summary: "List, add, rename or remove SSH keys",
    usage: [
      "apidly ssh-keys [--limit N | --all]",
      "apidly ssh-keys show ID",
      "apidly ssh-keys add FILE [--name NAME]",
      "apidly ssh-keys import USER [--site github|gitlab]   (the public keys that account publishes)",
      "apidly ssh-keys rename ID NAME",
      "apidly ssh-keys rm ID [--yes]",
      "apidly ssh-keys on SERVER",
      "apidly ssh-keys attach SERVER KEY_ID",
      "apidly ssh-keys detach SERVER KEY_ID [--yes]",
    ],
    subcommands: [
      "show",
      "add",
      "import",
      "rename",
      "rm",
      "on",
      "attach",
      "detach",
    ],
    options: {
      ...LIST_OPTIONS,
      name: {
        type: "string",
        description:
          "Name for the new key (default: the key comment or file name)",
      },
      site: {
        type: "string",
        description:
          "Where `import` reads the public keys: github (default) or gitlab",
      },
      yes: { type: "boolean", short: "y", description: "Do not ask" },
    },
    async run(ctx, { values, positionals }) {
      const [sub, arg] = positionals;
      const client = api(ctx);
      if (sub === "import") {
        need(positionals, 2, "user name on the code-hosting site");
        noExtra(positionals, 2);
        const res = await importSshKeys(ctx, client, {
          user: /** @type {string} */ (arg),
          site: values.site,
        });
        return emit(ctx, res, () =>
          [
            ...res.added.map(
              (/** @type {any} */ k) =>
                `Added ${k.name} (${k.id}), ${k.fingerprint}`
            ),
            res.skipped > 0
              ? `${res.skipped} already on your account, skipped.`
              : "",
            res.added.length === 0 && res.skipped === 0
              ? `${res.source} publishes no public keys for ${arg}.`
              : "",
          ]
            .filter(Boolean)
            .join("\n")
        );
      }
      if (sub === "add") {
        need(positionals, 2, "public key file (use - for stdin)");
        noExtra(positionals, 2);
        const file = /** @type {string} */ (arg);
        /** @type {string} */
        let text;
        try {
          text =
            file === "-"
              ? await ctx.readStdin()
              : await readFile(expandHome(ctx, file), "utf8");
        } catch (e) {
          throw new CliError(
            `Could not read ${file}: ${/** @type {Error} */ (e).message}`
          );
        }
        const publicKey = text.trim();
        if (!publicKey || publicKey.includes("PRIVATE KEY")) {
          throw new CliError("That is not a public key. Use the .pub file.");
        }
        const comment = publicKey.split(/\s+/)[2];
        const name = String(
          values.name ??
            comment ??
            (file === "-" ? "cli-key" : basename(file).replace(/\.pub$/, ""))
        ).slice(0, 60);
        const { key } = await client.addSshKey({ name, publicKey });
        return emit(
          ctx,
          { key },
          () => `Added ${key.name} (${key.id}), ${key.fingerprint}`
        );
      }
      if (sub === "on" || sub === "attach" || sub === "detach") {
        const [, sid, kid] = positionals;
        need(
          positionals,
          sub === "on" ? 2 : 3,
          sub === "on" ? "server ID" : "server ID and SSH key ID"
        );
        noExtra(positionals, sub === "on" ? 2 : 3);
        if (sub === "detach") {
          await confirm(ctx, values, `Remove key ${kid} from server ${sid}?`);
        }
        const res =
          sub === "attach"
            ? await client.attachSshKey(
                /** @type {string} */ (sid),
                /** @type {string} */ (kid)
              )
            : sub === "detach"
              ? await client.detachSshKey(
                  /** @type {string} */ (sid),
                  /** @type {string} */ (kid)
                )
              : await client.serverSshKeys(/** @type {string} */ (sid));
        return emit(ctx, res, () =>
          [
            res.live
              ? ""
              : "The server could not be asked; ATTACHED is unknown.",
            renderTable(
              ["ID", "NAME", "FINGERPRINT", "ATTACHED"],
              (res.keys ?? []).map((/** @type {any} */ k) => [
                k.id,
                k.name,
                k.fingerprint,
                k.attached ? "yes" : "no",
              ])
            ),
          ]
            .filter(Boolean)
            .join("\n")
        );
      }
      if (sub === "show") {
        need(positionals, 2, "SSH key ID");
        noExtra(positionals, 2);
        const { key } = await client.sshKey(/** @type {string} */ (arg));
        return emit(ctx, { key }, () =>
          [
            `${key.name} (${key.id})`,
            `Fingerprint: ${key.fingerprint}`,
            `Added: ${key.createdAt?.slice(0, 10) ?? "-"}`,
            key.publicKey,
          ].join("\n")
        );
      }
      if (sub === "rename") {
        need(positionals, 3, "SSH key ID and the new name");
        noExtra(positionals, 3);
        const { key } = await client.renameSshKey(
          /** @type {string} */ (arg),
          /** @type {string} */ (positionals[2])
        );
        return emit(ctx, { key }, () => `${key.id}: now called "${key.name}".`);
      }
      if (sub === "rm") {
        need(positionals, 2, "SSH key ID");
        noExtra(positionals, 2);
        await confirm(ctx, values, `Remove SSH key ${arg}?`);
        const res = await client.deleteSshKey(/** @type {string} */ (arg));
        return emit(ctx, res, () => `${arg}: removed.`);
      }
      if (sub !== undefined) {
        throw new UsageError(
          `Unknown ssh-keys command "${sub}". Run \`apidly ssh-keys --help\`.`
        );
      }
      const { items: keys, nextCursor } = await client.sshKeys(
        pageArgs(values)
      );
      emit(ctx, { keys, nextCursor }, () =>
        keys.length === 0
          ? "No SSH keys. Add one with `apidly ssh-keys add ~/.ssh/id_ed25519.pub`."
          : renderTable(
              ["ID", "NAME", "FINGERPRINT", "ADDED"],
              keys.map((/** @type {any} */ k) => [
                k.id,
                k.name,
                k.fingerprint,
                k.createdAt?.slice(0, 10),
              ])
            )
      );
      moreHint(ctx, nextCursor);
    },
  },
  {
    name: "servers",
    summary: "List servers, show one, rename it or read its events",
    routes: {
      create: "deploy",
      deploy: "deploy",
      start: "start",
      stop: "stop",
      restart: "restart",
      reboot: "reboot",
      recreate: "recreate",
      // Deprecated name, routed to a hidden command and left out of the shortcut list.
      recycle: "recycle",
      destroy: "destroy",
      rm: "destroy",
      logs: "logs",
      exec: "exec",
      terminal: "terminal",
      ssh: "ssh",
      scp: "scp",
      automation: "automation",
      reserve: "reserve",
      extend: "extend",
      quote: "quote",
    },
    usage: [
      "apidly servers [--status S[,S]] [--pricing on_demand|interruptible] [--search TEXT] [--tag TAG[,TAG]] [--include-destroyed] [--limit N | --all] [--watch]",
      "apidly servers show ID",
      "apidly servers rename ID LABEL",
      'apidly servers note ID "TEXT" | --clear   (your own note, plain text up to 2,000 characters; stored in Apidly only, never written to the server)',
      "apidly servers tag ID [ID...] [--add TAG ...] [--remove TAG ...]   (several IDs: one call, up to 100 servers)",
      "apidly servers bulk start|stop|restart|destroy ID [ID...] [--force] [--yes]   (one call for up to 100 servers; each gets its own result)",
      "apidly servers bulk start|stop|restart|destroy --tag TAG[,TAG] [--preview] [--force] [--yes]   (every server that carries all the tags, up to 100; --preview lists them and changes nothing)",
      "apidly servers auto-extend ID on|off   (move the server to new hardware shortly before its hardware ends; disk contents are not moved)",
      "apidly servers keep-on-error ID on|off   (on: a fatal error the app prints while starting never closes the server; it stays running and charged)",
      "apidly servers events ID [--limit N | --all]",
      "apidly servers metrics ID [--range 1h|6h|24h|48h]",
      "apidly servers usage ID [--from DATE] [--to DATE]",
      "apidly servers max-price ID [USD_PER_HOUR] [--yes]",
      "apidly servers export ID [-f FILE.json]   (the launch settings as a file for `apidly deploy -f`; secret values are never written)",
      "apidly servers wait ID [--for running|stopped|destroyed] [--timeout SECONDS]   (for scripts: exit 0 once the server is there, 1 when it cannot get there)",
      "apidly servers benchmark ID [-i KEYFILE] [--budget SECONDS] [--no-save] [--print]   (runs our standard GPU benchmark over your SSH, about 4 minutes, and compares it with our measured median; needs python3 and PyTorch on the server)",
      "apidly servers benchmarks ID   (benchmarks recorded for the server, newest first)",
      "apidly servers create|start|stop|restart|reboot|recreate|destroy|logs|exec|ssh|scp|automation|reserve|extend|quote ...   (same as the top-level commands)",
    ],
    subcommands: [
      "show",
      "rename",
      "note",
      "tag",
      "bulk",
      "auto-extend",
      "keep-on-error",
      "events",
      "metrics",
      "usage",
      "max-price",
      "export",
      "wait",
      "benchmark",
      "benchmarks",
    ],
    options: {
      ...LIST_OPTIONS,
      file: {
        type: "string",
        short: "f",
        description:
          "export: write the launch file to FILE (default: print it; - also prints)",
      },
      from: { type: "string", description: "usage: first day (YYYY-MM-DD)" },
      to: { type: "string", description: "usage: last day (YYYY-MM-DD)" },
      "include-destroyed": {
        type: "boolean",
        description: "Include destroyed servers",
      },
      status: {
        type: "string",
        description:
          "Only these statuses, comma-separated (running, stopped, interrupted, error, ...); destroyed also lists destroyed servers",
      },
      pricing: {
        type: "string",
        description: "Only on_demand or interruptible servers",
      },
      search: {
        type: "string",
        description:
          "Only servers whose ID, label, GPU model, note or a tag contains TEXT",
      },
      range: {
        type: "string",
        description: "metrics: 1h (default), 6h, 24h or 48h",
      },
      tag: {
        type: "string",
        multiple: true,
        description:
          "Only servers that carry every one of these tags (repeat or comma-separate)",
      },
      add: {
        type: "string",
        multiple: true,
        description: "tag: add this tag, repeatable (up to 10 tags per server)",
      },
      remove: {
        type: "string",
        multiple: true,
        description: "tag: remove this tag, repeatable",
      },
      clear: { type: "boolean", description: "note: remove the note" },
      force: {
        type: "boolean",
        description:
          "bulk: stop, restart or destroy even while a copy or backup on the server is unfinished",
      },
      watch: {
        type: "boolean",
        description: "List: redraw the list every 5 seconds until Ctrl-C",
      },
      for: {
        type: "string",
        description:
          "wait: the state to wait for, running (default), stopped or destroyed",
      },
      timeout: {
        type: "string",
        description: "wait: give up after this many seconds (default 600)",
      },
      budget: {
        type: "string",
        description:
          "benchmark: seconds the tests may take, 60 to 900 (default 240)",
      },
      identity: {
        type: "string",
        short: "i",
        description: "benchmark: private key file passed to ssh -i",
      },
      "no-save": {
        type: "boolean",
        description: "benchmark: print the result without recording it",
      },
      print: {
        type: "boolean",
        description: "benchmark: print the ssh command instead of running it",
      },
      preview: {
        type: "boolean",
        description:
          "bulk --tag: list the servers the tags select and change nothing",
      },
      yes: { type: "boolean", short: "y", description: "Do not ask" },
    },
    async run(ctx, { values, positionals }) {
      const [sub, id] = positionals;
      const client = api(ctx);
      if (sub === "benchmark" || sub === "benchmarks") {
        need(positionals, 2, "server ID");
        noExtra(positionals, 2);
        return sub === "benchmark"
          ? runBenchmark(ctx, /** @type {string} */ (id), values)
          : listBenchmarks(ctx, /** @type {string} */ (id));
      }
      if (sub === "wait") {
        need(positionals, 2, "server ID");
        noExtra(positionals, 2);
        const target = String(values.for ?? "running");
        if (!["running", "stopped", "destroyed"].includes(target)) {
          throw new UsageError("--for must be running, stopped or destroyed.");
        }
        if (values.timeout !== undefined) {
          const t = toNumber(values.timeout, "--timeout");
          if (!(Number.isInteger(t) && t >= 1 && t <= 86_400)) {
            throw new UsageError(
              "--timeout must be a whole number of seconds from 1 to 86400."
            );
          }
        }
        const server = await waitForServer(
          ctx,
          /** @type {string} */ (id),
          target,
          values
        );
        return emit(ctx, { server }, () => `${server.id} is ${server.status}.`);
      }
      if (sub === "export") {
        need(positionals, 2, "server ID");
        noExtra(positionals, 2);
        const res = await client.serverLaunchFile(/** @type {string} */ (id));
        const notes = launchFileNotes(res);
        if (values.file && values.file !== "-") {
          await writeFile(values.file, `${toJson(res.launchFile)}\n`);
          return emit(ctx, { file: values.file, ...res }, () =>
            [`Wrote ${values.file}`, ...notes].join("\n")
          );
        }
        for (const line of notes) {
          ctx.err(line);
        }
        return ctx.out(toJson(res.launchFile));
      }
      if (sub === "note") {
        need(positionals, 2, "server ID");
        noExtra(positionals, 3);
        const text = positionals[2];
        if (values.clear ? text !== undefined : text === undefined) {
          throw new UsageError("Pass the note text in quotes, or --clear.");
        }
        if (text !== undefined && text.length > 2000) {
          throw new UsageError("A note can have at most 2,000 characters.");
        }
        const { server } = await client.setServerNote(
          /** @type {string} */ (id),
          values.clear ? null : /** @type {string} */ (text)
        );
        return emit(ctx, { server }, () =>
          server.note ? `${server.id}: note saved.` : `${server.id}: no note.`
        );
      }
      if (sub === "max-price") {
        need(positionals, 2, "server ID");
        noExtra(positionals, 3);
        const sid = /** @type {string} */ (id);
        if (positionals[2] === undefined) {
          const res = await client.serverMaxPrice(sid);
          return emit(ctx, res, () =>
            res.maxHourlyPriceMicros === null
              ? `${sid} is not interruptible, so it has no maximum price.`
              : [
                  `Maximum price: ${rate(res.maxHourlyPriceUsd)} per hour of compute`,
                  `Can be raised to: ${rate(res.limitHourlyPriceUsd)} per hour`,
                ].join("\n")
          );
        }
        const micros = usdToMicros(positionals[2], "USD_PER_HOUR");
        await confirm(
          ctx,
          values,
          `Raise the maximum price of ${sid} to ${rate(positionals[2])} per hour of compute?`
        );
        const { server } = await client.raiseServerMaxPrice(sid, micros);
        return emit(
          ctx,
          { server },
          () =>
            `${server.id}: maximum price is now ${rate(server.maxHourlyPriceUsd)} per hour of compute.`
        );
      }
      if (sub === "show") {
        need(positionals, 2, "server ID");
        noExtra(positionals, 2);
        const { server } = await client.server(/** @type {string} */ (id));
        return emit(ctx, { server }, () => serverDetail(server));
      }
      if (sub === "rename") {
        need(positionals, 3, "server ID and the new label");
        noExtra(positionals, 3);
        const { server } = await client.renameServer(
          /** @type {string} */ (id),
          /** @type {string} */ (positionals[2])
        );
        return emit(
          ctx,
          { server },
          () => `${server.id}: now called "${server.label}".`
        );
      }
      if (sub === "bulk") {
        const action = positionals[1];
        if (!BULK_ACTIONS.includes(/** @type {string} */ (action))) {
          throw new UsageError(
            "Name the action: apidly servers bulk start|stop|restart|destroy ID [ID...] (or --tag TAG)"
          );
        }
        const byTags = tagList(values.tag, "--tag");
        if (byTags.length > 0) {
          noExtra(positionals, 2);
          const sel = {
            action,
            tags: byTags,
            ...(values.force ? { force: true } : {}),
          };
          const dry = await client.bulkServerAction({ ...sel, dryRun: true });
          const list = dry.matched
            .map(
              (/** @type {any} */ m) => `  ${m.id}  ${m.label}  (${m.status})`
            )
            .join("\n");
          if (values.preview || dry.matched.length === 0) {
            return emit(ctx, dry, () =>
              dry.matched.length
                ? `${dry.matched.length} server${dry.matched.length === 1 ? "" : "s"} carry ${byTags.join(", ")}:\n${list}`
                : `No server carries ${byTags.join(", ")}. Nothing to do.`
            );
          }
          const n = dry.matched.length;
          if (!values.yes) {
            if (!ctx.interactive) {
              throw new UsageError(
                "Not a terminal. Pass --yes to act without asking, or --preview to list the servers."
              );
            }
            ctx.err(list);
            const typed = await ctx.ask(
              action === "destroy"
                ? `This deletes these ${n} server${n === 1 ? "" : "s"} and ${n === 1 ? "its disk" : "their disks"} and cannot be undone. Type the number ${n} to confirm: `
                : `${action} these ${n} server${n === 1 ? "" : "s"}? Type the number ${n} to confirm: `
            );
            if (typed !== String(n)) {
              throw new CliError("Cancelled. Nothing was touched.");
            }
          }
          // Act on exactly the servers the person confirmed, not on whatever the tags match a moment later.
          const res = await client.bulkServerAction({
            action,
            serverIds: dry.matched.map((/** @type {any} */ m) => m.id),
            ...(values.force ? { force: true } : {}),
          });
          emit(ctx, res, () =>
            res.results
              .map((/** @type {any} */ r) =>
                r.ok
                  ? `${r.id}: ${r.status}.`
                  : `${r.id}: not changed. ${r.error.message}`
              )
              .join("\n")
          );
          if (res.failed > 0) {
            throw new CliError(
              `${res.failed} of ${res.results.length} servers were not changed.`
            );
          }
          return;
        }
        need(positionals, 3, "server ID");
        const ids = [...new Set(positionals.slice(2))];
        if (ids.length > 100) {
          throw new UsageError("At most 100 servers in one call.");
        }
        if (action === "destroy" && !values.yes) {
          if (!ctx.interactive) {
            throw new UsageError(
              "Not a terminal. Pass --yes to destroy without asking."
            );
          }
          const typed = await ctx.ask(
            `This deletes ${ids.length} server${ids.length === 1 ? "" : "s"} (${ids.join(", ")}) and ${ids.length === 1 ? "its disk" : "their disks"} and cannot be undone. Type the number ${ids.length} to confirm: `
          );
          if (typed !== String(ids.length)) {
            throw new CliError("Cancelled. Nothing was touched.");
          }
        }
        const res = await client.bulkServerAction({
          action,
          serverIds: ids,
          ...(values.force ? { force: true } : {}),
        });
        emit(ctx, res, () =>
          res.results
            .map((/** @type {any} */ r) =>
              r.ok
                ? `${r.id}: ${r.status}.`
                : `${r.id}: not changed. ${r.error.message}`
            )
            .join("\n")
        );
        if (res.failed > 0) {
          throw new CliError(
            `${res.failed} of ${res.results.length} servers were not changed.`
          );
        }
        return;
      }
      if (sub === "tag") {
        need(positionals, 2, "server ID");
        const addTags = tagList(values.add, "--add");
        const removeTags = tagList(values.remove, "--remove");
        if (addTags.length === 0 && removeTags.length === 0) {
          throw new UsageError("Pass --add TAG and/or --remove TAG.");
        }
        const ids = /** @type {string[]} */ (positionals.slice(1));
        if (ids.length > 1) {
          if (ids.length > 100) {
            throw new UsageError("At most 100 servers in one call.");
          }
          const res = await client.tagServers({
            serverIds: ids,
            ...(addTags.length ? { addTags } : {}),
            ...(removeTags.length ? { removeTags } : {}),
          });
          emit(ctx, res, () =>
            res.results
              .map((/** @type {any} */ r) =>
                r.ok
                  ? `${r.id}: tags are now ${r.tags.length ? r.tags.join(", ") : "(none)"}.`
                  : `${r.id}: not changed. ${r.error.message}`
              )
              .join("\n")
          );
          if (res.failed > 0) {
            throw new CliError(
              `${res.failed} of ${res.results.length} servers were not changed.`
            );
          }
          return;
        }
        const { server } = await client.tagServer(/** @type {string} */ (id), {
          ...(addTags.length ? { addTags } : {}),
          ...(removeTags.length ? { removeTags } : {}),
        });
        return emit(
          ctx,
          { server },
          () =>
            `${server.id}: tags are now ${server.tags?.length ? server.tags.join(", ") : "(none)"}.`
        );
      }
      if (sub === "keep-on-error") {
        need(positionals, 3, "server ID and on or off");
        noExtra(positionals, 3);
        const state = positionals[2];
        if (state !== "on" && state !== "off") {
          throw new UsageError("Say on or off.");
        }
        const { server } = await client.setServerKeepOnStartError(
          /** @type {string} */ (id),
          state === "on"
        );
        return emit(
          ctx,
          { server },
          () =>
            `${server.id}: ${server.keepOnStartError ? "a start error no longer closes this server; it is reported and the server keeps running." : "a fatal start error closes this server again."}`
        );
      }
      if (sub === "auto-extend") {
        need(positionals, 3, "server ID and on or off");
        noExtra(positionals, 3);
        const state = positionals[2];
        if (state !== "on" && state !== "off") {
          throw new UsageError("Say on or off.");
        }
        const { server } = await client.setServerAutoExtend(
          /** @type {string} */ (id),
          state === "on"
        );
        return emit(
          ctx,
          { server },
          () =>
            `${server.id}: automatic move is ${server.autoExtend ? "on. Disk contents are not moved." : "off."}`
        );
      }
      if (sub === "usage") {
        need(positionals, 2, "server ID");
        noExtra(positionals, 2);
        const res = await client.serverUsage(/** @type {string} */ (id), {
          from: values.from,
          to: values.to,
        });
        return emit(ctx, res, () =>
          [
            res.usage.length === 0
              ? "No charges in this range."
              : renderTable(
                  ["HOUR (UTC)", "KIND", "SECONDS", "CHARGE"],
                  res.usage.map((/** @type {any} */ u) => [
                    String(u.periodStart ?? "")
                      .slice(0, 16)
                      .replace("T", " "),
                    u.kind,
                    u.seconds,
                    money(u.priceUsd),
                  ])
                ),
            `Compute ${money(res.totals.computeUsd)}, storage ${money(res.totals.storageUsd)}, data transfer ${money(res.totals.transferUsd)}, total ${money(res.totals.totalUsd)}`,
          ].join("\n")
        );
      }
      if (sub === "metrics") {
        need(positionals, 2, "server ID");
        noExtra(positionals, 2);
        const range = values.range ?? "1h";
        if (!["1h", "6h", "24h", "48h"].includes(range)) {
          throw new UsageError("--range must be 1h, 6h, 24h or 48h.");
        }
        const { samples, current } = await client.serverMetrics(
          /** @type {string} */ (id),
          range
        );
        const pct = (/** @type {number | null | undefined} */ n) =>
          n === null || n === undefined ? "" : `${Math.round(n)}%`;
        const mb = (/** @type {number | null | undefined} */ n) =>
          n === null || n === undefined
            ? ""
            : `${n < 10_240 ? (n / 1024).toFixed(1) : Math.round(n / 1024)} GB`;
        return emit(ctx, { samples, current }, () =>
          samples.length === 0
            ? "No samples in this range."
            : renderTable(
                ["TIME (UTC)", "CPU", "RAM", "GPU", "VRAM", "TEMP", "DISK"],
                samples.map((/** @type {any} */ m) => [
                  m.at?.slice(0, 19).replace("T", " "),
                  pct(m.cpuUtilPct),
                  mb(m.ramUsedMb),
                  pct(m.gpuUtilPct),
                  mb(m.gpuMemUsedMb),
                  m.gpuTempC === null || m.gpuTempC === undefined
                    ? ""
                    : `${m.gpuTempC} C`,
                  pct(m.diskUsedPct),
                ])
              )
        );
      }
      if (sub === "events") {
        need(positionals, 2, "server ID");
        noExtra(positionals, 2);
        const { items: events, nextCursor } = await client.serverEvents(
          /** @type {string} */ (id),
          pageArgs(values)
        );
        emit(ctx, { events, nextCursor }, () =>
          events.length === 0
            ? "No events."
            : renderTable(
                ["TIME (UTC)", "TYPE", "BY", "MESSAGE"],
                events.map((/** @type {any} */ e) => [
                  e.createdAt?.slice(0, 19).replace("T", " "),
                  e.type,
                  e.actorType,
                  e.message,
                ])
              )
        );
        return moreHint(ctx, nextCursor);
      }
      if (sub !== undefined) {
        throw new UsageError(
          `Unknown servers command "${sub}". Run \`apidly servers --help\`.`
        );
      }
      if (values.watch && ctx.output !== "table") {
        throw new UsageError(
          "--watch redraws a table and cannot be combined with --json or --output. Poll the list from a script instead."
        );
      }
      const listOnce = async () => {
        const { items: servers, nextCursor } = await client.servers(
          {
            includeDestroyed: values["include-destroyed"],
            status: values.status,
            pricing: values.pricing,
            q: values.search,
            tag: values.tag
              ? tagList(values.tag, "--tag").join(",")
              : undefined,
          },
          pageArgs(values)
        );
        emit(ctx, { servers, nextCursor }, () =>
          servers.length === 0
            ? "No servers yet. Deploy one with `apidly deploy`."
            : renderTable(
                ["ID", "LABEL", "STATUS", "GPU", "PRICE/H", "CREATED (UTC)"],
                servers.map(serverRow)
              )
        );
        moreHint(ctx, nextCursor);
      };
      if (!values.watch) {
        return listOnce();
      }
      // Redraw every few seconds until Ctrl-C (like `logs --follow`); nothing is changed.
      // The screen is cleared only when stdout is the terminal too: `servers --watch > file` gets no escape codes.
      while (true) {
        if (ctx.tty && process.stdout.isTTY) {
          ctx.out("\x1b[H\x1b[2J");
        }
        ctx.out(
          `${new Date().toISOString().slice(11, 19)} UTC, refreshed every ${WATCH_SECONDS} seconds (Ctrl-C stops)`
        );
        await listOnce();
        await ctx.sleep(WATCH_SECONDS * 1000);
      }
    },
  },
  {
    name: "deploy",
    aliases: ["launch"],
    summary: "Request a new server",
    usage: [
      "apidly deploy -f FILE.json [--label L] [--env K=V ...] [...any option below overrides the file]   (a launch file from `apidly servers export ID`)",
      "apidly deploy --plan SLUG --template SLUG [--disk GB] [--ssh-key ID ...] [--label L] [--tag TAG ...] [--env K=V ...] [--env-file FILE] [--var-set NAME ...] [--interruptible] [--web-terminal] [--self-stop] [--fallback-plan SLUG ...] [--volume ID --mount PATH] [--count N] [--wait] [--idempotency-key KEY] [--expected-price USD] [--yes] [--dry-run]",
      "  placement: [--region na|eu|ap|other] [--hosting TIER] [--reliability LEVEL] [--min-cpu N] [--min-ram GB] [--min-down MBPS] [--min-up MBPS] [--min-cuda MAJOR] [--direct-ports] [--cpu FAMILY] [--min-disk-speed MBPS] [--min-pcie GBPS] [--static-ip]",
    ],
    options: {
      file: {
        type: "string",
        short: "f",
        description:
          "Launch file (a `POST /servers` body, such as the one `apidly servers export ID` writes; - for stdin); options given as well win",
      },
      plan: {
        type: "string",
        description: "Plan slug or id (see `apidly plans`)",
      },
      template: {
        type: "string",
        description: "Template slug or id (see `apidly templates`)",
      },
      disk: {
        type: "string",
        description:
          "Disk in GB (default: the larger of plan minimum and template default)",
      },
      "ssh-key": {
        type: "string",
        multiple: true,
        description: "SSH key id, repeatable (see `apidly ssh-keys`)",
      },
      label: {
        type: "string",
        description: "Server label, up to 60 characters",
      },
      count: {
        type: "string",
        description:
          "Launch N identical servers at once, 1 to 10 (named LABEL-1 ... LABEL-N); the balance must cover all of them",
      },
      tag: {
        type: "string",
        multiple: true,
        description: "Tag for the new server, repeatable (up to 10)",
      },
      env: {
        type: "string",
        multiple: true,
        description: "Environment variable KEY=VALUE, repeatable",
      },
      "env-file": {
        type: "string",
        description:
          "Read KEY=VALUE lines from FILE (- for stdin); --env wins. For stdin write `--envfile -`: the same option, because newer Node reads `--env-file` itself.",
      },
      "var-set": {
        type: "string",
        multiple: true,
        description:
          "Attach a saved variable set (id or name, `apidly variable-sets`), repeatable up to 5; a later one wins, --env wins over all",
      },
      interruptible: {
        type: "boolean",
        description:
          "Cheaper price; the server can be interrupted (stopped) when the capacity is needed",
      },
      "on-demand": {
        type: "boolean",
        description: "Fixed price, never interrupted (the default)",
      },
      "web-terminal": {
        type: "boolean",
        description:
          "Also run a browser terminal on the server (only where the platform offers it; read it with `apidly terminal ID`)",
      },
      vm: {
        type: "boolean",
        description:
          "Launch a full VM (a whole operating system, reached by SSH only; on some GPU plans, on-demand). Without --template it uses ubuntu-22-04-vm",
      },
      "self-stop": {
        type: "boolean",
        description:
          "Give the server a key (GPU_SERVER_KEY) that can only stop or destroy this server, so a script can end it when done",
      },
      "expected-price": EXPECTED_PRICE,
      "dry-run": {
        type: "boolean",
        description:
          "Check the request and show its price per hour (and anything that would refuse it, such as a low balance); creates nothing",
      },
      ...CONSTRAINT_OPTIONS,
      "fallback-plan": {
        type: "string",
        multiple: true,
        description:
          "Plan slug or id to try when the main plan has no hardware, repeatable (up to 2)",
      },
      volume: { type: "string", description: "Persistent volume id to mount" },
      mount: { type: "string", description: "Mount path for --volume" },
      "idempotency-key": {
        type: "string",
        description: "Reuse to make a retry safe (default: random)",
      },
      ...WAIT_OPTIONS,
      yes: {
        type: "boolean",
        short: "y",
        description: "Do not ask for confirmation",
      },
    },
    async run(ctx, { values: given }) {
      // A launch file fills what the options leave out; every option given on the command line wins.
      const file = given.file ? await readLaunchFile(ctx, given.file) : null;
      const values = file ? launchFileValues(file, given) : given;
      if (!values.plan) {
        throw new UsageError("--plan SLUG is required. See `apidly plans`.");
      }
      const templateRef =
        values.template ?? (values.vm ? "ubuntu-22-04-vm" : undefined);
      if (!templateRef) {
        throw new UsageError(
          "--template SLUG is required. See `apidly templates`."
        );
      }
      const constraints =
        buildConstraints(values) ??
        (file?.constraints && typeof file.constraints === "object"
          ? file.constraints
          : undefined);
      const deployTags = tagList(values.tag, "--tag");
      if (values.interruptible && values["on-demand"]) {
        throw new UsageError("Use --interruptible or --on-demand, not both.");
      }
      const client = api(ctx);
      const [{ items: plans }, { items: templates }] = await Promise.all([
        client.plans({}),
        client.templates({}),
      ]);
      const plan = plans.find(
        (/** @type {any} */ p) => p.slug === values.plan || p.id === values.plan
      );
      if (!plan) {
        throw new CliError(
          `No plan "${values.plan}". Run \`apidly plans\` to see the slugs.`
        );
      }
      const template = templates.find(
        (/** @type {any} */ t) => t.slug === templateRef || t.id === templateRef
      );
      if (!template) {
        throw new CliError(
          `No template "${templateRef}". Run \`apidly templates\` to see the slugs.`
        );
      }
      const vm = template.kind === "vm";
      if (values.vm && !vm) {
        throw new UsageError(
          `--vm: template "${template.slug}" is a container, not a VM template. Run \`apidly templates\` and pick a "(VM)" one.`
        );
      }
      if (
        vm &&
        (values.interruptible || values["web-terminal"] || values.volume)
      ) {
        throw new UsageError(
          "A full VM is on-demand and SSH only: drop --interruptible, --web-terminal and --volume."
        );
      }
      // With --fallback-plan the platform tries the next plan itself. Without it the API refuses an out-of-stock plan
      // (nothing is created) and names available plans like it, which become "Try instead" lines.
      const listedOutOfStock =
        plan.availability === "unavailable" &&
        (values["fallback-plan"] ?? []).length === 0;
      const diskGb =
        values.disk === undefined
          ? Math.max(plan.diskGb, template.defaultDiskGb ?? 0)
          : Math.trunc(toNumber(values.disk, "--disk"));
      /** @type {string[]} */
      let sshKeyIds = values["ssh-key"] ?? [];
      if (sshKeyIds.length === 0) {
        // The organization's default keys (`apidly org defaults`), when it chose some.
        const defaults = await client
          .orgDefaults()
          .then((/** @type {any} */ r) => r.defaults)
          .catch(() => null);
        if (defaults?.sshKeyIds?.length) {
          sshKeyIds = defaults.sshKeyIds;
          ctx.err(
            `Using the organization's default SSH keys: ${sshKeyIds.join(", ")}`
          );
        }
      }
      if (sshKeyIds.length === 0 && template.launchMode === "ssh") {
        const { items: keys } = await client.sshKeys({});
        if (keys.length === 1) {
          sshKeyIds = [keys[0].id];
          ctx.err(`Using your only SSH key: ${keys[0].name} (${keys[0].id})`);
        } else {
          throw new CliError(
            "This template needs an SSH key. Pass --ssh-key ID (see `apidly ssh-keys`)."
          );
        }
      }
      // A label the person typed is checked as typed (the API refuses one over 60 characters); only the made-up
      // default is shortened.
      const label =
        values.label === undefined
          ? `${plan.slug}-${template.slug}`.slice(0, 60)
          : String(values.label);
      const count =
        values.count === undefined ? 1 : toNumber(values.count, "--count");
      if (!Number.isInteger(count) || count < 1 || count > 10) {
        throw new UsageError("--count: a whole number from 1 to 10.");
      }
      if (count > 1 && values.volume) {
        throw new UsageError(
          "--count: a volume is mounted by one server only. Drop --volume or --count."
        );
      }
      const env = {
        ...(file?.env && typeof file.env === "object" ? file.env : {}),
        ...(values["env-file"]
          ? parseEnvFile(await readText(ctx, values["env-file"]))
          : {}),
        ...parseEnvPairs(values.env ?? []),
      };
      // Refused here, before anything is sent, with the API's own sentence for each wrong value.
      const preflight = launchInputProblems({ diskGb, env, label });
      if (preflight.length > 0) {
        throw new UsageError(preflight.join("\n"));
      }
      if (values.interruptible && values["on-demand"]) {
        throw new UsageError("Use --interruptible or --on-demand, not both.");
      }
      const fallbackSpecs = values["fallback-plan"] ?? [];
      if (fallbackSpecs.length > 2) {
        throw new UsageError("--fallback-plan: at most 2 plans.");
      }
      const fallbackPlans = fallbackSpecs.map((/** @type {string} */ spec) => {
        const fb = plans.find(
          (/** @type {any} */ p) => p.slug === spec || p.id === spec
        );
        if (!fb) {
          throw new CliError(
            `No plan "${spec}" for --fallback-plan. Run \`apidly plans\` to see the slugs.`
          );
        }
        return fb;
      });
      const fallbackPlanIds = fallbackPlans.map((/** @type {any} */ p) => p.id);
      // The price the request is sent with: today's, for the region and hosting it needs, and the highest one that a
      // fallback plan could cost.
      const pricing = values.interruptible ? "interruptible" : "on_demand";
      const needs = needsOf(template, constraints);
      const listed = listedPrice(plan, diskGb, pricing, needs);
      const highest = fallbackPlans.reduce(
        (/** @type {bigint} */ most, /** @type {any} */ p) => {
          const total = listedPrice(p, diskGb, pricing, needs)?.total ?? 0n;
          return total > most ? total : most;
        },
        listed?.total ?? 0n
      );
      const summary = [
        `Plan:      ${plan.gpuCount}x ${plan.gpuModel} (${plan.slug})`,
        `Template:  ${template.name} (${template.slug})`,
        ...(vm
          ? ["Kind:      full VM (SSH only; can take several minutes to start)"]
          : []),
        `Disk:      ${diskGb} GB`,
        count > 1
          ? `Labels:    ${label}-1 ... ${label}-${count} (${count} servers)`
          : `Label:     ${label}`,
        ...(deployTags.length ? [`Tags:      ${deployTags.join(", ")}`] : []),
        listed
          ? `Price:     ${rate(microsToUsd(String(listed.compute)))} per hour while running, plus ${rate(microsToUsd(String(listed.storage)))} per hour for storage while the server exists${count > 1 ? " (each)" : ""}`
          : "Price:     not listed for this pricing",
        ...(highest > (listed?.total ?? 0n)
          ? [
              `At most:   ${rate(microsToUsd(String(highest)))} per hour if a fallback plan is used`,
            ]
          : []),
        ...(listedOutOfStock
          ? [
              `Note:      plan ${plan.slug} is listed as out of stock; the request is likely to be refused.`,
            ]
          : []),
      ].join("\n");
      if (!(values.yes || values["dry-run"])) {
        if (!ctx.interactive) {
          throw new UsageError(
            "Not a terminal. Pass --yes to deploy without asking."
          );
        }
        await assertKeyMay(ctx, "servers.deploy", "start servers");
        ctx.err(summary);
        const a = (await ctx.ask("Deploy? [y/N] ")).toLowerCase();
        if (a !== "y" && a !== "yes") {
          throw new CliError("Cancelled. Nothing was deployed.");
        }
      }
      if (values.mount && !values.volume) {
        throw new UsageError("--mount needs --volume ID.");
      }
      // Saved variable sets: the launch file's `variableSetIds`, then --var-set (both kept, in that order).
      const varSets = [
        ...new Set([
          ...(Array.isArray(file?.variableSetIds)
            ? file.variableSetIds.map(String)
            : []),
          ...(values["var-set"] ?? []),
        ]),
      ];
      if (varSets.length > 5) {
        throw new UsageError("--var-set: at most 5 variable sets.");
      }
      // The other arguments of this command, repeated in the "Try instead" commands (variables and tags are not shown).
      const retryArgs = [
        "--template",
        template.slug ?? template.id,
        "--disk",
        String(diskGb),
        ...sshKeyIds.flatMap((k) => ["--ssh-key", k]),
        ...(values.interruptible ? ["--interruptible"] : []),
        ...(values["self-stop"] ? ["--self-stop"] : []),
      ];
      const tryInstead = (/** @type {any} */ alternatives) => {
        const lines = tryInsteadLines(alternatives, plans, retryArgs);
        return lines.length &&
          (Object.keys(env).length > 0 || deployTags.length > 0)
          ? [...lines, "  (add your --env and --tag options again)"]
          : lines;
      };
      const body = {
        planId: plan.id,
        templateId: template.id,
        label,
        diskGb,
        sshKeyIds,
        env,
        ...(vm ? { kind: "vm" } : {}),
        ...(deployTags.length ? { tags: deployTags } : {}),
        ...(constraints ? { constraints } : {}),
        ...(values.interruptible ? { pricing: "interruptible" } : {}),
        ...(values["web-terminal"] ? { webTerminal: true } : {}),
        ...(values["self-stop"] ? { allowSelfStop: true } : {}),
        ...(fallbackPlanIds.length ? { fallbackPlanIds } : {}),
        ...(values.volume
          ? { volumeId: values.volume, volumeMountPath: values.mount }
          : {}),
        ...(varSets.length ? { variableSetIds: varSets } : {}),
        ...(file?.automation && typeof file.automation === "object"
          ? { automation: file.automation }
          : {}),
        ...(count > 1 ? { count } : {}),
      };
      if (values["dry-run"]) {
        const out = await client.estimateServer(body);
        emit(ctx, out, () =>
          estimateLines(out.quote, plan, template).join("\n")
        );
        return;
      }
      const key = idempotencyKey(values["idempotency-key"]);
      const { status, data } = await atShownPrice(
        ctx,
        values,
        shownOf(listed, highest),
        (price) => client.deploy({ ...body, ...price }, key)
      ).catch((/** @type {unknown} */ e) => {
        if (e instanceof ApiError && e.code === "plan_unavailable") {
          e.hints.push(...tryInstead(e.alternatives));
        }
        throw e;
      });
      if (Array.isArray(data.servers)) {
        await deployBatchResult(ctx, data, values, key);
        return;
      }
      if (data.deployment?.status === "failed") {
        // The launch failed at once (no hardware): nothing runs and nothing is charged.
        throw new CliError(
          [
            `Request ${data.deployment.id} failed (${data.deployment.reason ?? "no_capacity"}). No server was created and nothing is charged.`,
            ...tryInstead(data.deployment.alternatives),
          ].join("\n"),
          NO_CAPACITY
        );
      }
      if (data.automation?.fromDefaults && ctx.output === "table") {
        const h = data.automation.rules?.maxRuntimeHours;
        ctx.err(
          `The organization's default automatic stop applies: it stops after ${h} hour${h === 1 ? "" : "s"} of running.`
        );
      }
      if (values.wait && data.server) {
        data.server = await waitForServer(
          ctx,
          data.server.id,
          "running",
          values
        );
      }
      emit(ctx, data, () => {
        if (status === 202 || data.deployment?.status === "pending_approval") {
          return reviewLines(data.deployment.id, data.review).join("\n");
        }
        if (values.wait) {
          return `Server ${data.server.id} is running.\nConnect with \`apidly ssh ${data.server.id}\`${values["web-terminal"] ? ` or open the browser terminal with \`apidly terminal ${data.server.id}\`` : ""}.`;
        }
        return `Server ${data.server.id} is provisioning (${data.server.status}).\nWatch it with \`apidly servers show ${data.server.id}\`, then \`apidly ssh ${data.server.id}\`.`;
      });
    },
  },
  ...[
    ["start", "start", "Start stopped servers"],
    [
      "stop",
      "stop",
      "Stop running servers (the disk is kept and still billed)",
    ],
    ["restart", "restart", "Restart servers"],
    [
      "reboot",
      "restart",
      "Reboot servers (same as restart; --hard stops them first and starts them again)",
    ],
    [
      "recreate",
      "recreate",
      "Erase every file on servers, /workspace included, and recreate them from a freshly pulled image (asks first)",
    ],
    // Deprecated name of `recreate` (calls the deprecated path POST /servers/{id}/recycle); hidden from help.
    [
      "recycle",
      "recycle",
      "Deprecated name of `apidly recreate`: erase every file on servers and recreate them (asks first)",
      true,
    ],
  ].map(
    /** @returns {Command} */ ([name, action, summary, hidden]) => ({
      name: /** @type {string} */ (name),
      summary: /** @type {string} */ (summary),
      ...(hidden ? { hidden: true } : {}),
      usage: [
        `apidly ${name} ID [ID...]${name === "reboot" ? " [--hard]" : ""}${action === "recreate" || action === "recycle" ? " [--yes]" : ""}${name === "restart" || name === "reboot" || action === "recreate" || action === "recycle" ? "" : " [--wait] [--timeout SECONDS]"}`,
        ...(name === "stop"
          ? ["apidly stop --all [--older-than 2h] [--yes] [--wait]"]
          : []),
      ],
      options:
        name === "reboot"
          ? {
              hard: {
                type: "boolean",
                description:
                  "Stop the server and start it again (the next minute job starts it), a cleaner restart; files, /workspace included, are kept",
              },
            }
          : action === "recreate" || action === "recycle"
            ? {
                yes: {
                  type: "boolean",
                  short: "y",
                  description:
                    "Skip the typed confirmation (needed when not run in a terminal)",
                },
              }
            : name === "restart"
              ? {}
              : name === "stop"
                ? { ...WAIT_OPTIONS, ...ALL_OPTIONS }
                : { ...WAIT_OPTIONS },
      async run(ctx, { values, positionals }) {
        const client = api(ctx);
        if (values.all) {
          if (positionals.length) {
            throw new UsageError("Use server IDs or --all, not both.");
          }
          return runForAll(ctx, values, "stop", (ids) =>
            eachServer(ctx, ids, async (id) => {
              let { server } = await client.serverAction(id, "stop");
              if (values.wait) {
                server = await waitForServer(ctx, server.id, "stopped", values);
              }
              return server;
            })
          );
        }
        if (values["older-than"] !== undefined) {
          throw new UsageError("--older-than goes with --all.");
        }
        need(positionals, 1, "server ID (or --all)");
        if (action === "recreate" || action === "recycle") {
          await confirmRecreate(ctx, values, positionals);
        }
        await eachServer(ctx, positionals, async (id) => {
          let { server } =
            action === "recreate"
              ? await client.recreate(id)
              : action === "recycle"
                ? await client.recycle(id)
                : name === "reboot" && values.hard
                  ? await client.hardReboot(id)
                  : await client.serverAction(
                      id,
                      /** @type {string} */ (action)
                    );
          if (values.wait) {
            server = await waitForServer(
              ctx,
              server.id,
              action === "stop" ? "stopped" : "running",
              values
            );
          }
          return server;
        });
      },
    })
  ),
  {
    name: "destroy",
    summary: "Delete servers and their disks (cannot be undone)",
    usage: [
      "apidly destroy ID [ID...] [--ignore-transfers] [--yes]",
      "apidly destroy --all [--older-than 2h] [--ignore-transfers] [--yes]",
    ],
    options: {
      ...ALL_OPTIONS,
      "ignore-transfers": {
        type: "boolean",
        description:
          "Delete even while a backup or copy of the server is unfinished",
      },
      yes: {
        type: "boolean",
        short: "y",
        description: "Skip the typed confirmation",
      },
    },
    async run(ctx, { values, positionals }) {
      if (values.all) {
        if (positionals.length) {
          throw new UsageError("Use server IDs or --all, not both.");
        }
        const client = api(ctx);
        return runForAll(ctx, values, "destroy", (ids) =>
          eachServer(
            ctx,
            ids,
            async (id) =>
              (
                await client.destroy(id, {
                  force: !!values["ignore-transfers"],
                })
              ).server
          )
        );
      }
      if (values["older-than"] !== undefined) {
        throw new UsageError("--older-than goes with --all.");
      }
      need(positionals, 1, "server ID (or --all)");
      const ids = positionals;
      if (!values.yes) {
        if (!ctx.interactive) {
          throw new UsageError(
            "Not a terminal. Pass --yes to destroy without asking."
          );
        }
        await assertKeyMay(ctx, "servers.destroy", "delete servers");
        const single = ids.length === 1;
        const expected = single
          ? /** @type {string} */ (ids[0])
          : String(ids.length);
        const typed = await ctx.ask(
          single
            ? `This deletes ${ids[0]} and its disk and cannot be undone. Type the server id to confirm: `
            : `This deletes ${ids.length} servers (${ids.join(", ")}) and their disks and cannot be undone. Type the number ${ids.length} to confirm: `
        );
        if (typed !== expected) {
          throw new CliError("Cancelled. Nothing was touched.");
        }
      }
      const client = api(ctx);
      await eachServer(
        ctx,
        ids,
        async (id) =>
          (await client.destroy(id, { force: !!values["ignore-transfers"] }))
            .server
      );
    },
  },
  {
    name: "logs",
    summary: "Show server logs",
    usage: [
      "apidly logs ID [--tail N] [--since TIME] [--until TIME] [--follow] [--download [--out FILE]]",
    ],
    options: {
      download: {
        type: "boolean",
        description:
          "Save the last 1000 lines to a text file instead of printing",
      },
      out: {
        type: "string",
        description: "--download: file name (default ID-logs.txt)",
      },
      tail: {
        type: "string",
        description: "Number of lines, 1 to 1000 (default 200)",
      },
      since: {
        type: "string",
        description:
          "Only lines timed at or after TIME: 2026-11-24T10:00:00Z or 15m, 2h, 1d back (applies to lines that start with a date-time and its zone)",
      },
      until: {
        type: "string",
        description: "Only lines timed before TIME (same forms as --since)",
      },
      follow: {
        type: "boolean",
        short: "f",
        description:
          "Keep printing new lines until Ctrl-C (with --since, older lines stay hidden)",
      },
    },
    async run(ctx, { values, positionals }) {
      need(positionals, 1, "server ID");
      noExtra(positionals, 1);
      const id = /** @type {string} */ (positionals[0]);
      const tail =
        values.tail === undefined
          ? 200
          : Math.trunc(toNumber(values.tail, "--tail"));
      if (tail < 1 || tail > 1000) {
        throw new UsageError("--tail must be between 1 and 1000.");
      }
      for (const flag of ["since", "until"]) {
        const v = values[flag];
        if (v !== undefined && !LOG_TIME.test(String(v))) {
          throw new UsageError(
            `--${flag} needs a date-time with its zone like 2026-11-24T10:00:00Z, or a span back from now like 90s, 15m, 2h or 1d; got "${v}".`
          );
        }
      }
      if (values.follow && values.until) {
        throw new UsageError(
          "--until cannot be combined with --follow: new lines are always after it."
        );
      }
      if (values.download && (values.since || values.until)) {
        throw new UsageError(
          "--download saves the last 1000 lines as they are; drop --since / --until, or print them without --download."
        );
      }
      if (values.follow && ctx.output !== "table") {
        // Followed lines are plain text that never ends: they cannot be one JSON or YAML document.
        throw new UsageError(
          "--follow prints plain lines and cannot be combined with --json or --output. Drop --follow for one JSON answer, or poll it from a script."
        );
      }
      const client = api(ctx);
      if (values.download) {
        const file = String(values.out ?? `${id}-logs.txt`);
        await writeFile(file, await client.downloadLogs(id));
        return emit(ctx, { file }, () => `Wrote ${file}`);
      }
      /** @type {{ tail: number, since?: string, until?: string }} */
      const q = { tail };
      if (values.since) {
        q.since = String(values.since);
      }
      if (values.until) {
        q.until = String(values.until);
      }
      const first = await client.logs(id, q);
      let { logs } = first;
      if (ctx.output !== "table") {
        return emit(ctx, first, () => "");
      }
      if (logs) {
        ctx.out(logs.replace(/\n$/, ""));
      }
      const tf = first.timeFilter;
      if (tf?.untimedLines > 0) {
        ctx.err(
          `${tf.untimedLines} line(s) without a time at their start were left out: the time filter applies only to lines that start with a date-time and its zone.`
        );
      }
      if (tf?.mayBeIncomplete) {
        ctx.err(
          "Older lines of this window may exist: the host returns at most the last 1000 lines."
        );
      }
      let cursor = first.cursor ?? null;
      while (values.follow) {
        await ctx.sleep(3000);
        if (first && "cursor" in first) {
          // Server-side resume: only lines after the ones already shown, the --since floor kept.
          const next = await client.logs(id, {
            tail,
            ...(cursor ? { after: cursor } : {}),
            ...(q.since ? { since: q.since } : {}),
          });
          if (next.gap) {
            ctx.err(
              "Some lines may have been missed: more were written than one read returns, or the server restarted."
            );
          }
          if (next.logs) {
            for (const line of String(next.logs).split("\n")) {
              ctx.out(line);
            }
          }
          cursor = next.cursor ?? cursor;
          continue;
        }
        // An API without cursors: compare tails client-side.
        const next = (await client.logs(id, tail)).logs;
        for (const line of newLogLines(logs, next)) {
          ctx.out(line);
        }
        logs = next;
      }
    },
  },
  {
    name: "ssh",
    summary: "Open an SSH session to a running server",
    usage: [
      "apidly ssh ID [-i KEYFILE] [--print] [-- extra ssh args or a remote command]",
    ],
    options: {
      print: {
        type: "boolean",
        description: "Print the ssh command instead of running it",
      },
      identity: {
        type: "string",
        short: "i",
        description: "Private key file passed to ssh -i",
      },
    },
    async run(ctx, { values, positionals }) {
      need(positionals, 1, "server ID");
      const [id, ...rest] = positionals;
      const { server } = await api(ctx).server(/** @type {string} */ (id));
      const ssh = server.connection?.ssh;
      if (!ssh) {
        throw new CliError(noSshMessage(server, "SSH"));
      }
      assertSafeSshTarget(ssh, "ssh");
      const args = ["-p", String(ssh.port)];
      if (values.identity) {
        args.push("-i", values.identity);
      }
      args.push(`${ssh.user}@${ssh.host}`, ...rest);
      if (ctx.output !== "table" || values.print) {
        return emit(
          ctx,
          { command: "ssh", args },
          () => `ssh ${args.map(shellQuote).join(" ")}`
        );
      }
      const code = await ctx.runProcess("ssh", args);
      if (code !== 0) {
        throw Object.assign(new CliError(`ssh exited with code ${code}.`), {
          exitCode: code,
        });
      }
    },
  },
  {
    name: "tunnel",
    summary:
      "Reach a port inside a running server from your own computer through SSH, also a port its template did not open",
    usage: ["apidly tunnel ID PORT [--local PORT] [-i KEYFILE] [--print]"],
    options: {
      local: {
        type: "string",
        description:
          "Port on your computer (default: the same number as PORT); only your computer can use it",
      },
      print: {
        type: "boolean",
        description: "Print the ssh command instead of running it",
      },
      identity: {
        type: "string",
        short: "i",
        description: "Private key file passed to ssh -i",
      },
    },
    async run(ctx, { values, positionals }) {
      need(positionals, 2, "server ID and the port inside the server");
      const [id, rawPort] = /** @type {string[]} */ (positionals);
      const port = tunnelPort(rawPort, "PORT");
      const local =
        values.local === undefined
          ? port
          : tunnelPort(/** @type {string} */ (values.local), "--local");
      const { server } = await api(ctx).server(/** @type {string} */ (id));
      const ssh = server.connection?.ssh;
      if (!ssh) {
        throw new CliError(noSshMessage(server, "A tunnel"));
      }
      assertSafeSshTarget(ssh, "the tunnel");
      // Bound to 127.0.0.1 on the customer's side: nobody else on their network reaches the server's port through it.
      const args = [
        "-N",
        "-L",
        `127.0.0.1:${local}:localhost:${port}`,
        "-p",
        String(ssh.port),
        ...(values.identity ? ["-i", values.identity] : []),
        `${ssh.user}@${ssh.host}`,
      ];
      const address = `http://localhost:${local}`;
      if (ctx.output !== "table" || values.print) {
        return emit(
          ctx,
          { command: "ssh", args, port, localPort: local, address },
          () => `ssh ${args.map(shellQuote).join(" ")}`
        );
      }
      ctx.err(
        `Port ${port} of ${server.id} is now ${address} on this computer (for a web app, open it in a browser). Ctrl-C closes the tunnel.`
      );
      const code = await ctx.runProcess("ssh", args);
      if (code !== 0 && code !== 130) {
        throw Object.assign(new CliError(`ssh exited with code ${code}.`), {
          exitCode: code,
        });
      }
    },
  },
  {
    name: "usage",
    summary: "What you were charged",
    usage: [
      "apidly usage [--from DATE] [--to DATE] [--by-day] [--limit N]",
      "apidly usage --by template|tag|gpu|member|api-key|day|server [--from DATE] [--to DATE]",
      "apidly usage --server ID [--by-day] [--from DATE] [--to DATE]   (one server's charges, per day with --by-day)",
    ],
    options: {
      from: {
        type: "string",
        description: "Start (inclusive), 2026-11-01 or a timestamp",
      },
      to: { type: "string", description: "End (exclusive)" },
      "by-day": {
        type: "boolean",
        description: "Group by day instead of by server",
      },
      by: {
        type: "string",
        description:
          "Group by server, day, gpu, member, template, tag (a server with several tags counts under each) or api-key (the key each server was launched with)",
      },
      server: {
        type: "string",
        description:
          "Only this server's compute and disk charges (with --by server or day)",
      },
      ...LIST_OPTIONS,
    },
    async run(ctx, { values }) {
      const BY = [
        "server",
        "instance",
        "day",
        "gpu",
        "member",
        "template",
        "tag",
        "api-key",
      ];
      if (values.by !== undefined && !BY.includes(values.by)) {
        throw new UsageError(
          `--by must be one of ${BY.join(", ")}. Run \`apidly usage --help\`.`
        );
      }
      const {
        items: rows,
        nextCursor,
        raw,
      } = await api(ctx).usage(
        {
          from: values.from,
          to: values.to,
          groupBy:
            values.by === "api-key"
              ? "apiKey"
              : values.by === "server"
                ? "instance"
                : (values.by ?? (values["by-day"] ? "day" : undefined)),
          serverId: values.server,
        },
        pageArgs(values, Number.POSITIVE_INFINITY)
      );
      const data = { ...raw, rows, nextCursor };
      emit(ctx, data, () => {
        const day = data.groupBy === "day";
        const byServer = data.groupBy === "instance";
        const head = /** @type {Record<string, string>} */ ({
          day: "DAY",
          instance: "SERVER",
          gpu: "GPU",
          member: "MEMBER",
          template: "TEMPLATE",
          tag: "TAG",
          apiKey: "API KEY",
        });
        const table = renderTable(
          [
            head[data.groupBy] ?? "KEY",
            ...(byServer ? ["LABEL"] : []),
            "COMPUTE",
            "STORAGE",
            "TRANSFER",
            "TOTAL",
          ],
          data.rows.map((/** @type {any} */ r) => [
            day || byServer ? r.key : (r.label ?? r.key),
            ...(byServer ? [r.label ?? ""] : []),
            money(r.computeUsd),
            money(r.storageUsd),
            money(r.transferUsd),
            money(r.totalUsd),
          ])
        );
        return `${data.from.slice(0, 10)} to ${data.to.slice(0, 10)}\n${table}\n\nTotal: ${money(data.totalUsd)}`;
      });
    },
  },
];

commands.push(
  ...guidedCommands(),
  runCommand(),
  ...limitsCommands(),
  ...moreCommands(),
  ...resourceCommands(),
  ...parityCommands(),
  ...alertCommands(),
  ...scheduleCommands(),
  ...accountCommands(),
  ...iacCommands(),
  sshConfigCommand(),
  doctorCommand(),
  updateCommand(),
  skillCommand(),
  completionCommand(() => commands),
  completeWordsCommand()
);

for (const cmd of commands) {
  const meta = COMMAND_META[cmd.name];
  if (!meta) {
    throw new Error(`meta.js has no entry for the command "${cmd.name}".`);
  }
  Object.assign(cmd, meta);
}

export { billingUrl };
