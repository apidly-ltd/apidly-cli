import { randomUUID } from "node:crypto";
import { CLI_VERSION } from "./constants.js";
import {
  ApiError,
  CliError,
  errorDetails,
  RequestTimeoutError,
  UsageError,
} from "./errors.js";

/** The value and, when it is percent-encoded text, its decoded form (the API decodes it once). */
function forms(/** @type {string} */ s) {
  try {
    return [s, decodeURIComponent(s)];
  } catch {
    return [s];
  }
}
const DOTS = new Set([".", ".."]);

/**
 * Seconds to wait from a Retry-After header: a number of seconds or an HTTP date (RFC 9110), rounded up to whole
 * seconds; null when absent, unreadable or not in the future.
 * @param {string | null | undefined} value @param {number} [now] @returns {number | null}
 */
export function retryAfterSeconds(value, now = Date.now()) {
  const v = String(value ?? "").trim();
  if (v === "") {
    return null;
  }
  if (/^\d+(?:\.\d+)?$/.test(v)) {
    const n = Math.ceil(Number(v));
    return n > 0 ? n : null;
  }
  const at = Date.parse(v);
  if (Number.isNaN(at)) {
    return null;
  }
  const n = Math.ceil((at - now) / 1000);
  return n > 0 ? n : null;
}

/**
 * One URL path segment (an id), encoded. An empty id, `.`, `..` or one with a slash (also after percent-decoding) is
 * refused before any request: placed in the path it would address another endpoint (`ssh-keys get ..` would ask for
 * `/api/v1/`).
 * @param {unknown} value @returns {string}
 */
export function pathSegment(value) {
  const s = String(value ?? "");
  if (forms(s).some((v) => v === "" || DOTS.has(v) || /[/\\]/.test(v))) {
    throw new UsageError(
      `Invalid id ${JSON.stringify(s)}: an id cannot be empty, "." or "..", or contain a slash.`
    );
  }
  return encodeURIComponent(s);
}

/**
 * A path forwarded to an endpoint worker (`v1/chat/completions`): each part encoded; a `.` or `..` part (also once
 * decoded) is refused, since it would climb out of the endpoint's path. Empty parts are kept.
 * @param {string} path @returns {string}
 */
export function subPath(path) {
  const parts = path.split("/");
  for (const part of parts) {
    if (forms(part).some((v) => v.split(/[/\\]/).some((x) => DOTS.has(x)))) {
      throw new UsageError(
        `Invalid path ${JSON.stringify(path)}: it cannot contain a "." or ".." part.`
      );
    }
  }
  return parts.map(encodeURIComponent).join("/");
}

/**
 * Server-Sent Events of a response body as `{ event, data, id }` objects (comment lines such as heartbeats are skipped;
 * `data` is the text of the data lines joined with a newline).
 * @param {ReadableStream<Uint8Array> | null} body
 * @returns {AsyncGenerator<{ event: string, data: string, id: string | null }, void, undefined>}
 */
export async function* parseSse(body) {
  if (!body) {
    return;
  }
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buf += dec.decode(value, { stream: !done });
      buf = buf.replace(/\r\n?/g, "\n");
      let cut = buf.indexOf("\n\n");
      while (cut !== -1) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        let event = "message";
        let id = null;
        /** @type {string[]} */
        const data = [];
        for (const line of block.split("\n")) {
          if (line === "" || line.startsWith(":")) {
            continue;
          }
          const i = line.indexOf(":");
          const field = i === -1 ? line : line.slice(0, i);
          const val = i === -1 ? "" : line.slice(i + 1).replace(/^ /, "");
          if (field === "event") {
            event = val;
          } else if (field === "data") {
            data.push(val);
          } else if (field === "id") {
            id = val;
          }
        }
        if (data.length > 0) {
          yield { event, data: data.join("\n"), id };
        }
        cut = buf.indexOf("\n\n");
      }
      if (done) {
        return;
      }
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

/**
 * Small API v1 client. Every endpoint is one line in the object returned below;
 * to add one, add a line that calls `request`.
 * @param {{ apiUrl: string, apiKey: string, fetch?: typeof fetch, sleep?: (ms: number) => Promise<void>, timeoutMs?: number }} opts
 * `timeoutMs` (default 60 seconds) bounds one attempt, answer body included.
 */
export function createClient({
  apiUrl,
  apiKey,
  fetch: fetchImpl = globalThis.fetch,
  sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs = 60_000,
}) {
  /**
   * @param {string} method
   * @param {string} path path under /api/v1
   * @param {{ query?: Record<string, unknown>, body?: unknown, idempotencyKey?: string, rawBody?: string, contentType?: string, raw?: boolean, binary?: boolean, anonymous?: boolean, sessionId?: string, noRetry?: boolean, timeoutMs?: number, signal?: AbortSignal }} [opts]
   * A failed attempt (network error, 429, 502-504) is retried up to twice for a GET, or for a write that carries an
   * idempotency key. A `Retry-After` longer than 10 seconds is not waited out: the error is raised with `retryAfter`.
   * @returns {Promise<{ status: number, data: any }>}
   */
  async function requestFull(method, path, opts = {}) {
    const attempts =
      !opts.noRetry && (opts.idempotencyKey || method === "GET") ? 3 : 1;
    for (let n = 1; ; n++) {
      try {
        return await requestOnce(method, path, opts);
      } catch (e) {
        const err = /** @type {any} */ (e);
        // 409 `idempotency_in_progress`: an earlier attempt with the same key is still running on the server (it timed
        // out here, not there); waiting its Retry-After gets that attempt's answer instead of an error.
        const retryable =
          err instanceof ApiError
            ? [429, 500, 502, 503, 504].includes(err.status) ||
              (err.status === 409 && err.code === "idempotency_in_progress")
            : err?.name === "TypeError" || err instanceof RequestTimeoutError;
        if (!retryable || n >= attempts) {
          throw e;
        }
        const wait = err.retryAfter ?? n;
        if (wait > 10) {
          throw e;
        }
        // Jitter spreads clients that were refused together; a server's Retry-After is the floor, never shortened.
        await sleep(wait * 1000 + Math.random() * 250 * n);
      }
    }
  }

  /**
   * @param {string} method
   * @param {string} path
   * @param {{ query?: Record<string, unknown>, body?: unknown, idempotencyKey?: string, rawBody?: string, contentType?: string, raw?: boolean, binary?: boolean, anonymous?: boolean, sessionId?: string, noRetry?: boolean, timeoutMs?: number, signal?: AbortSignal }} opts
   * @returns {Promise<{ status: number, data: any }>}
   */
  async function requestOnce(method, path, opts) {
    const url = new URL(`${apiUrl}/api/v1${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== null && v !== "") {
        url.searchParams.set(k, String(v));
      }
    }
    /** @type {Record<string, string>} */
    const headers = {
      accept: opts.binary ? "application/pdf" : "application/json",
      "user-agent": `apidly-cli/${CLI_VERSION}`,
    };
    if (apiKey && !opts.anonymous) {
      headers.authorization = `Bearer ${apiKey}`;
    }
    if (opts.idempotencyKey) {
      headers["idempotency-key"] = opts.idempotencyKey;
    }
    if (opts.sessionId) {
      headers["x-session-id"] = opts.sessionId;
    }
    if (opts.rawBody !== undefined) {
      headers["content-type"] = opts.contentType ?? "application/json";
    } else if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const ms = opts.timeoutMs ?? timeoutMs;
    const timer = AbortSignal.timeout(ms);
    // A caller's own signal (Ctrl-C in a load test) joins the timeout without AbortSignal.any (Node 18).
    /** @type {AbortSignal} */
    let signal = timer;
    /** @type {() => void} */
    let unlink = () => {};
    if (opts.signal) {
      const ctl = new AbortController();
      const stop = () => ctl.abort();
      timer.addEventListener("abort", stop, { once: true });
      opts.signal.addEventListener("abort", stop, { once: true });
      if (opts.signal.aborted) {
        ctl.abort();
      }
      signal = ctl.signal;
      unlink = () => {
        timer.removeEventListener("abort", stop);
        opts.signal?.removeEventListener("abort", stop);
      };
    }
    /** @type {Response} */
    let res;
    /** @type {string} */
    let text = "";
    /** @type {Buffer | null} */
    let bytes = null;
    try {
      res = await fetchImpl(url, {
        method,
        headers,
        signal,
        body:
          opts.rawBody === undefined
            ? opts.body === undefined
              ? undefined
              : JSON.stringify(opts.body)
            : opts.rawBody,
      });
      if (opts.binary && res.ok) {
        bytes = Buffer.from(await res.arrayBuffer());
      } else {
        text = await res.text();
      }
    } catch (e) {
      unlink();
      if (opts.signal?.aborted && !timer.aborted) {
        throw Object.assign(new Error("The request was cancelled."), {
          name: "AbortError",
          code: "cancelled",
        });
      }
      if (signal.aborted) {
        throw new RequestTimeoutError({
          url: apiUrl,
          seconds: Math.max(1, Math.round(ms / 1000)),
          // Any non-GET may have taken effect before the timeout, a keyed write included: the idempotency key is a fresh
          // UUID per invocation and is not reused across runs, so a blind retry would create a second billable resource.
          // Warn the user to check first rather than inviting "try again".
          write: method !== "GET",
        });
      }
      throw e;
    }
    unlink();
    if (bytes) {
      return { status: res.status, data: { bytes } };
    }
    if (opts.raw && res.ok) {
      return {
        status: res.status,
        data: { text, contentType: res.headers.get("content-type") },
      };
    }
    /** @type {any} */
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const retry = retryAfterSeconds(res.headers.get("retry-after"));
      throw new ApiError({
        status: res.status,
        code: data?.error?.code ?? `http_${res.status}`,
        message:
          data?.error?.message ??
          `The request failed with HTTP ${res.status}${res.statusText ? ` (${res.statusText})` : ""}. ${
            res.status === 404 || res.status === 405
              ? `The answer did not come from the Apidly API: check the API address (${apiUrl}, set by --api-url, APIDLY_API_URL or \`apidly config set api-url\`).`
              : res.status === 401
                ? "The API key is missing, wrong or revoked."
                : res.status === 403
                  ? "The key or the member's role may not do this: check the key's scope."
                  : res.status === 429 || res.status >= 500
                    ? "Retry in a moment, and contact support with the request id if it continues."
                    : "Check the request, and contact support with the request id if it continues."
          }`,
        retryAfter: retry,
        requestId: res.headers.get("x-request-id") ?? data?.error?.requestId,
        fields: Array.isArray(data?.error?.fields) ? data.error.fields : null,
        docsUrl:
          typeof data?.error?.docsUrl === "string" ? data.error.docsUrl : null,
        alternatives: Array.isArray(data?.error?.alternatives)
          ? data.error.alternatives
          : null,
        details: errorDetails(data?.error),
        raw: {
          method,
          url: url.toString(),
          status: res.status,
          headers: Object.fromEntries(res.headers.entries()),
          body: text,
        },
      });
    }
    if (data === null && text.trim() !== "" && text.trim() !== "null") {
      // A 2xx that is not JSON is not our API (a captive portal, a wrong address): say so instead of failing later on
      // a missing field.
      throw new CliError(
        `The answer from ${apiUrl} is not JSON, so it did not come from the Apidly API. Check the API address (--api-url, APIDLY_API_URL or \`apidly config set api-url\`).`
      );
    }
    return { status: res.status, data };
  }

  /** @type {(method: string, path: string, opts?: { query?: Record<string, unknown>, body?: unknown, idempotencyKey?: string, rawBody?: string, contentType?: string, raw?: boolean, binary?: boolean, anonymous?: boolean, sessionId?: string, noRetry?: boolean, timeoutMs?: number, signal?: AbortSignal }) => Promise<any>} */
  const request = async (method, path, opts) =>
    (await requestFull(method, path, opts)).data;
  const id = pathSegment;

  /**
   * Follow `nextCursor` on a list endpoint.
   * @param {string} path
   * @param {string} key array property of the response ("servers", "keys", ...)
   * @param {Record<string, unknown>} [query] extra query parameters
   * @param {{ limit?: number, cursor?: string, maxPageSize?: number }} [opts] limit: stop after this many items (default: all pages)
   * @returns {Promise<{ items: any[], nextCursor: string | null, raw: any }>}
   */
  async function list(path, key, query = {}, opts = {}) {
    const want = opts.limit ?? Number.POSITIVE_INFINITY;
    const max = opts.maxPageSize ?? 200;
    /** @type {any[]} */
    const items = [];
    let cursor = opts.cursor ?? null;
    let raw = null;
    const seen = new Set();
    do {
      const size = Math.min(max, want - items.length);
      const page = await request("GET", path, {
        query: {
          ...query,
          limit: Number.isFinite(size) ? size : max,
          cursor,
        },
      });
      raw ??= page;
      items.push(...(page[key] ?? []));
      cursor = page.nextCursor ?? null;
      if (cursor && seen.has(cursor)) {
        // A cursor that comes back would loop forever (and grow memory): stop with an error instead.
        throw new Error(
          `The list from ${path} returned the cursor ${JSON.stringify(cursor)} twice, so it cannot be read to the end. Try again, or use --limit.`
        );
      }
      seen.add(cursor);
    } while (cursor && items.length < want);
    return { items, nextCursor: cursor, raw };
  }

  /**
   * `GET /volumes/options` (or its deprecated alias `/volumes/offers`, same answer); `option` and its older name
   * `offer` both carry the price.
   */
  const volumeOptions = async (
    /** @type {number} */ sizeGb,
    /** @type {string | undefined} */ planId,
    /** @type {"/volumes/options" | "/volumes/offers"} */ path = "/volumes/options"
  ) => {
    /** @type {any} */
    const r = await request("GET", path, {
      query: planId ? { sizeGb, planId } : { sizeGb },
    });
    const option = r?.option ?? r?.offer;
    return option ? { ...r, option, offer: option } : r;
  };
  return {
    requestFull,
    request,
    list,
    me: () => request("GET", "/me"),
    /** Template, plan and prices the console's Quick start would choose for a goal (read only). */
    quickstart: (
      /** @type {string} */ goal,
      /** @type {{ maxHourlyUsd?: string, hours?: number }} */ q = {}
    ) => request("GET", "/quickstart", { query: { goal, ...q } }),
    /** Run a model by name: what it is, what it needs and the plan that fits (read only). */
    resolveModel: (
      /** @type {string} */ model,
      /** @type {{ maxHourlyUsd?: string }} */ q = {}
    ) => request("POST", "/models/resolve", { body: { model, ...q } }),
    openapiUrl: () => `${apiUrl}/api/v1/openapi.json`,
    openapi: () => request("GET", "/openapi.json", { anonymous: true }),
    teamRoles: () => request("GET", "/team/roles"),
    createRole: (/** @type {unknown} */ body, key = randomUUID()) =>
      request("POST", "/team/roles", {
        body,
        idempotencyKey: key,
      }),
    updateRole: (/** @type {string} */ rid, /** @type {unknown} */ body) =>
      request("PATCH", `/team/roles/${id(rid)}`, { body }),
    deleteRole: (/** @type {string} */ rid) =>
      request("DELETE", `/team/roles/${id(rid)}`),
    resendInvitation: (/** @type {string} */ iid) =>
      request("POST", `/team/invitations/${id(iid)}/resend`),
    quoteCancelReservation: (/** @type {string} */ rid) =>
      request("GET", `/reservations/${id(rid)}/cancel`),
    cancelReservation: (
      /** @type {string} */ rid,
      /** @type {unknown} */ body,
      /** @type {string} */ key
    ) =>
      request("POST", `/reservations/${id(rid)}/cancel`, {
        body,
        idempotencyKey: key,
      }),
    inbox: (/** @type {number | undefined} */ limit) =>
      request("GET", "/notifications", { query: { limit } }),
    markNotificationsRead: () => request("POST", "/notifications/read"),
    tickets: (
      /** @type {{ status?: string }} */ q = {},
      /** @type {any} */ o = {}
    ) => list("/support/tickets", "tickets", q, o),
    ticket: (/** @type {string} */ tid) =>
      request("GET", `/support/tickets/${id(tid)}`),
    openTicket: (/** @type {unknown} */ body, key = randomUUID()) =>
      request("POST", "/support/tickets", {
        body,
        idempotencyKey: key,
      }),
    replyTicket: (
      /** @type {string} */ tid,
      /** @type {string} */ message,
      key = randomUUID()
    ) =>
      request("POST", `/support/tickets/${id(tid)}/messages`, {
        body: { message },
        idempotencyKey: key,
      }),
    closeTicket: (/** @type {string} */ tid) =>
      request("POST", `/support/tickets/${id(tid)}/close`),
    /** The planned starts and stops as iCalendar text. */
    automationCalendar: async (
      /** @type {string} */ sid,
      /** @type {number | undefined} */ weeks
    ) =>
      (
        await requestFull("GET", `/servers/${id(sid)}/automation/calendar`, {
          raw: true,
          ...(weeks === undefined ? {} : { query: { weeks } }),
        })
      ).data.text,
    downloadLogs: async (/** @type {string} */ sid) =>
      (
        await requestFull("GET", `/servers/${id(sid)}/logs/download`, {
          raw: true,
        })
      ).data.text,
    invitations: (/** @type {any} */ o) =>
      list("/team/invitations", "invitations", {}, o),
    invite: (/** @type {unknown} */ body, /** @type {string} */ key) =>
      request("POST", "/team/invitations", { body, idempotencyKey: key }),
    revokeInvitation: (/** @type {string} */ iid) =>
      request("DELETE", `/team/invitations/${id(iid)}`),
    setMemberRole: (/** @type {string} */ uid, /** @type {string} */ role) =>
      request("PATCH", `/team/members/${id(uid)}`, { body: { role } }),
    removeMember: (/** @type {string} */ uid) =>
      request("DELETE", `/team/members/${id(uid)}`),
    /** `monthlyLimitCents` null removes the member's monthly spending limit. */
    setMemberLimit: (
      /** @type {string} */ uid,
      /** @type {{ monthlyLimitCents: number | null }} */ body
    ) => request("PUT", `/team/members/${id(uid)}/spending-limit`, { body }),
    statements: (/** @type {any} */ o) =>
      list("/statements", "statements", {}, o),
    statement: (/** @type {string} */ month) =>
      request("GET", `/statements/${id(month)}`),
    /** The month's statement as CSV text. */
    statementCsv: async (/** @type {string} */ month) =>
      (
        await requestFull("GET", `/statements/${id(month)}`, {
          query: { format: "csv" },
          raw: true,
        })
      ).data.text,
    /** The month's statement as a PDF (Buffer). */
    statementPdf: async (
      /** @type {string} */ month,
      /** @type {string | undefined} */ lang
    ) =>
      (
        await requestFull("GET", `/statements/${id(month)}`, {
          query: { format: "pdf", lang },
          binary: true,
        })
      ).data.bytes,
    /** The payment receipt of a top-up ledger entry as a PDF (Buffer). */
    receiptPdf: async (
      /** @type {string} */ entryId,
      /** @type {string | undefined} */ lang
    ) =>
      (
        await requestFull("GET", `/ledger/${id(entryId)}/receipt`, {
          query: { lang },
          binary: true,
        })
      ).data.bytes,
    referrals: () => request("GET", "/referrals"),
    planFilters: () => request("GET", "/plan-filters"),
    savePlanFilter: (/** @type {unknown} */ body, /** @type {string} */ key) =>
      request("POST", "/plan-filters", { body, idempotencyKey: key }),
    deletePlanFilter: (/** @type {string} */ fid) =>
      request("DELETE", `/plan-filters/${id(fid)}`),
    listAlerts: (/** @type {Record<string, unknown>} */ query = {}) =>
      request("GET", "/alerts", { query }),
    getAlert: (/** @type {string} */ aid) =>
      request("GET", `/alerts/${id(aid)}`),
    createAlert: (/** @type {unknown} */ body, key = randomUUID()) =>
      request("POST", "/alerts", {
        body,
        idempotencyKey: key,
      }),
    updateAlert: (/** @type {string} */ aid, /** @type {unknown} */ body) =>
      request("PATCH", `/alerts/${id(aid)}`, { body }),
    deleteAlert: (/** @type {string} */ aid) =>
      request("DELETE", `/alerts/${id(aid)}`),
    planWatches: () => request("GET", "/plan-watches"),
    watchPlan: (/** @type {string} */ planId) =>
      request("POST", "/plan-watches", { body: { planId, consent: true } }),
    unwatchPlan: (/** @type {string} */ planId) =>
      request("DELETE", `/plan-watches/${id(planId)}`),
    volumeFit: (/** @type {string} */ plan) =>
      request("GET", "/volumes/fit", { query: { plan } }),
    templateShares: (/** @type {string} */ tid) =>
      request("GET", `/templates/${id(tid)}/share`),
    exportTemplate: (/** @type {string} */ tid) =>
      request("GET", `/templates/${id(tid)}/export`),
    importTemplateFile: (
      /** @type {string} */ json,
      /** @type {string} */ key
    ) =>
      request("POST", "/templates/import", {
        body: { json },
        idempotencyKey: key,
      }),
    importSharedTemplate: (
      /** @type {string} */ token,
      /** @type {string} */ key
    ) =>
      request("POST", `/template-shares/${id(token)}/import`, {
        idempotencyKey: key,
      }),
    reportSharedTemplate: (
      /** @type {string} */ token,
      /** @type {unknown} */ body,
      /** @type {string} */ key
    ) =>
      request("POST", `/template-shares/${id(token)}/report`, {
        body,
        idempotencyKey: key,
      }),
    budgetStatus: () => request("GET", "/budget/status"),
    /** One invoice's printable page as HTML text. */
    invoiceHtml: async (
      /** @type {string} */ iid,
      /** @type {string | undefined} */ lang
    ) =>
      (
        await requestFull("GET", `/invoices/${id(iid)}`, {
          query: { lang },
          raw: true,
        })
      ).data.text,
    /** Usage or ledger of a whole range as CSV text. */
    billingExport: async (/** @type {Record<string, unknown>} */ q) =>
      (await requestFull("GET", "/billing/export", { query: q, raw: true }))
        .data.text,
    /** The filtered activity trail as CSV text. */
    activityExport: async (/** @type {Record<string, unknown>} */ q) =>
      (await requestFull("GET", "/activity/export", { query: q, raw: true }))
        .data.text,
    requestRefund: (/** @type {unknown} */ body, /** @type {string} */ key) =>
      request("POST", "/billing/refund-requests", {
        body,
        idempotencyKey: key,
      }),
    redeemPromo: (/** @type {string} */ code) =>
      request("POST", "/billing/promo", { body: { code } }),
    serverCost: (/** @type {string} */ sid) =>
      request("GET", `/servers/${id(sid)}/billing`),
    portalHealth: (/** @type {string} */ sid) =>
      request("GET", `/servers/${id(sid)}/portal-health`),
    updateOrganization: (/** @type {unknown} */ body) =>
      request("PATCH", "/organization", { body }),
    orgDefaults: () => request("GET", "/organization/defaults"),
    setOrgDefaults: (/** @type {unknown} */ body) =>
      request("PATCH", "/organization/defaults", { body }),
    profile: () => request("GET", "/me/profile"),
    updateProfile: (/** @type {unknown} */ body) =>
      request("PATCH", "/me/profile", { body }),
    signIns: () => request("GET", "/me/sign-ins"),
    networks: () => request("GET", "/activity/networks"),
    listChildren: () => request("GET", "/children"),
    childrenUsage: () => request("GET", "/children/usage"),
    getChild: (/** @type {string} */ cid) =>
      request("GET", `/children/${id(cid)}`),
    createChild: (/** @type {unknown} */ body, /** @type {string} */ key) =>
      request("POST", "/children", { body, idempotencyKey: key }),
    updateChild: (/** @type {string} */ cid, /** @type {unknown} */ body) =>
      request("PATCH", `/children/${id(cid)}`, { body }),
    childAction: (
      /** @type {string} */ cid,
      /** @type {"suspend" | "resume" | "close"} */ action
    ) => request("POST", `/children/${id(cid)}/${action}`),
    listCreditTransfers: (
      /** @type {{ limit?: number, cursor?: string }} */ q = {}
    ) => request("GET", "/credit-transfers", { query: q }),
    createCreditTransfer: (
      /** @type {unknown} */ body,
      /** @type {string} */ key
    ) => request("POST", "/credit-transfers", { body, idempotencyKey: key }),
    planHistory: (/** @type {string} */ pid) =>
      request("GET", `/plans/${id(pid)}/history`),
    shareTemplate: (
      /** @type {string} */ tid,
      /** @type {unknown} */ body,
      key = randomUUID()
    ) =>
      request("POST", `/templates/${id(tid)}/share`, {
        body,
        idempotencyKey: key,
      }),
    unshareTemplate: (
      /** @type {string} */ tid,
      /** @type {string | undefined} */ shareId
    ) =>
      request("DELETE", `/templates/${id(tid)}/share`, {
        query: shareId ? { shareId } : undefined,
      }),
    recreate: (/** @type {string} */ sid) =>
      request("POST", `/servers/${id(sid)}/recreate`),
    /** Deprecated path of `recreate`, used only by the hidden `apidly recycle`. */
    recycle: (/** @type {string} */ sid) =>
      request("POST", `/servers/${id(sid)}/recycle`),
    hardReboot: (/** @type {string} */ sid) =>
      request("POST", `/servers/${id(sid)}/hard-reboot`),
    serverUsage: (
      /** @type {string} */ sid,
      /** @type {{ from?: string, to?: string }} */ q
    ) => request("GET", `/servers/${id(sid)}/usage`, { query: q }),
    duplicateTemplate: (/** @type {string} */ tid, key = randomUUID()) =>
      request("POST", `/templates/${id(tid)}/duplicate`, {
        idempotencyKey: key,
      }),
    /** A private template from the launch settings of server `sid` (secret values are not copied). */
    saveServerTemplate: (
      /** @type {string} */ sid,
      /** @type {{ name?: string, summary?: string }} */ body,
      /** @type {string | undefined} */ idem
    ) =>
      request("POST", `/servers/${id(sid)}/template`, {
        body,
        ...(idem ? { idempotencyKey: idem } : {}),
      }),
    templateRevisions: (/** @type {string} */ tid) =>
      request("GET", `/templates/${id(tid)}/revisions`),
    restoreTemplateRevision: (
      /** @type {string} */ tid,
      /** @type {number} */ rev
    ) => request("POST", `/templates/${id(tid)}/revisions/${rev}/restore`),
    automation: (/** @type {string} */ sid) =>
      request("GET", `/servers/${id(sid)}/automation`),
    setAutomation: (/** @type {string} */ sid, /** @type {unknown} */ body) =>
      request("PUT", `/servers/${id(sid)}/automation`, { body }),
    clearAutomation: (/** @type {string} */ sid) =>
      request("DELETE", `/servers/${id(sid)}/automation`),
    quote: (/** @type {string} */ sid) =>
      request("POST", `/servers/${id(sid)}/reservation/quote`),
    reserve: (
      /** @type {string} */ sid,
      /** @type {unknown} */ body,
      /** @type {string} */ key
    ) =>
      request("POST", `/servers/${id(sid)}/reservation`, {
        body,
        idempotencyKey: key,
      }),
    extend: (
      /** @type {string} */ sid,
      /** @type {unknown} */ body,
      /** @type {string} */ key
    ) =>
      request("POST", `/servers/${id(sid)}/reservation/extend`, {
        body,
        idempotencyKey: key,
      }),
    reservations: (
      /** @type {{ status?: string }} */ q = {},
      /** @type {any} */ o = {}
    ) => list("/reservations", "reservations", q, o),
    volumes: (/** @type {any} */ o) => list("/volumes", "volumes", {}, o),
    volume: (/** @type {string} */ vid) =>
      request("GET", `/volumes/${id(vid)}`),
    volumeOptions,
    /** @deprecated Deprecated path of `volumeOptions`, used only by `apidly volumes offers` (its deprecated name). */
    volumeOffers: (
      /** @type {number} */ sizeGb,
      /** @type {string | undefined} */ planId
    ) => volumeOptions(sizeGb, planId, "/volumes/offers"),
    volumeAvailability: (/** @type {string} */ vid) =>
      request("GET", `/volumes/${id(vid)}/availability`),
    createVolume: (/** @type {unknown} */ body) =>
      request("POST", "/volumes", { body }),
    deleteVolume: (/** @type {string} */ vid, /** @type {string} */ confirm) =>
      request("DELETE", `/volumes/${id(vid)}`, { query: { confirm } }),
    renameVolume: (/** @type {string} */ vid, /** @type {string} */ name) =>
      request("PATCH", `/volumes/${id(vid)}`, { body: { name } }),
    cloneVolume: (
      /** @type {string} */ vid,
      /** @type {unknown} */ body,
      /** @type {string | undefined} */ key
    ) =>
      request("POST", `/volumes/${id(vid)}/clone`, {
        body,
        idempotencyKey: key,
      }),
    importQuote: (/** @type {string} */ vid, /** @type {unknown} */ body) =>
      request("POST", `/volumes/${id(vid)}/import/quote`, { body }),
    startImport: (
      /** @type {string} */ vid,
      /** @type {unknown} */ body,
      /** @type {string | undefined} */ key
    ) =>
      request("POST", `/volumes/${id(vid)}/import`, {
        body,
        idempotencyKey: key,
      }),
    transfers: (/** @type {any} */ o) => list("/transfers", "transfers", {}, o),
    transfer: (/** @type {string} */ tid) =>
      request("GET", `/transfers/${id(tid)}`),
    startTransfer: (/** @type {unknown} */ body) =>
      request("POST", "/transfers", { body }),
    cancelTransfer: (/** @type {string} */ tid) =>
      request("DELETE", `/transfers/${id(tid)}`),
    cloudConnections: (/** @type {any} */ o) =>
      list("/cloud-connections", "connections", {}, o),
    addCloudConnection: (/** @type {unknown} */ body, key = randomUUID()) =>
      request("POST", "/cloud-connections", { body, idempotencyKey: key }),
    deleteCloudConnection: (/** @type {string} */ cid) =>
      request("DELETE", `/cloud-connections/${id(cid)}`),
    registries: (/** @type {any} */ o) =>
      list("/registries", "registries", {}, o),
    addRegistry: (/** @type {unknown} */ body, key = randomUUID()) =>
      request("POST", "/registries", { body, idempotencyKey: key }),
    updateRegistry: (/** @type {string} */ rid, /** @type {unknown} */ body) =>
      request("PATCH", `/registries/${id(rid)}`, { body }),
    transferSchedules: (/** @type {any} */ o) =>
      list("/transfers/schedules", "schedules", {}, o),
    createTransferSchedule: (/** @type {unknown} */ body) =>
      request("POST", "/transfers/schedules", { body }),
    restoreBackup: (
      /** @type {string} */ tid,
      /** @type {unknown} */ body,
      key = randomUUID()
    ) =>
      request("POST", `/transfers/${id(tid)}/restore`, {
        body,
        idempotencyKey: key,
      }),
    deleteTransferSchedule: (/** @type {string} */ sid) =>
      request("DELETE", `/transfers/schedules/${id(sid)}`),
    deleteRegistry: (/** @type {string} */ rid) =>
      request("DELETE", `/registries/${id(rid)}`),
    checkRegistry: (/** @type {string} */ rid) =>
      request("POST", `/registries/${id(rid)}/check`),
    variableSets: () => request("GET", "/variable-sets"),
    variableSet: (/** @type {string} */ ref) =>
      request("GET", `/variable-sets/${id(ref)}`),
    createVariableSet: (/** @type {unknown} */ body, key = randomUUID()) =>
      request("POST", "/variable-sets", { body, idempotencyKey: key }),
    updateVariableSet: (
      /** @type {string} */ ref,
      /** @type {unknown} */ body
    ) => request("PATCH", `/variable-sets/${id(ref)}`, { body }),
    deleteVariableSet: (/** @type {string} */ ref) =>
      request("DELETE", `/variable-sets/${id(ref)}`),
    apiKeys: () => request("GET", "/api-keys"),
    createApiKey: (/** @type {unknown} */ body, key = randomUUID()) =>
      request("POST", "/api-keys", { body, idempotencyKey: key }),
    revokeApiKey: (/** @type {string} */ kid) =>
      request("DELETE", `/api-keys/${id(kid)}`),
    updateApiKey: (/** @type {string} */ kid, /** @type {unknown} */ body) =>
      request("PATCH", `/api-keys/${id(kid)}`, { body }),
    rotateApiKey: (
      /** @type {string} */ kid,
      /** @type {unknown} */ body,
      key = randomUUID()
    ) =>
      request("POST", `/api-keys/${id(kid)}/rotate`, {
        body,
        idempotencyKey: key,
      }),
    setApiKeyLimit: (/** @type {string} */ kid, /** @type {unknown} */ body) =>
      request("PUT", `/api-keys/${id(kid)}/spending-limit`, { body }),
    endpoints: () => request("GET", "/endpoints"),
    endpoint: (/** @type {string} */ eid) =>
      request("GET", `/endpoints/${id(eid)}`),
    createEndpoint: (/** @type {unknown} */ body) =>
      request("POST", "/endpoints", { body }),
    /** `POST /endpoints` with `model`; `dryRun` answers the choice only. */
    createEndpointFromModel: (
      /** @type {unknown} */ body,
      /** @type {boolean} */ dryRun = false
    ) =>
      request("POST", "/endpoints", {
        body,
        ...(dryRun ? { query: { dryRun: "1" } } : {}),
      }),
    updateEndpoint: (/** @type {string} */ eid, /** @type {unknown} */ body) =>
      request("PATCH", `/endpoints/${id(eid)}`, { body }),
    deleteEndpoint: (/** @type {string} */ eid) =>
      request("DELETE", `/endpoints/${id(eid)}`),
    endpointAction: (
      /** @type {string} */ eid,
      /** @type {"pause"|"resume"|"stop"} */ action
    ) => request("POST", `/endpoints/${id(eid)}/${action}`),
    endpointRollout: (
      /** @type {string} */ eid,
      /** @type {"resume"|"cancel"|"start"|"rollback"} */ action
    ) => request("POST", `/endpoints/${id(eid)}/rollout`, { body: { action } }),
    endpointGroups: (/** @type {string} */ eid) =>
      request("GET", `/endpoints/${id(eid)}/groups`),
    setEndpointGroups: (
      /** @type {string} */ eid,
      /** @type {unknown[]} */ groups
    ) => request("PUT", `/endpoints/${id(eid)}/groups`, { body: { groups } }),
    setEndpointApiKey: (
      /** @type {string} */ eid,
      /** @type {string|null} */ apiKeyId
    ) =>
      request("PUT", `/endpoints/${id(eid)}/api-key`, { body: { apiKeyId } }),
    endpointMetrics: (
      /** @type {string} */ eid,
      /** @type {string} */ window
    ) => request("GET", `/endpoints/${id(eid)}/metrics`, { query: { window } }),
    endpointJobLogs: (
      /** @type {string} */ eid,
      /** @type {string} */ jid,
      /** @type {Record<string, unknown>} */ q
    ) =>
      request("GET", `/endpoints/${id(eid)}/jobs/${id(jid)}/logs`, {
        query: q,
      }),
    endpointPresets: (/** @type {string} */ eid) =>
      request("GET", `/endpoints/${id(eid)}/presets`),
    applyEndpointPreset: (
      /** @type {string} */ eid,
      /** @type {string} */ preset
    ) => request("POST", `/endpoints/${id(eid)}/presets`, { body: { preset } }),
    endpointReleases: (
      /** @type {string} */ eid,
      /** @type {Record<string, unknown>} */ q
    ) => request("GET", `/endpoints/${id(eid)}/releases`, { query: q }),
    restoreEndpointRelease: (
      /** @type {string} */ eid,
      /** @type {number} */ version
    ) =>
      request(
        "POST",
        `/endpoints/${id(eid)}/releases/${encodeURIComponent(String(version))}/restore`,
        { body: {} }
      ),
    /** Forward a request to an endpoint worker; resolves to `{ status, data: { text, contentType } }`. */
    invoke: (
      /** @type {string} */ eid,
      /** @type {string} */ path,
      /** @type {{ method?: string, body?: string, contentType?: string, openai?: boolean, sessionId?: string, noRetry?: boolean, timeoutMs?: number, signal?: AbortSignal }} */ o = {}
    ) => {
      const [p = "", qs = ""] = path.replace(/^\/+/, "").split("?");
      return requestFull(
        o.method ?? "GET",
        `/endpoints/${id(eid)}/${o.openai ? "openai/v1" : "proxy"}/${subPath(p)}${qs ? `?${qs}` : ""}`,
        {
          rawBody: o.body,
          contentType: o.contentType,
          raw: true,
          sessionId: o.sessionId,
          noRetry: o.noRetry,
          timeoutMs: o.timeoutMs,
          signal: o.signal,
        }
      );
    },
    endpointJobs: (/** @type {string} */ eid, /** @type {number} */ limit) =>
      request("GET", `/endpoints/${id(eid)}/jobs`, { query: { limit } }),
    endpointJob: (
      /** @type {string} */ eid,
      /** @type {string} */ jid,
      /** @type {number} */ waitSeconds = 0,
      /** @type {{ noRetry?: boolean, timeoutMs?: number, signal?: AbortSignal }} */ o = {}
    ) =>
      request("GET", `/endpoints/${id(eid)}/jobs/${id(jid)}`, {
        query: { waitSeconds: waitSeconds || undefined },
        ...o,
      }),
    retryJob: (
      /** @type {string} */ eid,
      /** @type {string} */ jid,
      /** @type {Record<string, unknown>} */ body,
      /** @type {string} */ key
    ) =>
      request("POST", `/endpoints/${id(eid)}/jobs/${id(jid)}/retry`, {
        body,
        idempotencyKey: key,
      }),
    purgeJobs: (
      /** @type {string} */ eid,
      /** @type {Record<string, unknown>} */ body
    ) => request("POST", `/endpoints/${id(eid)}/jobs/purge`, { body }),
    endpointHealth: (/** @type {string} */ eid) =>
      request("GET", `/endpoints/${id(eid)}/health`),
    submitJob: (
      /** @type {string} */ eid,
      /** @type {unknown} */ body,
      /** @type {{ timeoutMs?: number, signal?: AbortSignal }} */ o = {}
    ) => request("POST", `/endpoints/${id(eid)}/jobs`, { body, ...o }),
    cancelJob: (/** @type {string} */ eid, /** @type {string} */ jid) =>
      request("POST", `/endpoints/${id(eid)}/jobs/${id(jid)}/cancel`),
    endpointRequests: (
      /** @type {string} */ eid,
      /** @type {Record<string, unknown>} */ q
    ) => request("GET", `/endpoints/${id(eid)}/requests`, { query: q }),
    /**
     * One connection of the live worker stream: `snapshot`, `worker`, `end` and `error` events, ending when the server
     * closes it (after a few minutes) or `signal` aborts. A refusal (bad key, no such endpoint) throws an `ApiError`.
     */
    async *endpointWorkerEvents(
      /** @type {string} */ eid,
      /** @type {{ signal?: AbortSignal, lastEventId?: string | null }} */ o = {}
    ) {
      /** @type {Record<string, string>} */
      const headers = {
        accept: "text/event-stream",
        "user-agent": `apidly-cli/${CLI_VERSION}`,
      };
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }
      if (o.lastEventId) {
        headers["last-event-id"] = o.lastEventId;
      }
      const res = await fetchImpl(
        new URL(`${apiUrl}/api/v1/endpoints/${id(eid)}/workers/stream`),
        { method: "GET", headers, signal: o.signal }
      );
      if (!res.ok) {
        const text = await res.text();
        /** @type {any} */
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = null;
        }
        throw new ApiError({
          status: res.status,
          code: data?.error?.code ?? `http_${res.status}`,
          message:
            data?.error?.message ??
            `The request failed with HTTP ${res.status}${res.statusText ? ` (${res.statusText})` : ""}.`,
          retryAfter: retryAfterSeconds(res.headers.get("retry-after")),
          requestId: res.headers.get("x-request-id") ?? data?.error?.requestId,
          details: errorDetails(data?.error),
        });
      }
      yield* parseSse(res.body);
    },
    endpointLogs: (
      /** @type {string} */ eid,
      /** @type {Record<string, unknown>} */ q
    ) => request("GET", `/endpoints/${id(eid)}/logs`, { query: q }),
    /** The request log as CSV text. */
    endpointRequestsCsv: async (
      /** @type {string} */ eid,
      /** @type {Record<string, unknown>} */ q
    ) =>
      (
        await requestFull("GET", `/endpoints/${id(eid)}/requests`, {
          query: { ...q, format: "csv" },
          raw: true,
        })
      ).data.text,
    functions: (/** @type {string | undefined} */ tag) =>
      request("GET", "/functions", { query: { tag } }),
    fn: (/** @type {string} */ name) =>
      request("GET", `/functions/${id(name)}`),
    deployFunction: (/** @type {unknown} */ body) =>
      request("POST", "/functions", { body }),
    deleteFunction: (/** @type {string} */ name) =>
      request("DELETE", `/functions/${id(name)}`),
    createFunctionCall: (
      /** @type {string} */ name,
      /** @type {unknown} */ body
    ) => request("POST", `/functions/${id(name)}/calls`, { body }),
    /** @param {string} name @param {string} callId @param {number} [waitSeconds] */
    functionCall: (name, callId, waitSeconds) =>
      request("GET", `/functions/${id(name)}/calls/${id(callId)}`, {
        query: { waitSeconds },
      }),
    cancelFunctionCall: (
      /** @type {string} */ name,
      /** @type {string} */ callId
    ) => request("POST", `/functions/${id(name)}/calls/${id(callId)}/cancel`),
    functionVersions: (/** @type {string} */ name) =>
      request("GET", `/functions/${id(name)}/versions`),
    rollbackFunction: (
      /** @type {string} */ name,
      /** @type {number} */ version
    ) =>
      request("POST", `/functions/${id(name)}/rollback`, { body: { version } }),
    functionLogs: (
      /** @type {string} */ name,
      /** @type {Record<string, unknown>} */ q
    ) => request("GET", `/functions/${id(name)}/logs`, { query: q }),
    budget: () => request("GET", "/budget"),
    setBudget: (/** @type {unknown} */ body) =>
      request("PUT", "/budget", { body }),
    billingSummary: () => request("GET", "/billing/summary"),
    /** Turns auto top-up off (`billing.autoTopupApi`); the API never turns it on. */
    disableAutoTopup: () =>
      request("PATCH", "/billing/auto-topup", { body: { enabled: false } }),
    topupBonus: () => request("GET", "/billing/topup-bonus"),
    billingDetails: () => request("GET", "/billing/details"),
    setBillingDetails: (/** @type {unknown} */ body) =>
      request("PUT", "/billing/details", { body }),
    notificationPrefs: () => request("GET", "/notification-preferences"),
    setNotificationPrefs: (/** @type {unknown} */ body) =>
      request("PUT", "/notification-preferences", { body }),
    activity: (
      /** @type {Record<string, unknown>} */ q = {},
      /** @type {any} */ o = {}
    ) => list("/activity", "activity", q, { ...o, maxPageSize: 100 }),
    team: (/** @type {any} */ o) => list("/team/members", "members", {}, o),
    /** Plans; `q` holds the server-side filters and sort (gpu, minVramGb, ..., sort). */
    plans: (
      /** @type {any} */ o,
      /** @type {Record<string, unknown>} */ q = {}
    ) => list("/plans", "plans", q, o),
    /** The public price list (`GET /public/plans`): readable without a key. */
    publicPlans: (/** @type {Record<string, unknown>} */ q = {}) =>
      request("GET", "/public/plans", { query: q }),
    /** The per-token Model API: models with prices, then chat, completion and embedding calls (OpenAI wire format). */
    modelApiModels: () => request("GET", "/models"),
    modelApiChat: (/** @type {unknown} */ body) =>
      request("POST", "/chat/completions", { body }),
    modelApiComplete: (/** @type {unknown} */ body) =>
      request("POST", "/completions", { body }),
    modelApiEmbed: (/** @type {unknown} */ body) =>
      request("POST", "/embeddings", { body }),
    /**
     * A streamed chat (`/chat/completions`) or text (`/completions`) call: the `data:` chunks of the answer as parsed
     * objects, ending at `[DONE]`. `body` gets `stream: true`. A refusal throws an `ApiError`.
     */
    async *modelApiStream(
      /** @type {"/chat/completions" | "/completions"} */ path,
      /** @type {Record<string, unknown>} */ body,
      /** @type {{ signal?: AbortSignal }} */ o = {}
    ) {
      /** @type {Record<string, string>} */
      const headers = {
        accept: "text/event-stream",
        "content-type": "application/json",
        "user-agent": `apidly-cli/${CLI_VERSION}`,
      };
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }
      const res = await fetchImpl(new URL(`${apiUrl}/api/v1${path}`), {
        method: "POST",
        headers,
        body: JSON.stringify({ ...body, stream: true }),
        signal: o.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        /** @type {any} */
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = null;
        }
        throw new ApiError({
          status: res.status,
          code: data?.error?.code ?? `http_${res.status}`,
          message:
            data?.error?.message ??
            `The request failed with HTTP ${res.status}${res.statusText ? ` (${res.statusText})` : ""}.`,
          retryAfter: retryAfterSeconds(res.headers.get("retry-after")),
          requestId: res.headers.get("x-request-id") ?? data?.error?.requestId,
          details: errorDetails(data?.error),
        });
      }
      for await (const ev of parseSse(res.body)) {
        if (ev.data.trim() === "[DONE]") {
          return;
        }
        try {
          yield JSON.parse(ev.data);
        } catch {
          // A line that is not JSON is not a chunk; skip it.
        }
      }
    },
    gpus: (/** @type {any} */ o) => list("/gpus", "gpus", {}, o),
    benchmarks: (
      /** @type {any} */ o,
      /** @type {Record<string, unknown>} */ q = {}
    ) => list("/benchmarks", "benchmarks", q, o),
    regions: (/** @type {any} */ o) => list("/regions", "regions", {}, o),
    templates: (
      /** @type {any} */ o,
      /** @type {{ q?: string, category?: string, source?: "builtin" | "own", vramGb?: number }} */ q = {}
    ) => list("/templates", "templates", q, o),
    template: (/** @type {string} */ tid) =>
      request("GET", `/templates/${id(tid)}`),
    createTemplate: (/** @type {unknown} */ body) =>
      request("POST", "/templates", { body }),
    updateTemplate: (/** @type {string} */ tid, /** @type {unknown} */ body) =>
      request("PATCH", `/templates/${id(tid)}`, { body }),
    deleteTemplate: (/** @type {string} */ tid) =>
      request("DELETE", `/templates/${id(tid)}`),
    sshKeys: (/** @type {any} */ o) => list("/ssh-keys", "keys", {}, o),
    addSshKey: (/** @type {unknown} */ body, key = randomUUID()) =>
      request("POST", "/ssh-keys", { body, idempotencyKey: key }),
    sshKey: (/** @type {string} */ kid) =>
      request("GET", `/ssh-keys/${id(kid)}`),
    deleteSshKey: (/** @type {string} */ kid) =>
      request("DELETE", `/ssh-keys/${id(kid)}`),
    renameSshKey: (/** @type {string} */ kid, /** @type {string} */ name) =>
      request("PATCH", `/ssh-keys/${id(kid)}`, { body: { name } }),
    avoidMachine: (
      /** @type {string} */ sid,
      /** @type {{ reason?: string }} */ body = {}
    ) => request("POST", `/servers/${id(sid)}/avoid-machine`, { body }),
    avoidedMachines: () => request("GET", "/avoided-machines"),
    unavoidMachine: (/** @type {string} */ eid) =>
      request("DELETE", `/avoided-machines/${id(eid)}`),
    servers: (
      /** @type {{ includeDestroyed?: boolean, status?: string, pricing?: string, q?: string, tag?: string }} */ q = {},
      /** @type {any} */ o = {}
    ) =>
      list(
        "/servers",
        "servers",
        {
          includeDestroyed: q.includeDestroyed ? 1 : undefined,
          status: q.status,
          pricing: q.pricing,
          q: q.q,
          tag: q.tag,
        },
        o
      ),
    server: (/** @type {string} */ sid) =>
      request("GET", `/servers/${id(sid)}`),
    renameServer: (/** @type {string} */ sid, /** @type {string} */ label) =>
      request("PATCH", `/servers/${id(sid)}`, { body: { label } }),
    /** The server's own note (plain text, up to 2,000 characters); null clears it. */
    setServerNote: (
      /** @type {string} */ sid,
      /** @type {string | null} */ note
    ) => request("PATCH", `/servers/${id(sid)}`, { body: { note } }),
    tagServer: (
      /** @type {string} */ sid,
      /** @type {{ addTags?: string[], removeTags?: string[] }} */ body
    ) => request("PATCH", `/servers/${id(sid)}`, { body }),
    /**
     * One action for up to 100 servers (`servers.bulkActions`): `{ action, serverIds | tags, force?, dryRun?, expectCount? }`,
     * per-server `results` (and `matched` for a tag selection).
     */
    bulkServerAction: (
      /** @type {{ action: string, serverIds?: string[], tags?: string[], force?: boolean, dryRun?: boolean, expectCount?: number }} */ body
    ) => request("POST", "/servers/bulk", { body }),
    /** Bulk tag change: `{ serverIds, addTags?, removeTags? }`, per-server `results`. */
    tagServers: (
      /** @type {{ serverIds: string[], addTags?: string[], removeTags?: string[] }} */ body
    ) => request("POST", "/servers/tags", { body }),
    setServerAutoExtend: (
      /** @type {string} */ sid,
      /** @type {boolean} */ autoExtend
    ) => request("PATCH", `/servers/${id(sid)}`, { body: { autoExtend } }),
    setServerKeepOnStartError: (
      /** @type {string} */ sid,
      /** @type {boolean} */ keepOnStartError
    ) =>
      request("PATCH", `/servers/${id(sid)}`, { body: { keepOnStartError } }),
    serverLaunchFile: (/** @type {string} */ sid) =>
      request("GET", `/servers/${id(sid)}/launch-file`),
    /** Benchmarks run on the server, newest first, each figure next to our measured median of its GPU class. */
    serverBenchmarks: (/** @type {string} */ sid) =>
      request("GET", `/servers/${id(sid)}/benchmarks`),
    /** Records the JSON the benchmark script printed on the server. */
    recordServerBenchmark: (
      /** @type {string} */ sid,
      /** @type {Record<string, unknown>} */ body
    ) => request("POST", `/servers/${id(sid)}/benchmarks`, { body }),
    serverMaxPrice: (/** @type {string} */ sid) =>
      request("GET", `/servers/${id(sid)}/max-price`),
    raiseServerMaxPrice: (
      /** @type {string} */ sid,
      /** @type {string} */ maxHourlyPriceMicros
    ) =>
      request("POST", `/servers/${id(sid)}/max-price`, {
        body: { maxHourlyPriceMicros },
      }),
    serverSshKeys: (/** @type {string} */ sid) =>
      request("GET", `/servers/${id(sid)}/ssh-keys`),
    attachSshKey: (/** @type {string} */ sid, /** @type {string} */ keyId) =>
      request("POST", `/servers/${id(sid)}/ssh-keys`, { body: { keyId } }),
    detachSshKey: (/** @type {string} */ sid, /** @type {string} */ keyId) =>
      request("DELETE", `/servers/${id(sid)}/ssh-keys/${id(keyId)}`),
    gatewayView: (/** @type {string} */ sid) =>
      request("GET", `/servers/${id(sid)}/gateway`),
    gatewayExpose: (
      /** @type {string} */ sid,
      /** @type {number} */ port,
      /** @type {string} */ access
    ) =>
      request("POST", `/servers/${id(sid)}/gateway`, {
        body: { port, access },
      }),
    /** `allowedIps`: CIDR blocks or addresses; null clears the inbound IP allowlist. */
    gatewayAllowIps: (
      /** @type {string} */ sid,
      /** @type {number} */ port,
      /** @type {string[] | null} */ allowedIps
    ) =>
      request("PATCH", `/servers/${id(sid)}/gateway/${port}`, {
        body: { allowedIps },
      }),
    gatewayAccess: (
      /** @type {string} */ sid,
      /** @type {number} */ port,
      /** @type {string} */ access
    ) =>
      request("PATCH", `/servers/${id(sid)}/gateway/${port}`, {
        body: { access },
      }),
    gatewayRemove: (/** @type {string} */ sid, /** @type {number} */ port) =>
      request("DELETE", `/servers/${id(sid)}/gateway/${port}`),
    gatewayLink: (/** @type {string} */ sid, /** @type {number} */ port) =>
      request("POST", `/servers/${id(sid)}/gateway/${port}/link`, {
        body: {},
      }),
    gatewayDomainAdd: (
      /** @type {string} */ sid,
      /** @type {number} */ port,
      /** @type {string} */ domain
    ) =>
      request("POST", `/servers/${id(sid)}/gateway/${port}/domains`, {
        body: { domain },
      }),
    gatewayDomainCheck: (
      /** @type {string} */ sid,
      /** @type {number} */ port,
      /** @type {string} */ did
    ) =>
      request("POST", `/servers/${id(sid)}/gateway/${port}/domains/${id(did)}`),
    gatewayDomainRemove: (
      /** @type {string} */ sid,
      /** @type {number} */ port,
      /** @type {string} */ did
    ) =>
      request(
        "DELETE",
        `/servers/${id(sid)}/gateway/${port}/domains/${id(did)}`
      ),
    serverMetrics: (/** @type {string} */ sid, /** @type {string} */ range) =>
      request("GET", `/servers/${id(sid)}/metrics`, { query: { range } }),
    serverEvents: (/** @type {string} */ sid, /** @type {any} */ o) =>
      list(`/servers/${id(sid)}/events`, "events", {}, o),
    exec: (/** @type {string} */ sid, /** @type {string} */ command) =>
      request("POST", `/servers/${id(sid)}/exec`, { body: { command } }),
    terminal: (/** @type {string} */ sid) =>
      request("POST", `/servers/${id(sid)}/terminal`, { body: {} }),
    saveImage: (
      /** @type {string} */ sid,
      /** @type {{ registryId: string, repository: string, tag?: string, includeWorkspace?: boolean }} */ body
    ) => request("POST", `/servers/${id(sid)}/image-save`, { body }),
    secrets: () => request("GET", "/secrets"),
    setSecret: (/** @type {string} */ name, /** @type {string} */ value) =>
      request("PUT", "/secrets", { body: { name, value } }),
    deleteSecret: (/** @type {string} */ name) =>
      request("DELETE", "/secrets", { query: { name } }),
    /** Secrets limited to one template or endpoint (`secrets.scoped`). */
    scopedSecrets: (
      /** @type {{ templateId?: string, endpointId?: string }} */ query = {}
    ) => request("GET", "/secrets/scoped", { query }),
    setScopedSecret: (
      /** @type {{ name: string, value: string, templateId?: string, endpointId?: string }} */ body
    ) => request("PUT", "/secrets/scoped", { body }),
    deleteScopedSecret: (/** @type {string} */ sid) =>
      request("DELETE", `/secrets/scoped/${id(sid)}`),
    /** One-off scheduled actions (`schedules.oneOff`). */
    scheduledActions: (
      /** @type {{ status?: string, serverId?: string }} */ query = {}
    ) => request("GET", "/scheduled-actions", { query }),
    scheduleAction: (
      /** @type {{ action: string, serverId?: string, deploymentId?: string, label?: string, runAt: string, timeZone?: string, shownHourlyMicros?: string }} */ body,
      /** @type {string} */ key
    ) => request("POST", "/scheduled-actions", { body, idempotencyKey: key }),
    cancelScheduledAction: (/** @type {string} */ aid) =>
      request("POST", `/scheduled-actions/${id(aid)}/cancel`),
    /** Returns `{ status, data }` because 202 (awaiting approval) differs from 201. */
    deploy: (/** @type {unknown} */ body, /** @type {string} */ key) =>
      requestFull("POST", "/servers", { body, idempotencyKey: key }),
    /** `POST /servers?dryRun=1`: every check and the price, nothing created. */
    estimateServer: (/** @type {unknown} */ body) =>
      request("POST", "/servers", { body, query: { dryRun: "1" } }),
    serverAction: (/** @type {string} */ sid, /** @type {string} */ action) =>
      request("POST", `/servers/${id(sid)}/${action}`),
    destroy: (
      /** @type {string} */ sid,
      /** @type {{ force?: boolean }} */ opts = {}
    ) =>
      request("DELETE", `/servers/${id(sid)}`, {
        query: opts.force ? { force: "true" } : undefined,
      }),
    /** `q` is a line count (older callers) or `{ tail, since, until, after }`. */
    logs: (
      /** @type {string} */ sid,
      /** @type {number | { tail?: number, since?: string, until?: string, after?: string }} */ q
    ) =>
      request("GET", `/servers/${id(sid)}/logs`, {
        query: typeof q === "number" ? { tail: q } : q,
      }),
    deployments: (
      /** @type {{ status?: string }} */ q = {},
      /** @type {any} */ o = {}
    ) => list("/deployments", "deployments", q, o),
    deployment: (/** @type {string} */ did) =>
      request("GET", `/deployments/${id(did)}`),
    cancelDeployment: (/** @type {string} */ did) =>
      request("POST", `/deployments/${id(did)}/cancel`),
    /** A new request with the settings of request `did`. */
    launchAgain: (
      /** @type {string} */ did,
      /** @type {{ label?: string, secretEnv?: Record<string, string> } & import("./price-guard.js").ShownPrice} */ body,
      /** @type {string | undefined} */ idem
    ) =>
      request("POST", `/deployments/${id(did)}/launch-again`, {
        body,
        ...(idem ? { idempotencyKey: idem } : {}),
      }),
    /** A new server with the launch settings and tags of server `sid`. */
    cloneServer: (
      /** @type {string} */ sid,
      /** @type {{ label?: string, secretEnv?: Record<string, string> } & import("./price-guard.js").ShownPrice} */ body,
      /** @type {string | undefined} */ idem
    ) =>
      request("POST", `/servers/${id(sid)}/clone`, {
        body,
        ...(idem ? { idempotencyKey: idem } : {}),
      }),
    balance: () => request("GET", "/balance"),
    ledger: (
      /** @type {{ type?: string, from?: string, to?: string, serverId?: string }} */ q = {},
      /** @type {any} */ o = {}
    ) => list("/ledger", "entries", q, o),
    invoices: (
      /** @type {any} */ o,
      /** @type {{ kind?: string, from?: string, to?: string }} */ q = {}
    ) => list("/invoices", "invoices", q, o),
    usage: (
      /** @type {{ from?: string, to?: string, groupBy?: string, serverId?: string }} */ q = {},
      /** @type {any} */ o = {}
    ) => list("/usage", "rows", q, o),
    topup: (/** @type {number} */ amountCents, /** @type {string} */ key) =>
      request("POST", "/topups", {
        body: { amountCents, acceptTerms: true },
        idempotencyKey: key,
      }),
    webhooks: () => request("GET", "/webhooks"),
    createWebhook: (/** @type {unknown} */ body, key = randomUUID()) =>
      request("POST", "/webhooks", { body, idempotencyKey: key }),
    updateWebhook: (/** @type {string} */ wid, /** @type {unknown} */ body) =>
      request("PATCH", `/webhooks/${id(wid)}`, { body }),
    rotateWebhookSecret: (/** @type {string} */ wid) =>
      request("POST", `/webhooks/${id(wid)}/rotate-secret`),
    testWebhook: (/** @type {string} */ wid) =>
      request("POST", `/webhooks/${id(wid)}/test`),
    redeliverWebhook: (/** @type {string} */ did) =>
      request("POST", `/webhooks/deliveries/${id(did)}/redeliver`),
    deleteWebhook: (/** @type {string} */ wid) =>
      request("DELETE", `/webhooks/${id(wid)}`),
    webhookDeliveries: (
      /** @type {string} */ wid,
      /** @type {number} */ limit
    ) =>
      request("GET", `/webhooks/${id(wid)}/deliveries`, { query: { limit } }),
    groups: (/** @type {any} */ o) => list("/groups", "groups", {}, o),
    group: (/** @type {string} */ gid) => request("GET", `/groups/${id(gid)}`),
    createGroup: (/** @type {unknown} */ body) =>
      request("POST", "/groups", { body }),
    updateGroup: (/** @type {string} */ gid, /** @type {unknown} */ body) =>
      request("PATCH", `/groups/${id(gid)}`, { body }),
    deleteGroup: (/** @type {string} */ gid) =>
      request("DELETE", `/groups/${id(gid)}`),
    groupAction: (
      /** @type {string} */ gid,
      /** @type {"pause"|"resume"} */ action
    ) => request("POST", `/groups/${id(gid)}/${action}`),
  };
}
