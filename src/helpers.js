import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createClient } from "./client.js";
import { CliError, UsageError } from "./errors.js";
import { rate, toJson, toYaml } from "./format.js";
import { envProblem } from "./launch-input.js";

/**
 * @typedef {object} Ctx
 * @property {(s: string) => void} out stdout line writer
 * @property {(s: string) => void} [write] stdout writer without a line break (streamed text); falls back to `out`
 * @property {(s: string) => void} err stderr line writer
 * @property {NodeJS.ProcessEnv} env
 * @property {typeof fetch} fetch
 * @property {string} apiUrl
 * @property {string} apiKey
 * @property {string} [profile] the saved profile in use ("default" unless --profile, APIDLY_PROFILE or `apidly config use` chose another)
 * @property {boolean} json same as `output === "json"`
 * @property {"table" | "json" | "yaml"} output
 * @property {(q: string, o?: { secret?: boolean }) => Promise<string>} ask
 * @property {boolean} interactive stdin is a terminal
 * @property {boolean} tty stderr is a terminal (spinner allowed)
 * @property {(cmd: string, args: string[]) => Promise<number>} runProcess
 * @property {(cmd: string, args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>} captureProcess
 * @property {(ms: number) => Promise<void>} sleep
 * @property {() => number} [now] monotonic clock in milliseconds (a fake one in tests)
 * @property {() => Promise<string>} readStdin
 * @property {(onInterrupt: () => void) => () => void} onInterrupt calls back on Ctrl-C; returns the function that stops listening
 * @property {boolean} [debug] `--debug`: print the raw API response of an error
 * @property {boolean} [quiet] `--quiet`: skip progress lines and hints on stderr (never questions, warnings or errors)
 */

/**
 * @typedef {object} Command
 * @property {string} name
 * @property {string} summary
 * @property {string[]} usage
 * @property {string[]} [subcommands] listed in shell completion
 * @property {string} [group] heading in the generated reference
 * @property {string[]} [covers] API operations this command calls, as "METHOD /path" (checked against the OpenAPI snapshot)
 * @property {string[]} [aliases] other names for the command
 * @property {Record<string, string>} [routes] first word after the command name -> the command that handles it (`servers logs ID` runs `logs ID`)
 * @property {boolean} [hidden] left out of the root help and the top-level completion
 * @property {Record<string, { type: "string" | "boolean", multiple?: boolean, short?: string, description?: string, whileOff?: { feature: string, description: string } }>} [options]
 *   `whileOff`: the reference page's wording of the option while an admin switch is off (the help text keeps the full one).
 * @property {boolean} [anonymous] works without an API key
 * @property {(ctx: Ctx, a: { values: Record<string, any>, positionals: string[] }) => Promise<unknown>} run
 */

/** @typedef {{ values: Record<string, any>, positionals: string[] }} Args */

/** @param {Ctx} ctx */
export const api = (ctx) =>
  createClient({
    apiUrl: ctx.apiUrl,
    apiKey: ctx.apiKey,
    fetch: ctx.fetch,
    sleep: ctx.sleep,
    timeoutMs: requestTimeoutMs(ctx.env),
  });

/** The per-request timeout: APIDLY_TIMEOUT in seconds (1 to 3600), else 60 seconds. @param {Record<string, string | undefined>} [env] */
export function requestTimeoutMs(env = {}) {
  const n = Number(env.APIDLY_TIMEOUT);
  return Number.isFinite(n) && n >= 1 && n <= 3600
    ? Math.round(n * 1000)
    : 60_000;
}

/**
 * A CliError worded "No answer from WHAT after N seconds. Nothing was changed." when `e` is an abort or timeout, else null.
 * Pair it with `AbortSignal.timeout(requestTimeoutMs(ctx.env))` passed to fetch (the signal also covers reading the body).
 * @param {unknown} e @param {string} what @param {Record<string, string | undefined>} [env]
 */
export function timeoutError(e, what, env = {}) {
  const name = /** @type {{ name?: string }} */ (e)?.name;
  if (name !== "TimeoutError" && name !== "AbortError") {
    return null;
  }
  return new CliError(
    `No answer from ${what} after ${Math.round(requestTimeoutMs(env) / 1000)} seconds. Nothing was changed.`
  );
}

/** Print `data` as JSON or YAML when asked, otherwise the table text. @param {Ctx} ctx @param {unknown} data @param {() => string} text */
export function emit(ctx, data, text) {
  if (ctx.output === "json") {
    ctx.out(toJson(data));
  } else if (ctx.output === "yaml") {
    ctx.out(toYaml(data));
  } else {
    ctx.out(text());
  }
}

/** @param {string[]} positionals @param {number} n @param {string} what */
export function need(positionals, n, what) {
  if (positionals.length < n) {
    throw new UsageError(`Missing ${what}.`);
  }
}

/** @param {string[]} positionals @param {number} max */
export function noExtra(positionals, max) {
  if (positionals.length > max) {
    throw new UsageError(`Unexpected argument: ${positionals[max]}`);
  }
}

/** @param {string} v @param {string} flag */
export function toNumber(v, flag) {
  const n = Number(v);
  if (v === "" || !Number.isFinite(n)) {
    throw new UsageError(`${flag} needs a number, got "${v}".`);
  }
  return n;
}

/** Options shared by every list command. */
export const LIST_OPTIONS = /** @type {const} */ ({
  limit: {
    type: "string",
    description: "Return at most N items (default 50)",
  },
  all: { type: "boolean", description: "Follow every page" },
  cursor: { type: "string", description: "Continue from a nextCursor" },
});

/**
 * Pagination arguments from `--limit`, `--all` and `--cursor`.
 * @param {Record<string, any>} values
 * @param {number} [fallback] default item count (Infinity for catalogue lists)
 * @returns {{ limit: number, cursor?: string }}
 */
export function pageArgs(values, fallback = 50) {
  if (values.all && values.limit !== undefined) {
    throw new UsageError("Use --all or --limit, not both.");
  }
  let limit = fallback;
  if (values.all) {
    limit = Number.POSITIVE_INFINITY;
  } else if (values.limit !== undefined) {
    limit = Math.trunc(toNumber(values.limit, "--limit"));
    if (limit < 1) {
      throw new UsageError("--limit must be at least 1.");
    }
  }
  return { limit, cursor: values.cursor };
}

/**
 * Tell people (stderr, never stdout) that a list was cut short.
 * @param {Ctx} ctx @param {string | null} nextCursor
 */
export function moreHint(ctx, nextCursor) {
  if (nextCursor && ctx.output === "table" && !ctx.quiet) {
    ctx.err(
      `More results exist. Use --all for everything, or --cursor ${nextCursor}`
    );
  }
}

/**
 * Read JSON from a file, or from stdin for `-`.
 * @param {Ctx} ctx @param {string | undefined} file @param {string} flag
 */
export async function readJsonInput(ctx, file, flag = "-f") {
  if (!file) {
    throw new UsageError(`${flag} FILE.json is required (use - for stdin).`);
  }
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
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new CliError(
      `${file} is not valid JSON: ${/** @type {Error} */ (e).message}`
    );
  }
}

/**
 * Permissions a `servers` key reaches (the same list as the API's ceiling for that scope); a `read`
 * key reaches only views, everything else needs `full`. Used only to word the message of `assertKeyMay`.
 */
const SERVERS_SCOPE = new Set([
  "servers.view",
  "servers.deploy",
  "servers.manage",
  "servers.destroy",
  "servers.exec",
  "endpoints.invoke",
  "automation.manage",
  "billing.view",
  "activity.view",
]);

/** @type {WeakMap<Ctx, Promise<any>>} */
const meOf = new WeakMap();

/**
 * Before asking a question whose answer would only be refused: does this key hold `permission` (from `GET /me`, which
 * lists what the key may do now)? Throws a clear error naming what is missing, before anything is asked or changed.
 * Silent when the answer cannot be known (an older API without `key.permissions`, a server token, a failed `/me`):
 * the API still checks every call.
 * @param {Ctx} ctx @param {string} permission for example "servers.destroy" @param {string} what "delete servers"
 */
export async function assertKeyMay(ctx, permission, what) {
  let pending = meOf.get(ctx);
  if (!pending) {
    pending = api(ctx)
      .me()
      .catch(() => null);
    meOf.set(ctx, pending);
  }
  const me = await pending;
  const held = me?.key?.permissions;
  if (!Array.isArray(held) || held.includes(permission)) {
    return;
  }
  const scope = String(me.key.scope ?? "");
  const scopeShort =
    scope === "read" || (scope === "servers" && !SERVERS_SCOPE.has(permission));
  const need = SERVERS_SCOPE.has(permission) ? "servers" : "full";
  throw new CliError(
    [
      scopeShort
        ? `This API key cannot ${what}: it has the "${scope}" scope and this needs "${need}" or higher. Nothing was asked or changed.`
        : `This API key cannot ${what}: it lacks the "${permission}" permission (the role of the person who created it, or the key's own permission list, does not include it). Nothing was asked or changed.`,
      scopeShort
        ? `Next: create a key with the "${need}" or "full" scope in the console under API keys, then run \`apidly init\`.`
        : "Next: ask an owner or admin of your organization to do it, or to create a key that may.",
    ].join("\n")
  );
}

/**
 * @param {{ yes?: boolean }} values @param {Ctx} ctx @param {string} question @param {string} flagHint
 * @param {{ permission: string, what: string } | null} [need] checked with `assertKeyMay` before anything is asked
 */
export async function confirm(
  ctx,
  values,
  question,
  flagHint = "--yes",
  need = null
) {
  if (values.yes) {
    return;
  }
  if (need) {
    await assertKeyMay(ctx, need.permission, need.what);
  }
  if (!ctx.interactive) {
    throw new UsageError(`Not a terminal. Pass ${flagHint} to continue.`);
  }
  const a = (await ctx.ask(`${question} [y/N] `)).toLowerCase();
  if (a !== "y" && a !== "yes") {
    throw new CliError("Cancelled. Nothing was changed.");
  }
}

/** The caller's key, or a fresh random one so a retried request cannot run twice. @param {string | undefined} given */
export const idempotencyKey = (given) => {
  if (given !== undefined && (given.length < 1 || given.length > 128)) {
    throw new UsageError("--idempotency-key must be 1 to 128 characters.");
  }
  return given ?? randomUUID();
};

export const WAIT_OPTIONS = /** @type {const} */ ({
  wait: {
    type: "boolean",
    description: "Wait until the server reaches the target state",
  },
  timeout: {
    type: "string",
    description: "Seconds to wait with --wait (default 600)",
  },
});

/**
 * What a server that is being waited for is doing: its status, and while hardware is being prepared also that another
 * one is being tried (the first did not start) or that the software image is downloading.
 * @param {any} server
 * @returns {string}
 */
export function waitState(server) {
  const { launchAttempt: a, startProgress: p, status } = server;
  if (status !== "provisioning") {
    return String(status);
  }
  const parts = ["provisioning"];
  if (a?.n > 1) {
    parts.push(
      `trying another host (attempt ${a.n} of ${a.of}; not charged until it runs)`
    );
  }
  if (typeof p?.message === "string" && p.message !== "") {
    parts.push(p.message.charAt(0).toLowerCase() + p.message.slice(1));
  }
  return parts.join(", ");
}

/** The state without its percentage: one line per step when the output is not a terminal. @param {string} state */
export const waitStep = (state) => state.replace(/ \(\d+%\)$/, "");

const FAILED = new Set(["error", "destroyed", "suspended", "interrupted"]);
const SPIN = ["|", "/", "-", "\\"];

/**
 * Poll a server until it reaches `target`. Progress goes to stderr (a spinner on a terminal,
 * one line per change otherwise) and never to stdout.
 * @param {Ctx} ctx @param {string} serverId @param {string} target
 * @param {Record<string, any>} values
 * @returns {Promise<any>} the server
 */
export async function waitForServer(ctx, serverId, target, values) {
  const timeout =
    values.timeout === undefined ? 600 : toNumber(values.timeout, "--timeout");
  const client = api(ctx);
  const every = 3;
  let waited = 0;
  let last = "";
  let frame = 0;
  const spinner = ctx.tty && ctx.output === "table" && !ctx.quiet;
  // Ctrl-C ends the waiting only (the server keeps going to its state): the spinner line is cleared, exit code 130.
  /** @type {() => void} */
  let interrupt = () => {};
  const interrupted = new Promise((r) => {
    interrupt = () => r("int");
  });
  const off = ctx.onInterrupt?.(() => interrupt()) ?? (() => {});
  const stopped = () => {
    const e = new CliError(
      `Stopped waiting. ${serverId} was not changed by this; check it with \`apidly servers show ${serverId}\`.`
    );
    /** @type {any} */ (e).exitCode = 130;
    return e;
  };
  try {
    return await waitLoop();
  } finally {
    off();
    // A failure or Ctrl-C leaves no half-drawn spinner line before the error.
    if (spinner) {
      process.stderr.write("\r\x1b[K");
    }
  }

  async function waitLoop() {
    while (true) {
      const got = await Promise.race([client.server(serverId), interrupted]);
      if (got === "int") {
        throw stopped();
      }
      const { server } = /** @type {any} */ (got);
      if (server.status === target) {
        if (spinner) {
          process.stderr.write("\r\x1b[K");
        }
        return server;
      }
      if (FAILED.has(server.status) && server.status !== target) {
        throw new CliError(
          `Server ${server.id} is ${server.status}${server.statusMessage ? ` (${server.statusMessage})` : ""}; it will not reach ${target}.`
        );
      }
      if (waited >= timeout) {
        throw new CliError(
          `Timed out after ${timeout} seconds; ${server.id} is still ${server.status}. Check \`apidly servers show ${server.id}\`.`
        );
      }
      const state = waitState(server);
      const step = waitStep(state);
      if (spinner) {
        process.stderr.write(
          `\r\x1b[K${SPIN[frame++ % SPIN.length]} ${server.id}: ${state}, waiting for ${target}...`
        );
      } else if (step !== last && !ctx.quiet) {
        ctx.err(`${server.id}: ${step}`);
      }
      last = step;
      if (
        (await Promise.race([
          ctx.sleep(every * 1000).then(() => "ok"),
          interrupted,
        ])) === "int"
      ) {
        throw stopped();
      }
      waited += every;
    }
  }
}

/** Integer flag with bounds. @param {Record<string, any>} values @param {string} name @param {number} min @param {number} max */
export function intFlag(values, name, min, max) {
  if (values[name] === undefined) {
    return;
  }
  const n = Math.trunc(toNumber(values[name], `--${name}`));
  if (n < min || n > max) {
    throw new UsageError(`--${name} must be between ${min} and ${max}.`);
  }
  return n;
}

/** "on"/"off"/"yes"/"no"/"true"/"false" to a boolean. @param {string} v @param {string} flag */
export function onOff(v, flag) {
  const t = String(v).toLowerCase();
  if (["on", "yes", "true", "1"].includes(t)) {
    return true;
  }
  if (["off", "no", "false", "0"].includes(t)) {
    return false;
  }
  throw new UsageError(`${flag} needs on or off, got "${v}".`);
}

/** US dollars ("25" or "25.50") to whole cents. @param {string} v @param {string} flag */
export function dollarsToCents(v, flag) {
  if (!/^\d+(\.\d{1,2})?$/.test(String(v))) {
    throw new UsageError(
      `${flag} needs US dollars like 25 or 25.50, got "${v}".`
    );
  }
  return Math.round(Number(v) * 100);
}

/** Parse a .env file: KEY=VALUE lines, `#` comments, optional `export `, optional quotes. @param {string} text */
export function parseEnvFile(text) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) {
      throw new UsageError(`Line ${i + 1} of the env file is not KEY=VALUE.`);
    }
    let v = m[2] ?? "";
    const q = v[0];
    if ((q === '"' || q === "'") && v.endsWith(q) && v.length >= 2) {
      v = v.slice(1, -1);
      if (q === '"') {
        v = v.replace(/\\n/g, "\n").replace(/\\"/g, '"');
      }
    } else {
      v = v.replace(/\s+#.*$/, "");
    }
    const problem = envProblem(/** @type {string} */ (m[1]), v);
    if (problem) {
      throw new UsageError(`Line ${i + 1} of the env file: ${problem}`);
    }
    env[/** @type {string} */ (m[1])] = v;
  }
  return env;
}

/**
 * A leading `~/` (or `~\\`) means the home directory even where no shell expands it (cmd.exe, PowerShell 5, a quoted
 * argument), so the documented `apidly ssh-keys add ~/.ssh/id_ed25519.pub` works everywhere.
 * @param {{ env: NodeJS.ProcessEnv }} ctx @param {string} file
 */
export function expandHome(ctx, file) {
  if (file === "~" || /^~[\\/]/.test(file)) {
    const home = ctx.env.HOME || ctx.env.USERPROFILE || homedir();
    return file === "~" ? home : join(home, file.slice(2));
  }
  return file;
}

/** Read a UTF-8 text file, or stdin for "-". @param {Ctx} ctx @param {string} file */
export async function readText(ctx, file) {
  try {
    const text =
      file === "-"
        ? await ctx.readStdin()
        : await readFile(expandHome(ctx, file), "utf8");
    return text.replace(/^\uFEFF/, "");
  } catch (e) {
    throw new CliError(
      `Could not read ${file}: ${/** @type {Error} */ (e).message}`
    );
  }
}

/**
 * A secret value from a hidden prompt (terminal) or stdin (pipe). Never from an argument.
 * @param {Ctx} ctx @param {string} label @param {string} hint
 */
export async function secretInput(ctx, label, hint) {
  const raw = ctx.interactive
    ? await ctx.ask(`${label} (input hidden): `, { secret: true })
    : (await ctx.readStdin()).replace(/\r?\n$/, "");
  if (!raw) {
    throw new CliError(`No value given. ${hint}`);
  }
  return raw;
}

/** Find a plan by slug or id. @param {Ctx} ctx @param {string} ref */
export async function resolvePlan(ctx, ref) {
  const { items } = await api(ctx).plans({});
  const plan = items.find(
    (/** @type {any} */ p) => p.slug === ref || p.id === ref
  );
  if (!plan) {
    throw new CliError(
      `No plan "${ref}". Run \`apidly plans\` to see the slugs.`
    );
  }
  return plan;
}

/** Find a template by slug or id. @param {Ctx} ctx @param {string} ref */
export async function resolveTemplate(ctx, ref) {
  const { items } = await api(ctx).templates({});
  const t = items.find(
    (/** @type {any} */ x) => x.slug === ref || x.id === ref
  );
  if (!t) {
    throw new CliError(
      `No template "${ref}". Run \`apidly templates\` to see the slugs.`
    );
  }
  return t;
}

/** Print a value of unknown shape (endpoint metrics, nested objects) as key/value lines. @param {unknown} v @param {string} [prefix] @returns {string[]} */
export function flatLines(v, prefix = "") {
  if (v === null || typeof v !== "object") {
    return [`${prefix}${prefix ? ": " : ""}${v ?? "-"}`];
  }
  if (Array.isArray(v)) {
    if (v.every((x) => x === null || typeof x !== "object")) {
      return [`${prefix}: ${v.join(", ") || "-"}`];
    }
    return v.flatMap((x, i) => flatLines(x, `${prefix}[${i}]`));
  }
  return Object.entries(v).flatMap(([k, x]) =>
    flatLines(x, prefix ? `${prefix}.${k}` : k)
  );
}

/** @param {string} a */
export const shellQuote = (a) =>
  /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`;

/** The infrastructure tiers a launch can ask for (`--hosting`, `constraints.hosting`). */
export const HOSTING_TIERS = ["enhanced", "standard"];
const HOSTING_ALIASES = /** @type {Record<string, string>} */ ({
  datacenter: "enhanced",
  independent: "standard",
});

/**
 * A hosting value with the names the API used before 0.1.51-web.11 (`datacenter`, `independent`, still accepted as
 * deprecated aliases) read as their tier; any other value comes back unchanged (lower-cased when it is a string).
 * @param {unknown} v
 */
export function hostingTier(v) {
  if (typeof v !== "string") {
    return v;
  }
  const lower = v.toLowerCase();
  return Object.hasOwn(HOSTING_ALIASES, lower) ? HOSTING_ALIASES[lower] : lower;
}

/** The tier of a plan variant's hosting flag (`[region, hosting, micros, machines]`: 1 enhanced, 0 standard). @param {unknown} flag */
export const variantHostingTier = (flag) =>
  Number(flag) === 1 ? "enhanced" : "standard";

/** Placement options shared by `deploy`, `endpoints create` and `groups`. */
export const CONSTRAINT_OPTIONS = /** @type {const} */ ({
  region: { type: "string", description: "na, eu, ap or other" },
  hosting: {
    type: "string",
    description: "Infrastructure tier: enhanced or standard",
  },
  reliability: {
    type: "string",
    description: "Filter by reliability tier: high",
  },
  "min-cpu": { type: "string", description: "Minimum CPU cores, 1 to 512" },
  "min-ram": { type: "string", description: "Minimum RAM in GB, 1 to 4096" },
  "min-down": {
    type: "string",
    description: "Minimum inbound bandwidth, Mbps",
  },
  "min-up": { type: "string", description: "Minimum outbound bandwidth, Mbps" },
  "min-cuda": { type: "string", description: "Minimum CUDA major, 11 to 30" },
  "direct-ports": {
    type: "boolean",
    description: "Require direct port access",
  },
  cpu: {
    type: "string",
    description:
      "CPU family: amd-epyc, amd-ryzen, amd-threadripper, intel-xeon, intel-core or other",
  },
  "min-disk-speed": {
    type: "string",
    description: "Minimum disk read speed in MB/s, 1 to 100000",
  },
  "min-pcie": {
    type: "string",
    description: "Minimum GPU link (PCIe) bandwidth in GB/s, 0.1 to 1000",
  },
  "static-ip": {
    type: "boolean",
    description: "Only hardware with a fixed IP address",
  },
});

const CPU_FAMILIES = [
  "amd-epyc",
  "amd-ryzen",
  "amd-threadripper",
  "intel-xeon",
  "intel-core",
  "other",
];

/**
 * The `GET /plans` filters for the newer launch requirements (`--cpu`, `--min-disk-speed`, `--min-pcie`,
 * `--static-ip`), named and checked like `buildConstraints` so a filter that lists a plan also launches on it.
 * @param {Record<string, any>} values
 * Also the network, CUDA, direct-port and reliability filters (`--min-down`, `--min-up`, `--min-cuda`, `--direct-ports`,
 * `--reliability high`).
 * @returns {{ cpuFamily?: string, minDiskBandwidthMBps?: number, minPcieBandwidthGBps?: number, staticIp?: "true", minDownMbps?: number, minUpMbps?: number, minCudaMajor?: number, directPorts?: "true", reliability?: string }}
 */
export function planHardwareFilters(values) {
  /** @type {Record<string, any>} */
  const c =
    buildConstraints({
      cpu: values.cpu,
      "min-disk-speed": values["min-disk-speed"],
      "min-pcie": values["min-pcie"],
      "static-ip": values["static-ip"],
      "min-down": values["min-down"],
      "min-up": values["min-up"],
      "min-cuda": values["min-cuda"],
      "direct-ports": values["direct-ports"],
      reliability: values.reliability,
    }) ?? {};
  return {
    ...(c.cpuFamily ? { cpuFamily: c.cpuFamily } : {}),
    ...(c.minDiskBandwidthMBps === undefined
      ? {}
      : { minDiskBandwidthMBps: c.minDiskBandwidthMBps }),
    ...(c.minPcieBandwidthGBps === undefined
      ? {}
      : { minPcieBandwidthGBps: c.minPcieBandwidthGBps }),
    ...(c.staticIp ? { staticIp: "true" } : {}),
    ...(c.minDownMbps === undefined ? {} : { minDownMbps: c.minDownMbps }),
    ...(c.minUpMbps === undefined ? {} : { minUpMbps: c.minUpMbps }),
    ...(c.minCudaMajor === undefined ? {} : { minCudaMajor: c.minCudaMajor }),
    ...(c.directPorts ? { directPorts: "true" } : {}),
    ...(c.reliability ? { reliability: c.reliability } : {}),
  };
}

/** The API's `constraints` object from the CONSTRAINT_OPTIONS flags, or undefined when none is set. @param {Record<string, any>} values */
export function buildConstraints(values) {
  if (values.region && !["na", "eu", "ap", "other"].includes(values.region)) {
    throw new UsageError("--region must be na, eu, ap or other.");
  }
  const hosting = values.hosting ? hostingTier(values.hosting) : undefined;
  if (hosting !== undefined && !HOSTING_TIERS.includes(String(hosting))) {
    throw new UsageError("--hosting must be enhanced or standard.");
  }
  if (values.reliability && values.reliability !== "high") {
    throw new UsageError("--reliability must be high.");
  }
  if (values.cpu && !CPU_FAMILIES.includes(values.cpu)) {
    throw new UsageError(`--cpu must be one of ${CPU_FAMILIES.join(", ")}.`);
  }
  let pcie;
  if (values["min-pcie"] !== undefined) {
    pcie = Number(values["min-pcie"]);
    if (!(Number.isFinite(pcie) && pcie >= 0.1 && pcie <= 1000)) {
      throw new UsageError("--min-pcie must be a number from 0.1 to 1000.");
    }
  }
  const c = {
    ...(values.region ? { region: values.region } : {}),
    ...(hosting ? { hosting } : {}),
    ...(values.reliability ? { reliability: values.reliability } : {}),
    ...(values["min-cpu"] === undefined
      ? {}
      : { minCpuCores: intFlag(values, "min-cpu", 1, 512) }),
    ...(values["min-ram"] === undefined
      ? {}
      : { minRamGb: intFlag(values, "min-ram", 1, 4096) }),
    ...(values["min-down"] === undefined
      ? {}
      : { minDownMbps: intFlag(values, "min-down", 1, 100_000) }),
    ...(values["min-up"] === undefined
      ? {}
      : { minUpMbps: intFlag(values, "min-up", 1, 100_000) }),
    ...(values["min-cuda"] === undefined
      ? {}
      : { minCudaMajor: intFlag(values, "min-cuda", 11, 30) }),
    ...(values["direct-ports"] ? { directPorts: true } : {}),
    ...(values.cpu ? { cpuFamily: values.cpu } : {}),
    ...(values["min-disk-speed"] === undefined
      ? {}
      : {
          minDiskBandwidthMBps: intFlag(values, "min-disk-speed", 1, 100_000),
        }),
    ...(pcie === undefined ? {} : { minPcieBandwidthGBps: pcie }),
    ...(values["static-ip"] ? { staticIp: true } : {}),
  };
  return Object.keys(c).length ? c : undefined;
}

/** Whole US dollars and cents ("12.34") to micros as a decimal string. @param {string} v @param {string} flag */
export function usdToMicros(v, flag) {
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(String(v));
  if (!m) {
    throw new UsageError(`${flag} needs US dollars like 12.34, got "${v}".`);
  }
  return `${BigInt(m[1] ?? "0") * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"))}`;
}

/** Throw the shared "unknown subcommand" error. @param {string} cmd @param {string} sub @returns {never} */
export function unknownSub(cmd, sub) {
  throw new UsageError(
    `Unknown ${cmd} command "${sub}". Run \`apidly ${cmd} --help\`.`
  );
}

/** @param {string[]} pairs */
export function parseEnvPairs(pairs) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const p of pairs) {
    const i = p.indexOf("=");
    const k = i < 0 ? p : p.slice(0, i);
    if (i < 0) {
      throw new UsageError(
        `--env needs KEY=VALUE with a name like MY_VAR, got "${p}".`
      );
    }
    // The API's own rules and words for a name and a value (see launch-input.js), before anything is sent.
    const problem = envProblem(k, p.slice(i + 1));
    if (problem) {
      throw new UsageError(problem);
    }
    env[k] = p.slice(i + 1);
  }
  return env;
}

/**
 * Options of a repeat launch (`clone`, `deployments again`) for the values of variables whose stored value was cleared
 * 24 hours after the server was destroyed (`secret_values_cleared`, names in `details.names`): sent as `secretEnv`.
 */
export const SECRET_ENV_OPTIONS = /** @type {const} */ ({
  env: {
    type: "string",
    multiple: true,
    description:
      "Re-enter the value of a variable whose stored value was cleared (secret_values_cleared), KEY=VALUE, repeatable",
  },
  "env-file": {
    type: "string",
    description:
      "Read those KEY=VALUE lines from FILE (- for stdin); --env wins. For stdin write `--envfile -`: the same option, because newer Node reads `--env-file` itself.",
  },
});

/**
 * The `secretEnv` of a repeat launch from `--env` and `--env-file`, or undefined when neither was given.
 * @param {Ctx} ctx @param {Record<string, any>} values
 * @returns {Promise<Record<string, string> | undefined>}
 */
export async function readSecretEnv(ctx, values) {
  const env = {
    ...(values["env-file"]
      ? parseEnvFile(await readText(ctx, values["env-file"]))
      : {}),
    ...parseEnvPairs(values.env ?? []),
  };
  return Object.keys(env).length > 0 ? env : undefined;
}

/** "990000" (micros) -> "0.990000" (USD with six places). */
export const microsToUsd = (/** @type {string} */ m) => {
  const n = BigInt(m);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  return `${neg ? "-" : ""}${abs / 1_000_000n}.${(abs % 1_000_000n).toString().padStart(6, "0")}`;
};

/**
 * "Try instead:" lines for the available plans the API offered (a 409 `plan_unavailable`, or a failed request), each with
 * the exact command that requests it. `args` are the other `deploy` arguments to repeat (template, disk, label ...).
 * @param {{ planId: string, name: string, hourlyPriceMicros: string, hourlyPriceUsd?: string, withinAgreed?: boolean }[] | null | undefined} alternatives
 * @param {{ id: string, slug?: string }[]} plans
 * @param {string[]} args
 * @returns {string[]}
 */
export function tryInsteadLines(alternatives, plans, args) {
  if (!alternatives?.length) {
    return [];
  }
  return [
    "Try instead:",
    ...alternatives.map((a) => {
      const ref = plans.find((p) => p.id === a.planId)?.slug ?? a.planId;
      let price = "";
      try {
        // The API's USD twin; an older server without it still gets a price from the exact micros.
        price = ` at ${rate(a.hourlyPriceUsd ?? microsToUsd(a.hourlyPriceMicros))}/h`;
      } catch {
        price = "";
      }
      const cmd = ["apidly", "deploy", "--plan", ref, ...args]
        .map(shellQuote)
        .join(" ");
      return `  ${a.name}${price}${a.withinAgreed === false ? " (above the price you agreed)" : ""}: ${cmd}`;
    }),
  ];
}

/**
 * How to sign in to the app, from `connection.login` (shown only while the server runs, like the access token).
 * @param {any} login
 * @returns {[string, unknown][]}
 */
export function loginPairs(login) {
  /** @type {[string, unknown][]} */
  const out = [];
  if (!login) {
    return out;
  }
  if (login.kind === "password") {
    if (login.user) {
      out.push(["Sign-in user", login.user]);
    }
    if (login.password) {
      out.push(["Sign-in password", login.password]);
    }
  } else if (login.kind === "apikey" && login.key) {
    out.push(["API key", login.key]);
  } else if (login.kind === "open") {
    out.push(["Sign-in", "none: anyone with the address can use the app"]);
  }
  return out;
}

/**
 * Why a server has no SSH address: it is not running, or it runs without a direct SSH port (still opening its ports,
 * or its template does not run SSH). `what` is the tool named in the message ("SSH", "scp").
 * @param {{ id: string, status: string }} server
 * @param {string} what
 */
export function noSshMessage(server, what) {
  return server.status === "running"
    ? `Server ${server.id} is running but has no SSH address yet: it is still opening its ports, or its template does not run SSH. Try again in a minute, or use its app link.`
    : `Server ${server.id} is ${server.status}; ${what} works only while it is running.`;
}

const SSH_HOST = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
const SSH_USER = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;

/**
 * True when the SSH address the API returned is a plain host name or address, a plain user name and a port number.
 * Anything else must never reach an ssh or scp command line or an ssh config file: a host or user starting with "-"
 * is read by ssh as an option such as `-oProxyCommand=...` (which runs a local command), and a line break would add a
 * line to ~/.ssh/config (security review 0.1.34, F3).
 * @param {{ host?: unknown, port?: unknown, user?: unknown } | null | undefined} ssh
 */
export function isSafeSshTarget(ssh) {
  if (!ssh) {
    return false;
  }
  const port = Number(ssh.port);
  return (
    typeof ssh.host === "string" &&
    SSH_HOST.test(ssh.host) &&
    typeof ssh.user === "string" &&
    SSH_USER.test(ssh.user) &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65_535
  );
}

/**
 * Throws unless `isSafeSshTarget(ssh)`. Call it right before building an ssh or scp command from an API answer.
 * `what` names what was not started ("the benchmark", "ssh", "the copy").
 * @param {{ host?: unknown, port?: unknown, user?: unknown }} ssh
 * @param {string} [what]
 */
export function assertSafeSshTarget(ssh, what = "ssh") {
  if (!isSafeSshTarget(ssh)) {
    throw new CliError(
      `The server's SSH address looks wrong, so ${what} was not started. Run \`apidly servers show ID\` to check it, or try again in a minute.`
    );
  }
}
