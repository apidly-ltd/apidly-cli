/**
 * Deprecated error codes an older API may still send, mapped to the current code, so hints and `--json` output use the
 * current one.
 * @type {Readonly<Record<string, string>>}
 */
export const LEGACY_ERROR_CODES = Object.freeze({
  contract_expired: "rental_ended",
});

/** Where the limit and balance refusals are explained. */
export const LIMIT_DOCS_URL =
  "https://apidly.com/docs/agent-errors-and-retries#stop-and-ask-a-person";

/**
 * API codes of a launch refused by a limit or the balance, and which limit each one is. A person changes all of them
 * outside the agent and the key, and a retry never helps.
 * @type {Readonly<Record<string, "key" | "member" | "budget" | "spending" | "child" | "balance">>}
 */
export const LIMIT_ERROR_CODES = Object.freeze({
  key_limit_reached: "key",
  member_limit_reached: "member",
  budget_reached: "budget",
  hard_limit_reached: "spending",
  child_limit_reached: "child",
  insufficient_balance: "balance",
  owner_debt_elsewhere: "balance",
});

const LIMIT_WHICH = {
  key: "This key's monthly spending limit is used up.",
  member: "The team member's monthly spending limit is used up.",
  budget: "The organization's monthly budget is used up.",
  spending: "A spending limit you set would be exceeded.",
  child:
    "This sub-account's monthly spending limit, set by its parent organization, is used up.",
  balance: "The balance does not cover this.",
};

/**
 * The limit a code stands for, or `null` for any other code.
 * @param {unknown} code
 * @returns {"key" | "member" | "budget" | "spending" | "child" | "balance" | null}
 */
export function limitKindOf(code) {
  return typeof code === "string" && Object.hasOwn(LIMIT_ERROR_CODES, code)
    ? (LIMIT_ERROR_CODES[code] ?? null)
    : null;
}

/** @param {unknown} err True for an API answer that refused a launch because of a limit or the balance. */
export function isLimitError(err) {
  return err instanceof ApiError && limitKindOf(err.code) !== null;
}

/** Error carrying the API error envelope: `{ error: { code, message } }`. */
export class ApiError extends Error {
  /**
   * @param {{ status: number, code: string, message: string, retryAfter?: number | null, requestId?: string | null, fields?: { path: string, message: string }[] | null, docsUrl?: string | null, alternatives?: { planId: string, name: string, hourlyPriceMicros: string, hourlyPriceUsd?: string, withinAgreed: boolean }[] | null, details?: Record<string, unknown> | null, raw?: { method: string, url: string, status: number, headers: Record<string, string>, body: string } | null }} p
   */
  constructor(p) {
    super(p.message);
    this.name = "ApiError";
    this.status = p.status;
    this.code = Object.hasOwn(LEGACY_ERROR_CODES, p.code)
      ? /** @type {string} */ (LEGACY_ERROR_CODES[p.code])
      : p.code;
    this.retryAfter = p.retryAfter ?? null;
    this.requestId = p.requestId ?? null;
    /** One entry per invalid field on validation errors. */
    this.fields = p.fields ?? null;
    this.docsUrl = p.docsUrl ?? null;
    /** In-stock plans offered instead (409 `plan_unavailable`). */
    this.alternatives = p.alternatives ?? null;
    /** Every other member of the API's error object (for example `unmet` on `constraint_unavailable`), else `null`. */
    this.details = p.details ?? null;
    /** The HTTP exchange as received, printed by `--debug`. */
    this.raw = p.raw ?? null;
    /** Lines a command adds after the API's sentence, for example the exact command to try instead. */
    /** @type {string[]} */
    this.hints = [];
  }

  /** True for a launch refused by a limit or the balance; a person changes these outside the agent. */
  get isLimit() {
    return limitKindOf(this.code) !== null;
  }

  /** Which limit: `"key"`, `"member"`, `"budget"`, `"spending"` or `"balance"`; `null` for any other error. */
  get limitKind() {
    return limitKindOf(this.code);
  }
}

/**
 * Members of the API's error object beyond the ones the clients name (`code`, `message`, `requestId`, `docsUrl`,
 * `fields`, `alternatives`): `unmet` on `constraint_unavailable` and the like. `null` when there are none.
 * @param {any} errorObject
 * @returns {Record<string, unknown> | null}
 */
export function errorDetails(errorObject) {
  if (!errorObject || typeof errorObject !== "object") {
    return null;
  }
  const known = new Set([
    "code",
    "message",
    "requestId",
    "docsUrl",
    "fields",
    "alternatives",
  ]);
  const rest = Object.fromEntries(
    Object.entries(errorObject).filter(([k]) => !known.has(k))
  );
  return Object.keys(rest).length > 0 ? rest : null;
}

/** The API accepted the connection but did not answer within the request timeout. Exit code 1. */
export class RequestTimeoutError extends Error {
  /** @param {{ url: string, seconds: number, write: boolean }} p */
  constructor(p) {
    super(`No answer from ${p.url} after ${p.seconds} seconds.`);
    this.name = "RequestTimeoutError";
    this.code = "timeout";
    this.seconds = p.seconds;
    /** True for a request that changes something: it may have taken effect before the timeout. */
    this.write = p.write;
  }
}

/** A mistake in how the command was typed. Exit code 2. */
export class UsageError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

/** A failure that is not an HTTP error (no key, user declined, ...). Exit code 1. */
export class CliError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, exitCode?: number }} [opts] a machine code and exit code for failures a script reacts to
   */
  constructor(message, opts) {
    super(message);
    this.name = "CliError";
    if (opts?.code) {
      /** @type {any} */ (this).code = opts.code;
    }
    if (opts?.exitCode !== undefined) {
      /** @type {any} */ (this).exitCode = opts.exitCode;
    }
  }
}

/** The options for an "nothing in stock" refusal: exit 6 and the `no_capacity` code, as the API's own refusal gives. */
export const NO_CAPACITY = Object.freeze({ code: "no_capacity", exitCode: 6 });

/**
 * Not a failure: the command finished and its output is printed, but it ends with this exit code and no error line
 * (`apidly plan --detailed-exitcode` exits 3 when apply would change something).
 */
export class ExitStatus extends Error {
  /** @param {number} code */
  constructor(code) {
    super(`exit code ${code}`);
    this.name = "ExitStatus";
    this.exitCode = code;
  }
}

/**
 * The command to run next, per API error code. The API's own sentence (from its error catalogue) says what happened and
 * usually what to do; this names the CLI command that does it.
 * @type {Record<string, string>}
 */
export const NEXT_STEPS = {
  unauthenticated: "Run `apidly init` to save a working key.",
  insufficient_scope:
    "Create a key with a wider scope in the console under API keys, then run `apidly init`.",
  not_found:
    "Check the id: `apidly status` lists your servers, `apidly <command> --help` the others.",
  invalid_state: "See the current state with `apidly status`.",
  plan_unavailable:
    "See what is available with `apidly plans --sort price`, or let `apidly up GOAL` choose.",
  constraint_unavailable:
    "Relax a placement flag, or let `apidly up GOAL` choose a plan that fits.",
  rental_ended:
    "Deploy a new server with `apidly up GOAL`; `apidly status` shows what is still running.",
  template_hardware:
    "Let `apidly up GOAL` choose a plan that fits the template.",
  insufficient_balance:
    "Add credit in the console under Billing, or run `apidly topup 20 --accept-terms`, then try again. `apidly balance` shows what is left.",
  budget_reached: "See or raise the monthly budget with `apidly budget`.",
  hard_limit_reached:
    "A spending limit you set would be exceeded by this launch. Raise the limit in the console under Settings, or stop or delete something you no longer need, then try again.",
  too_many_alerts:
    "See your alerts with `apidly alerts` and delete one with `apidly alerts rm ID`.",
  key_limit_reached:
    "Raise or remove this key's monthly limit with `apidly api-keys limit ID --monthly-limit USD|none` (using another key or the console). Servers, endpoints and volumes launched with the key all count toward it.",
  member_limit_reached:
    "This team member reached their monthly spending limit. Servers already running keep running. An owner or admin can raise or remove the limit on the Team page in the console, or you can use another member's key.",
  child_limit_reached:
    "This sub-account reached the monthly spending limit its parent organization set. Servers already running there are stopped at the limit (disks kept). Someone in the parent organization raises or removes it with `apidly sub-accounts set ID --limit USD|none`, or in the console.",
  interactive_sign_in_required:
    "An API key cannot give anyone admin-level access. Make this change in the console while signed in.",
  ownership_debt:
    "Ownership cannot move while this organization owes money. Add credit with `apidly topup 20 --accept-terms` (`apidly balance` shows the balance) until it is zero or above, then try again.",
  owner_debt_elsewhere:
    "The owner of this organization has an unpaid balance on another organization they own. Add credit to that organization in the console (the one you pay from here does not clear it), then try again.",
  no_capacity:
    "No hardware is free for this right now. Try again in a few minutes, or let `apidly up GOAL` choose another plan (`apidly plans --sort price` shows what is available).",
  price_changed:
    "The price rose since it was shown. Nothing was created or charged. See today's price (for servers: `apidly deploy ... --dry-run`), then repeat the command, with `--expected-price USD` to agree to a price in advance.",
  quote_changed:
    "The price moved since the quote. Nothing was charged. Run `apidly quote ID` for the new total, then repeat the command (with `--expected-total USD` set to the new total, or leave it out to use the fresh quote).",
  extension_too_long:
    "The whole commitment may not run longer than the maximum term from today. Nothing was charged. Pick a shorter `--months`.",
  extension_failed:
    "The platform did not accept the extension. Nothing was charged. Try `apidly extend` again in a few minutes.",
  reservation_failed:
    "The term could not be set up. Nothing was charged. Try `apidly reserve` again in a few minutes.",
  not_reserved:
    "This server has no active term to extend. Use `apidly reserve ID --months N --accept-terms` instead.",
  captcha_required:
    "This request needs the security check, which only the web form can show. Use the form in the console instead.",
  captcha_failed:
    "The security check was not accepted. Complete it again in the web form and resend.",
  invalid_body: "Run the command with --help to see the accepted values.",
  invalid_query: "Run the command with --help to see the accepted values.",
  already_done:
    "It already went through: a repeat of a create that returns a secret is refused, not replayed. `apidly api-keys` or `apidly webhooks list` shows what it made; if the secret was lost, revoke the key (`apidly api-keys revoke ID`) and create another, or rotate the webhook's secret (`apidly webhooks rotate-secret ID`).",
  idempotency_in_progress:
    "The same request is still being processed. Wait a few seconds and check whether it took effect before repeating it.",
  idempotency_key_reused:
    "Use a new --idempotency-key, or leave it out for a random one.",
  feature_unavailable: "Run `apidly status` to see what your account can use.",
};

/** Launch flag per hardware requirement the API can name in `unmet`. */
const UNMET_FLAGS = {
  reliability: "--reliability",
  hosting: "--hosting",
  minCpuCores: "--min-cpu",
  minRamGb: "--min-ram",
  minDiskGb: "--min-disk",
  minDownMbps: "--min-down",
  minUpMbps: "--min-up",
  minCudaMajor: "--min-cuda",
  directPorts: "--direct-ports",
  cpuFamily: "--cpu",
  minDiskBandwidthMBps: "--min-disk-speed",
  minPcieBandwidthGBps: "--min-pcie",
  staticIp: "--static-ip",
  minGpuCount: "--gpus",
};

/**
 * `constraint_unavailable` names the requirements the plan cannot meet (`unmet`): say which flag to relax.
 * @param {ApiError} err
 */
function unmetHint(err) {
  const unmet = err.details?.unmet;
  if (err.code !== "constraint_unavailable" || !Array.isArray(unmet)) {
    return "";
  }
  const named = unmet.map((k) => {
    const flag = Object.hasOwn(UNMET_FLAGS, String(k))
      ? /** @type {Record<string, string>} */ (UNMET_FLAGS)[String(k)]
      : null;
    return flag ? `${flag} (${k})` : String(k);
  });
  return `Requirements this plan cannot meet: ${named.join(", ")}. Relax ${named.length === 1 ? "it" : "one of them"}, or pick another plan.`;
}

/**
 * Readable message for any error thrown by a command.
 * @param {unknown} err
 * @param {{ apiUrl?: string, billingUrl?: string }} [ctx]
 * @returns {string}
 */
export function describeError(err, ctx = {}) {
  if (err instanceof ApiError) {
    const id = err.requestId ? `\n(request id ${err.requestId})` : "";
    // The API's own sentence ends with a full stop (older servers left it off).
    const said = /[.!?]\)?$/.test(err.message)
      ? err.message
      : `${err.message}.`;
    const extra = err.hints.length ? `\n${err.hints.join("\n")}` : "";
    if (err.status === 401) {
      // A refused key (missing, wrong, revoked or blocked) is never retried; the code and request id are what support needs.
      return `${said} (${err.code}) Run \`apidly init\` (or \`apidly login\`), or set APIDLY_API_KEY.${extra}${id}`;
    }
    const kind = limitKindOf(err.code);
    if (kind && kind !== "balance") {
      // Which limit, that a person sets it outside the agent and the key, the command that changes it, and the docs.
      const step = NEXT_STEPS[err.code];
      return `${said} (${err.code})\n${LIMIT_WHICH[kind]} It is set outside the agent and the key: a person changes it. Do not retry.${extra}${step ? `\nNext: ${step}` : ""}\nMore help: ${err.docsUrl ?? LIMIT_DOCS_URL}${id}`;
    }
    if (err.status === 402 && err.code === "owner_debt_elsewhere") {
      // Adding credit to THIS organization does not clear it: the unpaid balance is on another one the owner has.
      return `${said} (owner_debt_elsewhere)\nNext: ${NEXT_STEPS.owner_debt_elsewhere}${id}`;
    }
    if (err.status === 402) {
      const link = ctx.billingUrl ? ` Add credit: ${ctx.billingUrl}` : "";
      return `Not enough balance. ${said}${link} Or from here: \`apidly topup 20 --accept-terms\`.${id}`;
    }
    if (
      err.status === 429 &&
      err.code !== "rate_limited" &&
      err.code !== "too_many_pending" &&
      !err.code.startsWith("http_")
    ) {
      // A cap (jobs, transfers...) clears when something finishes, not with time: keep the API's own sentence.
      return `${said} (${err.code})${extra}${id}`;
    }
    if (err.status === 429) {
      const wait = err.retryAfter
        ? ` Retry in ${err.retryAfter} seconds.`
        : " Try again shortly.";
      return `${err.code === "too_many_pending" ? "Too many requests are waiting for review." : "Rate limit reached."} (${err.code})${wait}${id}`;
    }
    if (err.status === 403 && err.code === "org_suspended") {
      return `This organization is suspended. Contact support. (org_suspended)${id}`;
    }
    if (err.status === 403 && err.code === "forbidden") {
      // The API's sentence says which rule refused (role, key permissions, server key); keep it and add the usual causes.
      return `${said} (forbidden)${extra}\nNext: check that the key's creator still has a role that may do this, and that the key was not created with fewer permissions than this call needs.${id}`;
    }
    if (err.status === 404 && err.code === "feature_unavailable") {
      return `${said} (feature_unavailable)${id}`;
    }
    if (err.status === 405 && err.code === "method_not_allowed") {
      // The API's own sentence names the method and what the path allows; a request this CLI built itself only gets
      // here when the CLI is older than the API, which the hint covers without claiming it.
      return `${said} (method_not_allowed) If an apidly command sent this, update the apidly CLI.${id}`;
    }
    if (err.code === "no_capacity") {
      return `${said} (no_capacity)\nNext: ${NEXT_STEPS.no_capacity}${id}`;
    }
    if (
      err.status >= 500 &&
      !GENERIC_5XX.has(err.code) &&
      !err.code.startsWith("http_")
    ) {
      // The API's sentence says what happened (a command that may still run, a stopped endpoint); keep it.
      return `${said} (${err.code})${extra}${id}`;
    }
    if (err.status >= 500) {
      return `The service had a problem. Retry in a moment; if it keeps happening, contact support with the request id. (${err.code})${id}`;
    }
    const unmetText = unmetHint(err);
    const fields = (err.fields ?? [])
      .map((f) => `\n  - ${f.path}: ${f.message}`)
      .join("");
    // A code this CLI does not know yet still gets the usual next step of its status.
    const step =
      NEXT_STEPS[err.code] ??
      (err.status === 404 && !err.code.startsWith("http_")
        ? NEXT_STEPS.not_found
        : err.status === 409
          ? NEXT_STEPS.invalid_state
          : undefined);
    const next = !err.hints.length && step ? `\nNext: ${step}` : "";
    const unmet = unmetText ? `\n${unmetText}` : "";
    const docs = err.docsUrl ? `\nMore help: ${err.docsUrl}` : "";
    return `${err.message} (${err.code})${fields}${unmet}${extra}${next}${docs}${id}`;
  }
  if (err instanceof RequestTimeoutError) {
    return `The API did not answer within ${err.seconds} seconds (${ctx.apiUrl ?? "the API"}). ${
      err.write
        ? "The request may still have taken effect: check with `apidly status` before you repeat it."
        : "Try again in a moment."
    } Set APIDLY_TIMEOUT (seconds) to wait longer; check your connection and --api-url.`;
  }
  if (err instanceof Error) {
    const cause = /** @type {{ cause?: { code?: string } }} */ (err).cause;
    if (err.name === "TypeError" && err.message === "fetch failed") {
      return `Could not reach ${ctx.apiUrl ?? "the API"}${cause?.code ? ` (${cause.code})` : ""}. Check your connection and --api-url.`;
    }
    return err.message;
  }
  return String(err);
}

/**
 * Documented exit codes (`apidly --help`). 0, 2, 3 and 130 are not failures of the request itself and are set where they
 * happen; the rest say which kind of failure ended the command, so a script can react without reading the message.
 */
export const EXIT = Object.freeze({
  ok: 0,
  failed: 1,
  usage: 2,
  changes: 3,
  auth: 4,
  balance: 5,
  unavailable: 6,
  rateLimited: 7,
  network: 8,
  server: 9,
  interrupted: 130,
});

const GENERIC_5XX = new Set([
  "internal",
  "bad_gateway",
  "upstream_error",
  "http_5xx",
  "unavailable",
  "service_unavailable",
]);

const UNAVAILABLE_CODES = new Set([
  "plan_unavailable",
  "constraint_unavailable",
  "no_capacity",
  "template_hardware",
]);

/** @param {unknown} err */
export function exitCodeFor(err) {
  if (err instanceof UsageError) {
    return EXIT.usage;
  }
  if (err instanceof RequestTimeoutError) {
    return EXIT.network;
  }
  if (err instanceof ApiError) {
    if (UNAVAILABLE_CODES.has(err.code)) {
      return EXIT.unavailable;
    }
    if (err.status === 401 || err.status === 403) {
      return EXIT.auth;
    }
    if (err.status === 402) {
      return EXIT.balance;
    }
    if (err.status === 429) {
      return EXIT.rateLimited;
    }
    if (err.status >= 500) {
      return EXIT.server;
    }
    return EXIT.failed;
  }
  if (
    err instanceof Error &&
    err.name === "TypeError" &&
    err.message === "fetch failed"
  ) {
    return EXIT.network;
  }
  return EXIT.failed;
}
