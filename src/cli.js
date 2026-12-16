import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { billingUrl, commands } from "./commands.js";
import {
  CREDENTIALS_IN_URL,
  checkProfileName,
  looseConfigWarning,
  resolveCredentials,
  urlHasCredentials,
} from "./config.js";
import { CLI_VERSION } from "./constants.js";
import {
  ApiError,
  CliError,
  describeError,
  EXIT,
  ExitStatus,
  exitCodeFor,
  LIMIT_DOCS_URL,
  NEXT_STEPS,
  UsageError,
} from "./errors.js";
import { examplesFor } from "./examples.js";
import { ask, readAll } from "./io.js";
import { LIMITED_COMMANDS, LIMITED_LABEL } from "./meta.js";

/** @type {Record<string, { type: "string" | "boolean", short?: string }>} */
export const GLOBAL_OPTIONS = {
  json: { type: "boolean" },
  output: { type: "string", short: "o" },
  help: { type: "boolean", short: "h" },
  "api-url": { type: "string" },
  profile: { type: "string" },
  debug: { type: "boolean" },
  quiet: { type: "boolean" },
};

/** Edit distance with swapped neighbours counting as one edit, for "did you mean". @param {string} a @param {string} b */
function distance(a, b) {
  /** @type {number[][]} */
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) =>
      i === 0 ? j : j === 0 ? i : 0
    )
  );
  const at = (/** @type {number} */ i, /** @type {number} */ j) =>
    /** @type {number} */ (d[i]?.[j]);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(
        at(i - 1, j) + 1,
        at(i, j - 1) + 1,
        at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, at(i - 2, j - 2) + 1);
      }
      /** @type {number[]} */ (d[i])[j] = v;
    }
  }
  return at(a.length, b.length);
}

/**
 * Words people type from other tools, each with the names it may mean here (the first one a command has wins), so
 * a top-level "delete" points at destroy and "delete" under volumes at rm, instead of whatever is spelled alike.
 * @type {Record<string, string[]>}
 */
const SYNONYMS = {
  delete: ["rm", "destroy", "revoke", "cancel"],
  remove: ["rm", "destroy", "revoke", "cancel"],
  del: ["rm", "destroy", "revoke", "cancel"],
  rm: ["destroy", "revoke", "cancel"],
  kill: ["destroy", "stop"],
  terminate: ["destroy"],
  create: ["create", "add", "deploy"],
  new: ["create", "add", "deploy"],
  launch: ["deploy", "launch", "create"],
  list: ["list", "ls", "servers"],
  ls: ["list", "servers"],
  ps: ["servers"],
  get: ["show", "get"],
  describe: ["show", "get"],
  info: ["show", "get"],
};

/**
 * The name in `names` closest to what was typed (a known synonym, a unique prefix, or a near spelling), or null.
 * @param {string} typed @param {string[]} names
 */
export function nearestName(typed, names) {
  const t = typed.toLowerCase();
  if (names.includes(t)) {
    return null;
  }
  const synonym = (SYNONYMS[t] ?? []).find((s) => names.includes(s));
  if (synonym) {
    return synonym;
  }
  const prefixed = names.filter((n) => n.startsWith(t) && t.length >= 2);
  if (prefixed.length === 1) {
    return /** @type {string} */ (prefixed[0]);
  }
  let best = null;
  let bestD = Number.POSITIVE_INFINITY;
  for (const n of names) {
    // One slip in a short word, about one in three letters of the longer of the two, never more than three:
    // "bogus" is not "logs", "sever" is "servers".
    const allowed = Math.min(
      3,
      Math.max(1, Math.floor(Math.max(t.length, n.length) / 3))
    );
    const d = distance(t, n);
    if (d <= allowed && d < bestD) {
      best = n;
      bestD = d;
    }
  }
  return best;
}

/**
 * The visible command name closest to what was typed, or null when nothing is close.
 * @param {string} typed
 */
export function nearestCommand(typed) {
  return nearestName(
    typed,
    commands
      .filter((c) => !c.hidden)
      .flatMap((c) => [c.name, ...(c.aliases ?? [])])
  );
}

/**
 * `Unknown option '--jsno'.` from the parser, with the closest option of the command named.
 * @param {string} message @param {Record<string, { short?: string }>} options
 */
export function withOptionHint(message, options) {
  const m = /^Unknown option '--([^'=]+)/.exec(message);
  if (!m) {
    return message;
  }
  const near = nearestName(/** @type {string} */ (m[1]), Object.keys(options));
  return near ? `${message} Did you mean --${near}?` : message;
}

/**
 * The words that follow the group name in its usage lines (`apidly webhooks rotate-secret ID` gives `rotate-secret`),
 * for groups that do not list `subcommands`.
 * @param {{ name: string, usage?: string[] }} group
 */
function usageSubcommands(group) {
  const re = new RegExp(`^apidly ${group.name} ([a-z][a-z-]*)(?: |$)`);
  const words = new Set();
  for (const line of group.usage ?? []) {
    const w = re.exec(line)?.[1];
    if (w) {
      words.add(w);
    }
  }
  return [...words];
}

/**
 * `Unknown servers command "lsit".` from a command, with the closest subcommand (or shortcut) of that group named.
 * @param {string} message
 */
export function withSubcommandHint(message) {
  const m = /^Unknown (\S+) command "([^"]*)"\./.exec(message);
  const group = m ? commands.find((c) => c.name === m[1]) : undefined;
  if (!(m && group) || message.includes("Did you mean")) {
    return message;
  }
  const names = [
    ...(group.subcommands ?? usageSubcommands(group)),
    ...Object.entries(group.routes ?? {})
      .filter(([, t]) => !commands.find((c) => c.name === t)?.hidden)
      .map(([w]) => w),
  ];
  const near = names.length
    ? nearestName(/** @type {string} */ (m[2]), names)
    : null;
  return near
    ? message.replace(
        /\.( |$)/,
        `. Did you mean \`apidly ${group.name} ${near}\`?$1`
      )
    : message;
}

/**
 * How to start `cmd`. On Windows `npm` is `npm.cmd`, which only runs through a shell, so its arguments are quoted for cmd.exe.
 * @param {string} cmd @param {string[]} args @param {string} [platform]
 * @returns {{ cmd: string, args: string[], shell: boolean }}
 */
export function processSpec(cmd, args, platform = process.platform) {
  if (platform !== "win32" || cmd !== "npm") {
    return { cmd, args, shell: false };
  }
  const quote = (/** @type {string} */ a) =>
    /[\s&|<>^%"()!]/.test(a) || a === "" ? `"${a.replace(/"/g, '""')}"` : a;
  return { cmd: "npm.cmd", args: args.map(quote), shell: true };
}

/** Whether `s` is an absolute http(s) address. @param {string} s */
function isHttpUrl(s) {
  try {
    const u = new URL(s);
    return (
      (u.protocol === "https:" || u.protocol === "http:") &&
      u.host !== "" &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}

/** @param {string[]} names */
const pad = (names) => Math.max(...names.map((n) => n.length));

/**
 * Find the command for `apidly NAME REST...`. A command with `routes` hands its first word to another
 * command (`servers logs ID` runs `logs ID`).
 * @param {string} name @param {string[]} rest
 * @returns {{ cmd: import("./commands.js").Command, rest: string[], display: string } | null}
 */
export function findCommand(name, rest) {
  const base = commands.find(
    (c) => c.name === name || c.aliases?.includes(name)
  );
  if (!base) {
    return null;
  }
  const route = rest[0] === undefined ? undefined : base.routes?.[rest[0]];
  const target = route ? commands.find((c) => c.name === route) : undefined;
  if (target) {
    return {
      cmd: target,
      rest: rest.slice(1),
      display: `${base.name} ${rest[0]}`,
    };
  }
  return { cmd: base, rest, display: base.name };
}

export function rootHelp() {
  const visible = commands.filter((c) => !c.hidden);
  const shown = visible.filter((c) => !LIMITED_COMMANDS.has(c.name));
  const limited = visible.filter((c) => LIMITED_COMMANDS.has(c.name));
  const w = pad(visible.map((c) => c.name));
  return [
    `apidly ${CLI_VERSION} - manage GPU servers from your terminal`,
    "",
    "Usage: apidly <command> [options]",
    "",
    "Commands:",
    ...shown.map((c) => `  ${c.name.padEnd(w)}  ${c.summary}`),
    ...(limited.length
      ? [
          "",
          `${LIMITED_LABEL} (they answer "not available" until the feature is on for you):`,
          ...limited.map((c) => `  ${c.name.padEnd(w)}  ${c.summary}`),
        ]
      : []),
    "",
    "Global options:",
    "  --json           Print JSON (same as --output json)",
    "  -o, --output F   table (default), json or yaml",
    "  --api-url URL    API base URL (env APIDLY_API_URL)",
    "  --profile NAME   Saved profile to use (env APIDLY_PROFILE; see `apidly config profiles`)",
    "  --debug          On an API error, also print the raw response",
    "  --quiet          Hide progress lines and hints on stderr (questions, warnings and errors still print)",
    "  -h, --help       Show help for a command",
    "  --version        Print the version",
    "",
    "Settings are read from the flag first, then the environment variable, then the saved config (and the saved profile), then the default.\nEnvironment: APIDLY_API_KEY overrides the saved key, APIDLY_PROFILE picks a saved profile, APIDLY_TIMEOUT sets the seconds to wait for one API answer (default 60), HTTPS_PROXY / NO_PROXY send the API calls through a proxy.",
    "",
    "Exit codes:",
    "  0    success",
    "  1    the command failed (any other API error, or you declined the question)",
    "  2    usage error (unknown command or option, missing argument, or --yes missing when there is no terminal to ask)",
    "  3    `apidly plan --detailed-exitcode`: apply would change something; `apidly balance --below`: the balance is below the limit",
    "  4    the key was refused or may not do this (HTTP 401, 403)",
    "  5    not enough balance (HTTP 402): add credit, then repeat",
    "  6    nothing available fits (plan_unavailable, constraint_unavailable, no_capacity, template_hardware)",
    "  7    rate limited (HTTP 429): wait the seconds the message names",
    "  8    the API could not be reached or did not answer in time",
    "  9    the service had a problem (HTTP 5xx): retry in a moment",
    "  130  interrupted with Ctrl-C while waiting (the server is left as it is)",
    "",
    "Run `apidly <command> --help` for a command and examples.",
  ].join("\n");
}

/** @param {import("./commands.js").Command} cmd @param {string} [display] the words the user typed */
export function commandHelp(cmd, display = cmd.name) {
  const opts = Object.entries(cmd.options ?? {});
  const flag = (/** @type {string} */ k, /** @type {any} */ o) =>
    `${o.short ? `-${o.short}, ` : "    "}--${k}${o.type === "string" ? " VALUE" : ""}`;
  // Wide enough for the longest flag, the global ones included, so every description starts in the same column.
  const w = Math.max(
    "    --profile VALUE".length,
    ...opts.map(([k, o]) => flag(k, o).length)
  );
  // A route to a hidden command (a deprecated name such as `servers recycle`) still works but is not listed.
  const examples = examplesFor(cmd.name);
  const routes = Object.entries(cmd.routes ?? {}).filter(
    ([, target]) => !commands.find((c) => c.name === target)?.hidden
  );
  return [
    cmd.summary,
    ...(LIMITED_COMMANDS.has(cmd.name)
      ? [
          "",
          `${LIMITED_LABEL}: while the feature is off for you, this command prints why and exits 1.`,
        ]
      : []),
    "",
    "Usage:",
    ...cmd.usage.map((u) => `  ${u}`),
    ...(cmd.aliases?.length ? ["", `Also: ${cmd.aliases.join(", ")}`] : []),
    ...(routes.length
      ? [
          "",
          "Shortcuts:",
          ...routes.map(
            ([word, target]) =>
              `  apidly ${display} ${word}  ->  apidly ${target}`
          ),
        ]
      : []),
    "",
    "Options:",
    ...opts.map(
      ([k, o]) => `  ${flag(k, o).padEnd(w)}  ${o.description ?? ""}`
    ),
    `  ${"    --json".padEnd(w)}  Print JSON`,
    `  ${"-o, --output VALUE".padEnd(w)}  table, json or yaml`,
    `  ${"    --api-url VALUE".padEnd(w)}  API base URL`,
    `  ${"    --profile VALUE".padEnd(w)}  Saved profile to use`,
    `  ${"    --debug".padEnd(w)}  Print the raw response of an API error`,
    `  ${"    --quiet".padEnd(w)}  Hide progress lines and hints on stderr`,
    `  ${"-h, --help".padEnd(w)}  Show this help`,
    ...(examples.length
      ? ["", "Examples:", ...examples.map((e) => `  ${e}`)]
      : []),
  ].join("\n");
}

/**
 * Global options typed before the command (`apidly --json status`, `apidly -o yaml profile`) are moved after it, where
 * the parser reads them; `--help` and `--version` keep their own meaning at the front.
 * @param {string[]} argv
 */
export function hoistGlobalOptions(argv) {
  const lead = [];
  let i = 0;
  while (i < argv.length) {
    const a = /** @type {string} */ (argv[i]);
    if (
      a === "--json" ||
      a === "--debug" ||
      a === "--quiet" ||
      /^--(?:output|api-url|profile)=/.test(a)
    ) {
      lead.push(a);
      i += 1;
    } else if (
      (a === "--output" ||
        a === "-o" ||
        a === "--api-url" ||
        a === "--profile") &&
      i + 1 < argv.length
    ) {
      lead.push(a, /** @type {string} */ (argv[i + 1]));
      i += 2;
    } else {
      break;
    }
  }
  if (lead.length === 0 || i >= argv.length) {
    return argv;
  }
  const rest = argv.slice(i);
  const end = rest.indexOf("--");
  return end === -1
    ? [...rest, ...lead]
    : [...rest.slice(0, end), ...lead, ...rest.slice(end)];
}

/**
 * Whether `--json` or `-o json` (also `--output=json`) is among the arguments.
 * @param {string[]} argv
 */
export function asksForJson(argv) {
  return argv.some(
    (a, i) =>
      a === "--json" ||
      a === "--output=json" ||
      ((a === "-o" || a === "--output") && argv[i + 1] === "json")
  );
}

/**
 * Whether the arguments are global options only (`--json`, `--api-url X`), with no command to run.
 * @param {string[]} argv
 */
function onlyGlobalOptions(argv) {
  const probe = hoistGlobalOptions([...argv, "\0"]);
  return (
    argv.length > 0 && probe[0] === "\0" && probe.length === argv.length + 1
  );
}

/**
 * Whether a question can be answered: stdin is a terminal and this is not a CI job. Some CI runners give the job a
 * pseudo-terminal, where a prompt would wait until the job times out; `CI` (set by the common CI services) rules that
 * out, so `apidly apply` there needs `--yes` instead of asking.
 * @param {boolean} isTTY @param {Record<string, string | undefined>} env
 */
export function canAsk(isTTY, env) {
  const ci = String(env.CI ?? "")
    .trim()
    .toLowerCase();
  return isTTY && (ci === "" || ci === "false" || ci === "0");
}

/**
 * `--envfile` is another spelling of `--env-file`. Node 20 and newer scan the whole command line for `--env-file` before
 * the script runs and stop with "node: -: not found" when the file is `-` (standard input) or does not exist, so
 * `apidly variable-sets create NAME --env-file -` never reaches this program; `--envfile -` does. Words after a lone
 * `--` (the command to run on a server) are left alone.
 * @param {string[]} argv
 */
export function spellEnvFile(argv) {
  const end = argv.indexOf("--");
  return argv.map((a, i) =>
    end !== -1 && i >= end
      ? a
      : a === "--envfile"
        ? "--env-file"
        : a.startsWith("--envfile=")
          ? `--env-file${a.slice(9)}`
          : a
  );
}

/**
 * Run the CLI. Returns the process exit code; never calls process.exit.
 * @param {string[]} argv
 * @param {Partial<import("./commands.js").Ctx>} [deps] overrides for tests
 */
export async function main(argv, deps = {}) {
  // biome-ignore lint/style/noParameterAssign: normalised once, before anything reads it.
  argv = spellEnvFile(hoistGlobalOptions(argv));
  const out =
    deps.out ?? ((/** @type {string} */ s) => process.stdout.write(`${s}\n`));
  const rawErr =
    deps.err ?? ((/** @type {string} */ s) => process.stderr.write(`${s}\n`));
  /** The key in use, once known: never printed on stderr, even inside an API's error text or a --debug dump. */
  let secret = "";
  const errOut = (/** @type {string} */ s) =>
    rawErr(secret.length >= 8 ? s.split(secret).join("[api key]") : s);
  const env = deps.env ?? process.env;
  /** @type {import("./commands.js").Ctx | undefined} */
  let ctx;
  try {
    const [name, ...rest] = argv;
    if (
      name === undefined ||
      name === "--help" ||
      name === "-h" ||
      (name === "help" && rest.length === 0)
    ) {
      out(rootHelp());
      return name === undefined ? 2 : 0;
    }
    if (name === "--version" || name === "-v") {
      out(
        asksForJson(rest)
          ? JSON.stringify({ version: CLI_VERSION })
          : CLI_VERSION
      );
      return 0;
    }
    if (onlyGlobalOptions(argv)) {
      // Options but no command: the same as no arguments at all, or a JSON usage error when JSON was asked for.
      if (asksForJson(argv)) {
        throw new UsageError(
          "Missing command. Run `apidly --help` for the list, or `apidly init` to get started."
        );
      }
      out(rootHelp());
      return 2;
    }
    const target = name === "help" ? rest[0] : name;
    if (typeof target === "string" && /^-./.test(target)) {
      // An option where the command belongs: a global option whose value is missing, or one that does not exist.
      throw new UsageError(
        ["--output", "-o", "--api-url", "--profile"].includes(target)
          ? `Option '${target}' needs a value. Run \`apidly --help\` for the global options.`
          : `Unknown option '${target}'. Run \`apidly --help\` for the global options and the commands.`
      );
    }
    const found = findCommand(
      /** @type {string} */ (target),
      name === "help" ? rest.slice(1) : rest
    );
    if (!found) {
      const near = nearestCommand(String(target));
      throw new UsageError(
        `Unknown command "${target}".${near ? ` Did you mean \`apidly ${near}\`?` : ""} Run \`apidly --help\` for the list${near ? "" : ", or `apidly init` to get started"}.`
      );
    }
    const { cmd, display } = found;
    if (name === "help") {
      out(commandHelp(cmd, display));
      return 0;
    }
    /** @type {{ values: Record<string, any>, positionals: string[] }} */
    let parsed;
    try {
      parsed = parseArgs({
        args: found.rest,
        options: { ...GLOBAL_OPTIONS, ...(cmd.options ?? {}) },
        allowPositionals: true,
        strict: true,
      });
    } catch (e) {
      // Node adds a paragraph about positionals that starts with "-"; it only confuses here.
      const message = /** @type {Error} */ (e).message
        .split(" To specify a positional argument")[0]
        ?.trim();
      throw new UsageError(
        `${withOptionHint(String(message).replace(/([^.!?])$/, "$1."), { ...GLOBAL_OPTIONS, ...(cmd.options ?? {}) })} Run \`apidly ${display} --help\`.`
      );
    }
    if (parsed.values.help) {
      out(commandHelp(cmd, display));
      return 0;
    }
    for (const flag of ["from", "to"]) {
      const v = parsed.values[flag];
      if (
        typeof v === "string" &&
        cmd.options?.[flag] &&
        !(
          /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(v) &&
          !Number.isNaN(Date.parse(v))
        )
      ) {
        throw new UsageError(
          `--${flag} needs a date like 2026-11-01 or a date-time like 2026-11-01T12:00:00Z, got "${v}".`
        );
      }
    }
    const output = parsed.values.json
      ? "json"
      : (parsed.values.output ?? "table");
    if (!["table", "json", "yaml"].includes(output)) {
      throw new UsageError(
        `--output must be table, json or yaml, got "${output}".`
      );
    }
    const profileFlag = parsed.values.profile;
    for (const name of [profileFlag, env.APIDLY_PROFILE]) {
      if (typeof name === "string") {
        try {
          checkProfileName(name);
        } catch (e) {
          throw new UsageError(/** @type {Error} */ (e).message);
        }
      }
    }
    const creds = await resolveCredentials(
      { apiUrl: parsed.values["api-url"], profile: profileFlag },
      env
    );
    if (
      creds.configError &&
      !creds.apiKey &&
      !["config", "completion", "__complete", "logout", "doctor"].includes(
        cmd.name
      )
    ) {
      throw new CliError(creds.configError);
    }
    secret = creds.apiKey;
    // `login` creates the profile; the others only read or repair the file.
    if (
      creds.profileMissing &&
      !(
        [
          "login",
          "init",
          "config",
          "completion",
          "__complete",
          "logout",
          "doctor",
          "update",
        ].includes(cmd.name) || env.APIDLY_API_KEY
      )
    ) {
      throw new UsageError(
        `No saved profile "${creds.profile}". Run \`apidly login --profile ${creds.profile}\` to create it, or \`apidly config profiles\` for the list.`
      );
    }
    // `config`, `completion` and `logout` send nothing, `config set api-url` is how a bad address is fixed, and `doctor`
    // reports a bad address as one of its findings.
    if (
      !(
        ["config", "completion", "__complete", "logout", "doctor"].includes(
          cmd.name
        ) || isHttpUrl(creds.apiUrl)
      )
    ) {
      if (urlHasCredentials(creds.apiUrl)) {
        throw new UsageError(CREDENTIALS_IN_URL);
      }
      // Never the raw configured value (it could carry a key, a path or terminal escapes). `apidly doctor` prints only
      // the sanitised origin (`shownOrigin` in ./commands-doctor.js), and an address that reaches this line is not an
      // http(s) address, so it has none: nothing of it is echoed, the same as doctor's finding.
      throw new UsageError(
        "The API address (from --api-url, APIDLY_API_URL or the saved config) is not an http:// or https:// address, so it is not used. Use a full address such as https://apidly.com, or run `apidly doctor`."
      );
    }
    if (creds.keySource === "config" && !cmd.anonymous) {
      const warning = await looseConfigWarning(env);
      if (warning) {
        errOut(warning);
      }
    }
    ctx = {
      out,
      write:
        deps.write ?? ((/** @type {string} */ s) => process.stdout.write(s)),
      err: errOut,
      env,
      fetch: deps.fetch ?? globalThis.fetch,
      apiUrl: creds.apiUrl,
      apiKey: creds.apiKey,
      profile: creds.profile,
      json: output === "json",
      output,
      tty: deps.tty ?? (Boolean(process.stderr.isTTY) && env.TERM !== "dumb"),
      ask: deps.ask ?? ((q, o) => ask(q, o)),
      interactive:
        deps.interactive ?? canAsk(Boolean(process.stdin.isTTY), env),
      runProcess:
        deps.runProcess ??
        ((c, a) =>
          new Promise((resolve, reject) => {
            const spec = processSpec(c, a);
            const child = spawn(spec.cmd, spec.args, {
              stdio: "inherit",
              ...(spec.shell ? { shell: true } : {}),
            });
            child.on("error", (e) =>
              reject(new CliError(`Could not run ${c}: ${e.message}`))
            );
            child.on("close", (code) => resolve(code ?? 1));
          })),
      captureProcess:
        deps.captureProcess ??
        ((c, a) =>
          new Promise((resolve, reject) => {
            const child = spawn(c, a, {
              stdio: ["inherit", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            child.stdout.on("data", (d) => {
              stdout += d;
            });
            child.stderr.on("data", (d) => {
              stderr += d;
            });
            child.on("error", (e) =>
              reject(new CliError(`Could not run ${c}: ${e.message}`))
            );
            child.on("close", (code) =>
              resolve({ code: code ?? 1, stdout, stderr })
            );
          })),
      sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      now: deps.now ?? (() => performance.now()),
      readStdin: deps.readStdin ?? (() => readAll(process.stdin)),
      onInterrupt:
        deps.onInterrupt ??
        ((cb) => {
          process.once("SIGINT", cb);
          return () => process.off("SIGINT", cb);
        }),
      debug: Boolean(parsed.values.debug),
      quiet: Boolean(parsed.values.quiet),
    };
    if (!(cmd.anonymous || ctx.apiKey)) {
      throw new CliError(
        "Not signed in. Run `apidly init` (guided) or `apidly login`, or set APIDLY_API_KEY."
      );
    }
    try {
      await cmd.run(ctx, parsed);
    } catch (e) {
      // "servers list", "templates ls", ...: where the bare command is the listing, list/ls is accepted as its name
      // too (the commands that have a real list subcommand never throw this).
      const first = parsed.positionals[0];
      if (
        (first === "list" || first === "ls") &&
        e instanceof UsageError &&
        e.message.startsWith("Unknown ") &&
        e.message.includes(` command "${first}"`)
      ) {
        await cmd.run(ctx, {
          ...parsed,
          positionals: parsed.positionals.slice(1),
        });
      } else if (e instanceof UsageError) {
        e.message = withSubcommandHint(e.message);
        throw e;
      } else {
        throw e;
      }
    }
    return 0;
  } catch (e) {
    if (e instanceof ExitStatus) {
      return e.exitCode;
    }
    const raw = /** @type {any} */ (e)?.raw;
    if (raw && (ctx?.debug ?? argv.includes("--debug"))) {
      errOut(
        [
          "--- raw response (--debug) ---",
          `${raw.method} ${raw.url}`,
          `HTTP ${raw.status}`,
          ...Object.entries(raw.headers ?? {})
            .filter(([k]) => k !== "set-cookie")
            .map(([k, v]) => `${k}: ${v}`),
          "",
          raw.body,
          "--- end of raw response ---",
        ].join("\n")
      );
    }
    const msg = describeError(e, {
      apiUrl: ctx?.apiUrl,
      billingUrl: ctx ? billingUrl(ctx) : undefined,
    });
    // Before the options are read (an unknown command or flag) `--json` / `-o json|yaml` still asks for a JSON error.
    const structured = ctx
      ? ctx.output !== "table"
      : argv.some(
          (a, i) =>
            a === "--json" ||
            /^--output=(?:json|yaml)$/.test(a) ||
            ((a === "-o" || a === "--output") &&
              /^(?:json|yaml)$/.test(String(argv[i + 1])))
        );
    if (structured) {
      const api = /** @type {any} */ (e);
      errOut(
        JSON.stringify({
          error: {
            code:
              api?.code ??
              (e instanceof UsageError
                ? "usage"
                : exitCodeFor(e) === EXIT.network
                  ? "network_error"
                  : "error"),
            message: e instanceof ApiError ? e.message : msg,
            status: api?.status,
            ...(api?.requestId ? { requestId: api.requestId } : {}),
            ...(api?.retryAfter ? { retryAfter: api.retryAfter } : {}),
            ...(api?.fields ? { fields: api.fields } : {}),
            ...(api?.details ? { details: api.details } : {}),
            ...(api?.alternatives ? { alternatives: api.alternatives } : {}),
            ...(e instanceof ApiError && e.isLimit
              ? { limit: e.limitKind }
              : {}),
            ...(api?.docsUrl || (e instanceof ApiError && e.isLimit)
              ? { docsUrl: api.docsUrl ?? LIMIT_DOCS_URL }
              : {}),
            ...(api?.code && NEXT_STEPS[api.code]
              ? { nextStep: NEXT_STEPS[api.code] }
              : {}),
          },
        })
      );
    } else {
      errOut(`Error: ${msg}`);
    }
    return /** @type {any} */ (e)?.exitCode ?? exitCodeFor(e);
  }
}
