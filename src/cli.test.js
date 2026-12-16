import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { newLogLines, parseEnvPairs } from "./commands.js";
import { loadConfig, normalizeApiUrl } from "./config.js";
import {
  ApiError,
  describeError,
  isLimitError,
  LIMIT_DOCS_URL,
} from "./errors.js";
import { money, renderTable } from "./format.js";

/** @param {Record<string, { status?: number, body?: unknown, headers?: Record<string,string> }>} routes */
function stubFetch(routes) {
  const calls = /** @type {{ method: string, url: URL, body: any }[]} */ ([]);
  const fn = vi.fn(async (url, init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url: u,
      body: init?.body ? JSON.parse(init.body) : undefined,
    });
    const r = routes[`${method} ${u.pathname.replace("/api/v1", "")}`];
    if (!r) {
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: "no route" } }),
        { status: 404 }
      );
    }
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status ?? 200,
      headers: r.headers,
    });
  });
  return {
    fn: /** @type {typeof fetch} */ (/** @type {unknown} */ (fn)),
    calls,
  };
}

/** @type {string} */
let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-"));
});

/** @param {string[]} argv @param {any} [deps] */
async function run(argv, deps = {}) {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    ...deps,
    env: {
      APIDLY_CONFIG_DIR: dir,
      APIDLY_API_KEY: "apc_live_test",
      ...(deps.env ?? {}),
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const plan = (/** @type {any} */ o) => ({
  id: "pln_1",
  slug: "rtx-4090-1x",
  name: "RTX 4090",
  gpuModel: "RTX 4090",
  gpuCount: 1,
  vramGb: 24,
  vcpus: 16,
  ramGb: 64,
  diskGb: 50,
  hourlyPriceUsd: "0.940000",
  storageHourlyUsdPerGb: "0.000400",
  availability: "available",
  ...o,
});
const tpl = {
  id: "tpl_1",
  slug: "pytorch",
  name: "PyTorch",
  category: "base",
  launchMode: "jupyter",
  defaultDiskGb: 80,
  minVramGb: 0,
  custom: false,
};

describe("arg parsing", () => {
  it("prints help and exits 0 for --help, 2 for no command", async () => {
    expect((await run(["--help"])).out).toContain("Commands:");
    expect((await run([])).code).toBe(2);
    expect((await run(["deploy", "--help"])).out).toContain("--plan");
  });
  it("rejects unknown commands and flags with exit 2", async () => {
    const a = await run(["nope"]);
    expect(a.code).toBe(2);
    expect(a.err).toContain("Unknown command");
    const b = await run(["plans", "--bogus"]);
    expect(b.code).toBe(2);
  });
  it("collects repeated --env and validates names", () => {
    expect(parseEnvPairs(["A=1", "B=x=y"])).toEqual({ A: "1", B: "x=y" });
    expect(() => parseEnvPairs(["1bad=x"])).toThrow();
  });
  it("normalises api urls", () => {
    expect(normalizeApiUrl("https://x.test/api/v1/")).toBe("https://x.test");
  });
  it("requires a key for authenticated commands", async () => {
    const r = await run(["whoami"], { env: { APIDLY_API_KEY: "" } });
    expect(r.code).toBe(1);
    expect(r.err).toContain("apidly login");
  });
});

describe("tables and money", () => {
  it("aligns columns and fills blanks", () => {
    const t = renderTable(
      ["A", "BB"],
      [
        ["xxx", null],
        ["y", "z"],
      ]
    );
    expect(t.split("\n")).toEqual(["A    BB", "---  --", "xxx  -", "y    z"]);
  });
  it("formats dollars", () => {
    expect(money("0.940000")).toBe("$0.94");
    expect(money("0.000400")).toBe("$0.0004");
    expect(money("100.000000")).toBe("$100.00");
  });
  it("lists plans filtered", async () => {
    const { fn, calls } = stubFetch({
      "GET /plans": {
        body: {
          plans: [
            plan({}),
            plan({
              slug: "h100",
              gpuModel: "H100",
              vramGb: 80,
              hourlyPriceUsd: "2.5",
              availability: "unavailable",
            }),
          ],
        },
      },
    });
    const all = await run(["plans"], { fetch: fn });
    expect(all.out).toContain("rtx-4090-1x");
    expect(all.out).toContain("h100");
    // GPU, VRAM, RAM, CPU and price filters run on the server: the CLI sends them, the stub does not filter.
    await run(
      ["plans", "--min-vram", "48", "--gpu", "h1", "--max-price", "3"],
      {
        fetch: fn,
      }
    );
    const q = calls.at(-1)?.url.searchParams;
    expect(q?.get("minVramGb")).toBe("48");
    expect(q?.get("gpu")).toBe("h1");
    expect(q?.get("maxPriceUsd")).toBe("3");
    // "can be requested now" still runs here.
    const av = await run(["plans", "--available"], { fetch: fn });
    expect(av.out).not.toContain("h100");
    expect(av.out).toContain("rtx-4090-1x");
  });
});

describe("config file", () => {
  it("login validates the key and stores it with mode 600", async () => {
    const { fn } = stubFetch({
      "GET /me": { body: { org: { name: "Acme", slug: "acme" } } },
    });
    const r = await run(
      ["login", "--key", "apc_live_abc", "--api-url", "https://x.test/"],
      { fetch: fn, env: { APIDLY_API_KEY: "" } }
    );
    expect(r.code).toBe(0);
    const file = join(dir, "config.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      apiKey: "apc_live_abc",
      apiUrl: "https://x.test",
    });
    const out = await run(["logout"]);
    expect(out.code).toBe(0);
    expect(await loadConfig({ APIDLY_CONFIG_DIR: dir })).toEqual({});
  });
  it("login says when the saved key has no spending limit, and links the limits page", async () => {
    const { fn } = stubFetch({
      "GET /me": {
        body: {
          org: { name: "Acme", slug: "acme" },
          key: { prefix: "apc_live_abc", monthlyLimitMicros: null },
        },
      },
    });
    const r = await run(
      ["login", "--key", "apc_live_abc", "--api-url", "https://x.test/"],
      { fetch: fn, env: { APIDLY_API_KEY: "" } }
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain("This key has no monthly spending limit.");
    expect(r.out).toContain("https://x.test/console/api-keys");
    expect(r.out).toContain("https://apidly.com/docs/spending-limits");
  });
  it("login stays quiet about limits when the key has one or the API does not report it", async () => {
    for (const key of [
      { prefix: "apc_live_abc", monthlyLimitMicros: "50000000" },
      { prefix: "apc_live_abc" },
      { kind: "server", prefix: "apc_srv_abc", monthlyLimitMicros: null },
    ]) {
      const { fn } = stubFetch({
        "GET /me": { body: { org: { name: "Acme", slug: "acme" }, key } },
      });
      const r = await run(["login", "--key", "apc_live_abc"], {
        fetch: fn,
        env: { APIDLY_API_KEY: "" },
      });
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("spending limit");
    }
  });
  it("does not save a rejected key", async () => {
    const { fn } = stubFetch({
      "GET /me": {
        status: 401,
        body: { error: { code: "unauthenticated", message: "x" } },
      },
    });
    const r = await run(["login", "--key", "bad"], {
      fetch: fn,
      env: { APIDLY_API_KEY: "" },
    });
    expect(r.code).toBe(4);
    expect(await loadConfig({ APIDLY_CONFIG_DIR: dir })).toEqual({});
  });
});

describe("error mapping", () => {
  const e = (/** @type {number} */ status, code = "x", extra = {}) =>
    new ApiError({ status, code, message: "msg", ...extra });
  it("maps statuses", () => {
    expect(describeError(e(401))).toContain("apidly login");
    expect(
      describeError(e(402), { billingUrl: "https://x/console/billing" })
    ).toContain("https://x/console/billing");
    expect(describeError(e(429, "rate_limited", { retryAfter: 12 }))).toContain(
      "12 seconds"
    );
    expect(describeError(e(409, "plan_unavailable"))).toContain(
      "plan_unavailable"
    );
  });
  it("names the next step for the reserved-term errors", () => {
    for (const [code, re] of /** @type {[string, RegExp][]} */ ([
      ["quote_changed", /apidly quote ID/],
      ["extension_too_long", /shorter/],
      ["extension_failed", /apidly extend/],
      ["reservation_failed", /apidly reserve/],
      ["not_reserved", /apidly reserve ID/],
    ])) {
      expect(describeError(e(409, code)), code).toMatch(re);
    }
  });
  it("explains owner_debt_elsewhere without sending the user to top up this organization", () => {
    const text = describeError(e(402, "owner_debt_elsewhere"), {
      billingUrl: "https://x/console/billing",
    });
    expect(text).toContain("(owner_debt_elsewhere)");
    expect(text).toContain("another organization");
    expect(text).not.toContain("Not enough balance");
    expect(text).not.toContain("apidly topup");
  });
  it("tells a 503 no_capacity to retry or pick another plan, not that the service broke", () => {
    const text = describeError(e(503, "no_capacity"));
    expect(text).toContain("(no_capacity)");
    expect(text).toContain("apidly up GOAL");
    expect(text).not.toContain("The service had a problem");
  });
  it("names volumes under key_limit_reached", () => {
    expect(describeError(e(403, "key_limit_reached"))).toContain("volumes");
  });
  it.each([
    ["key_limit_reached", "key", /monthly spending limit is used up/],
    ["member_limit_reached", "member", /team member/],
    ["budget_reached", "budget", /monthly budget is used up/],
    ["hard_limit_reached", "spending", /spending limit you set/],
    ["child_limit_reached", "child", /sub-account/],
  ])(
    "%s says which limit, that it is set outside the agent, and links the docs",
    (code, kind, which) => {
      const err = e(403, code);
      expect(err.isLimit).toBe(true);
      expect(err.limitKind).toBe(kind);
      expect(isLimitError(err)).toBe(true);
      const text = describeError(err);
      expect(text).toMatch(which);
      expect(text).toContain("set outside the agent and the key");
      expect(text).toContain("Do not retry");
      expect(text).toContain(`${LIMIT_DOCS_URL}`);
      expect(text).toContain(
        "/docs/agent-errors-and-retries#stop-and-ask-a-person"
      );
      expect(text).toContain("Next:");
    }
  );
  it("sends interactive_sign_in_required to the console, not to a wider key", () => {
    const err = e(403, "interactive_sign_in_required");
    expect(err.isLimit).toBe(false);
    const text = describeError(err);
    expect(text).toContain("(interactive_sign_in_required)");
    expect(text).toContain("console while signed in");
  });
  it("does not treat other errors as limits", () => {
    expect(e(403, "forbidden").isLimit).toBe(false);
    expect(e(403, "forbidden").limitKind).toBeNull();
    expect(isLimitError(new Error("x"))).toBe(false);
  });
  it("reads the deprecated contract_expired code as rental_ended", () => {
    const old = e(409, "contract_expired");
    expect(old.code).toBe("rental_ended");
    const text = describeError(old);
    expect(text).toContain("(rental_ended)");
    expect(text).not.toContain("contract_expired");
    expect(text).toContain("apidly up GOAL");
  });
  it("prints the API sentence, the invalid fields and no doubled full stop", () => {
    expect(
      describeError(
        new ApiError({
          status: 401,
          code: "unauthenticated",
          message: "This API key has expired.",
        })
      )
    ).toBe(
      "This API key has expired. (unauthenticated) Run `apidly init` (or `apidly login`), or set APIDLY_API_KEY."
    );
    expect(
      describeError(
        new ApiError({
          status: 402,
          code: "insufficient_balance",
          message: "Your balance is $2.80.",
        })
      )
    ).toBe(
      "Not enough balance. Your balance is $2.80. Or from here: `apidly topup 20 --accept-terms`."
    );
    expect(
      describeError(
        new ApiError({
          status: 404,
          code: "feature_unavailable",
          message: "This feature is not enabled for your account.",
        })
      )
    ).toContain("not enabled for your account. (feature_unavailable)");
    expect(
      describeError(
        new ApiError({
          status: 400,
          code: "invalid_body",
          message: "name must not be empty. (and 1 more problem: see fields.)",
          fields: [
            { path: "name", message: "name must not be empty." },
            { path: "publicKey", message: "publicKey must not be empty." },
          ],
          requestId: "req_1",
        })
      )
    ).toBe(
      "name must not be empty. (and 1 more problem: see fields.) (invalid_body)\n  - name: name must not be empty.\n  - publicKey: publicKey must not be empty.\nNext: Run the command with --help to see the accepted values.\n(request id req_1)"
    );
  });
  it("does not blame server deletion for every 403 forbidden", () => {
    const text = describeError(e(403, "forbidden"));
    expect(text).toContain("fewer permissions");
    expect(text).not.toContain("deleting servers");
  });
  it("end to end: 402 and 429 through main", async () => {
    const { fn, calls } = stubFetch({
      "GET /me": {
        status: 429,
        body: { error: { code: "rate_limited", message: "slow" } },
        headers: { "retry-after": "7" },
      },
      "GET /balance": {
        status: 429,
        body: { error: { code: "rate_limited", message: "slow" } },
        headers: { "retry-after": "90" },
      },
      "GET /usage": {
        status: 402,
        body: {
          error: { code: "insufficient_balance", message: "Add credit" },
        },
      },
    });
    const sleeps = /** @type {number[]} */ ([]);
    const sleep = async (/** @type {number} */ ms) => {
      sleeps.push(ms);
    };
    expect((await run(["whoami"], { fetch: fn, sleep })).err).toContain(
      "Retry in 7 seconds"
    );
    // A read is retried twice, waiting the Retry-After each time.
    expect(calls.filter((c) => c.url.pathname.endsWith("/me"))).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
    // Retry-After is the floor; jitter only adds up to 250 ms per attempt.
    expect(sleeps.every((ms) => ms >= 7000 && ms <= 7500)).toBe(true);
    // A Retry-After over 10 seconds is the caller's to honour: no wait, no retry.
    const before = sleeps.length;
    const long = await run(["balance"], { fetch: fn, sleep });
    expect(long.err).toContain("Retry in 90 seconds");
    expect(sleeps).toHaveLength(before);
    expect(
      calls.filter((c) => c.url.pathname.endsWith("/balance"))
    ).toHaveLength(1);
    const r = await run(["usage"], {
      fetch: fn,
      env: { APIDLY_API_URL: "https://x.test" },
    });
    expect(r.err).toContain("https://x.test/console/billing");
    const j = await run(["usage", "--json"], { fetch: fn });
    expect(JSON.parse(j.err).error.code).toBe("insufficient_balance");
  });

  it.each([
    "key_limit_reached",
    "member_limit_reached",
    "budget_reached",
    "hard_limit_reached",
    "child_limit_reached",
  ])(
    "a GET refused with %s is sent once, and --json carries limit and docsUrl",
    async (code) => {
      const { fn, calls } = stubFetch({
        "GET /usage": {
          status: 403,
          body: { error: { code, message: "Refused." } },
        },
      });
      const sleeps = /** @type {number[]} */ ([]);
      const sleep = async (/** @type {number} */ ms) => {
        sleeps.push(ms);
      };
      const j = await run(["usage", "--json"], { fetch: fn, sleep });
      const parsed = JSON.parse(j.err).error;
      expect(parsed.code).toBe(code);
      expect(typeof parsed.limit).toBe("string");
      expect(parsed.docsUrl).toBe(LIMIT_DOCS_URL);
      expect(sleeps).toHaveLength(0);
      expect(
        calls.filter((c) => c.url.pathname.endsWith("/usage"))
      ).toHaveLength(1);
    }
  );

  it.each([
    [402, "insufficient_balance", /topup|Billing/, 5],
    [402, "owner_debt_elsewhere", /another organization/, 5],
    [503, "no_capacity", /apidly up/, 6],
    [403, "key_limit_reached", /api-keys limit/, 4],
  ])(
    "--json: %s %s names the next step, text and JSON alike",
    async (status, code, next, exit) => {
      const { fn } = stubFetch({
        "GET /usage": {
          status,
          body: { error: { code, message: "Refused." } },
        },
      });
      const sleep = async () => {};
      const j = await run(["usage", "--json"], { fetch: fn, sleep });
      const parsed = JSON.parse(j.err).error;
      expect(parsed.code).toBe(code);
      expect(parsed.status).toBe(status);
      expect(parsed.nextStep).toMatch(next);
      expect(j.code).toBe(exit);
      const t = await run(["usage"], { fetch: fn, sleep });
      expect(t.err).toMatch(next);
    }
  );
});

describe("deploy", () => {
  const routes = () => ({
    "GET /plans": { body: { plans: [plan({})] } },
    "GET /templates": { body: { templates: [tpl] } },
  });
  it("needs --yes when not interactive", async () => {
    const { fn, calls } = stubFetch(routes());
    const r = await run(
      ["deploy", "--plan", "rtx-4090-1x", "--template", "pytorch"],
      { fetch: fn }
    );
    expect(r.code).toBe(2);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });
  it("sends --fallback-plan as fallbackPlanIds and refuses an unknown or a third plan", async () => {
    const { fn, calls } = stubFetch({
      "GET /plans": {
        body: {
          plans: [
            plan({}),
            plan({ id: "pln_2", slug: "b" }),
            plan({ id: "pln_3", slug: "c" }),
            plan({ id: "pln_4", slug: "d" }),
          ],
        },
      },
      "GET /templates": { body: { templates: [tpl] } },
      "POST /servers": {
        status: 202,
        body: { deployment: { id: "dep_1", status: "pending_approval" } },
      },
    });
    const base = ["deploy", "--plan", "rtx-4090-1x", "--template", "pytorch"];
    const ok = await run(
      [...base, "--fallback-plan", "b", "--fallback-plan", "pln_3", "--yes"],
      { fetch: fn }
    );
    expect(ok.code).toBe(0);
    expect(
      calls.find((c) => c.method === "POST")?.body.fallbackPlanIds
    ).toEqual(["pln_2", "pln_3"]);
    const unknown = await run([...base, "--fallback-plan", "nope", "--yes"], {
      fetch: fn,
    });
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("--fallback-plan");
    const three = await run(
      [
        ...base,
        "--fallback-plan",
        "b",
        "--fallback-plan",
        "c",
        "--fallback-plan",
        "d",
        "--yes",
      ],
      { fetch: fn }
    );
    expect(three.code).toBe(2);
  });
  it("an out-of-stock main plan is refused by the API with the exact commands to try instead", async () => {
    const { fn, calls } = stubFetch({
      "GET /plans": {
        body: {
          plans: [
            plan({ availability: "unavailable" }),
            plan({ id: "pln_2", slug: "b", name: "RTX 4090 B" }),
          ],
        },
      },
      "GET /templates": { body: { templates: [tpl] } },
      "POST /servers": {
        status: 409,
        body: {
          error: {
            code: "plan_unavailable",
            message: "This configuration is out of stock right now.",
            requestId: "req_1",
            alternatives: [
              {
                planId: "pln_2",
                name: "RTX 4090 B",
                hourlyPriceMicros: "990000",
                withinAgreed: false,
              },
            ],
          },
        },
      },
    });
    const base = ["deploy", "--plan", "rtx-4090-1x", "--template", "pytorch"];
    const none = await run([...base, "--yes"], { fetch: fn });
    expect(none.code).toBe(6);
    expect(none.err).toContain("out of stock");
    expect(none.err).toContain("Try instead:");
    expect(none.err).toContain(
      "RTX 4090 B at $0.99/h (above the price you agreed): apidly deploy --plan b --template pytorch --disk 80"
    );
    expect(calls.some((c) => c.method === "POST")).toBe(true);
  });
  it("a request that fails at once names the alternatives and exits non-zero", async () => {
    const { fn } = stubFetch({
      "GET /plans": {
        body: { plans: [plan({}), plan({ id: "pln_2", slug: "b" })] },
      },
      "GET /templates": { body: { templates: [tpl] } },
      "POST /servers": {
        status: 201,
        body: {
          deployment: {
            id: "dep_1",
            status: "failed",
            reason: "no_capacity",
            alternatives: [
              {
                planId: "pln_2",
                name: "RTX 4090",
                hourlyPriceMicros: "940000",
                withinAgreed: true,
              },
            ],
          },
          server: null,
        },
      },
    });
    const r = await run(
      ["deploy", "--plan", "rtx-4090-1x", "--template", "pytorch", "--yes"],
      { fetch: fn }
    );
    expect(r.code).toBe(6);
    expect(r.err).toContain("dep_1 failed (no_capacity)");
    expect(r.err).toContain(
      "RTX 4090 at $0.94/h: apidly deploy --plan b --template pytorch --disk 80"
    );
  });
  it("rejects a malformed --from before calling the API", async () => {
    const { fn, calls } = stubFetch({});
    const r = await run(["usage", "--from", "2026-13-01"], { fetch: fn });
    expect(r.code).toBe(2);
    expect(r.err).toContain("--from needs a date");
    expect(calls).toHaveLength(0);
  });
  it("does not print Node's positional-argument paragraph on an unknown flag", async () => {
    const r = await run(["servers", "--bogus-flag"], {
      fetch: stubFetch({}).fn,
    });
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "Unknown option '--bogus-flag'. Run `apidly servers --help`."
    );
  });
  it("sends the request and explains approval on 202", async () => {
    const { fn, calls } = stubFetch({
      ...routes(),
      "POST /servers": {
        status: 202,
        body: {
          deployment: { id: "dep_1", status: "pending_approval" },
          server: null,
        },
      },
    });
    const r = await run(
      [
        "deploy",
        "--plan",
        "rtx-4090-1x",
        "--template",
        "pytorch",
        "--env",
        "A=1",
        "--label",
        "x",
        "--yes",
      ],
      { fetch: fn }
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain("is being reviewed before the server starts");
    expect(r.out).toContain(
      "Docs: https://apidly.com/docs/why-was-my-request-reviewed"
    );
    expect(r.out).toContain("set spending limits (`apidly limits`)");
    expect(r.out).not.toContain("owner or admin");
    const post = calls.find((c) => c.method === "POST");
    expect(post?.body).toMatchObject({
      planId: "pln_1",
      templateId: "tpl_1",
      label: "x",
      diskGb: 80,
      env: { A: "1" },
      sshKeyIds: [],
    });
  });
  it("--count N sends count, lists every server and exits 1 when some were not requested", async () => {
    const { fn, calls } = stubFetch({
      ...routes(),
      "POST /servers": {
        status: 202,
        body: {
          count: 3,
          launched: 2,
          failed: 1,
          servers: [
            {
              index: 1,
              label: "x-1",
              deployment: { id: "dep_1", status: "active" },
              server: { id: "ins_1", status: "provisioning" },
            },
            {
              index: 2,
              label: "x-2",
              deployment: { id: "dep_2", status: "pending_approval" },
              server: null,
            },
            {
              index: 3,
              label: "x-3",
              error: {
                code: "too_many_pending",
                message: "Too many requests are waiting.",
                status: 429,
              },
            },
          ],
        },
      },
    });
    const base = ["deploy", "--plan", "rtx-4090-1x", "--template", "pytorch"];
    const r = await run(
      [
        ...base,
        "--label",
        "x",
        "--count",
        "3",
        "--idempotency-key",
        "k1",
        "--yes",
      ],
      { fetch: fn }
    );
    expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({
      label: "x",
      count: 3,
    });
    expect(r.out).toContain("2 of 3 servers requested.");
    expect(r.out).toContain("x-1: server ins_1 (provisioning)");
    expect(r.out).toContain("x-3: not requested (too_many_pending");
    expect(r.code).toBe(1);
    expect(r.err).toContain("--idempotency-key k1");
    const one = await run([...base, "--yes"], { fetch: fn });
    expect(
      calls.filter((c) => c.method === "POST").at(-1)?.body.count
    ).toBeUndefined();
    expect(one.code).toBe(1);
    const bad = await run([...base, "--count", "11", "--yes"], { fetch: fn });
    expect(bad.code).toBe(2);
    // A fraction is refused, not rounded down to another number of servers.
    const posts = calls.filter((c) => c.method === "POST").length;
    const part = await run([...base, "--count", "2.5", "--yes"], { fetch: fn });
    expect(part.code).toBe(2);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(posts);
    const vol = await run(
      [...base, "--count", "2", "--volume", "vol_1", "--yes"],
      { fetch: fn }
    );
    expect(vol.code).toBe(2);
  });
  it("asks for confirmation interactively and cancels on no", async () => {
    const { fn, calls } = stubFetch(routes());
    const r = await run(
      ["deploy", "--plan", "rtx-4090-1x", "--template", "pytorch"],
      { fetch: fn, interactive: true, ask: async () => "n" }
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("$0.94");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("servers, destroy, ssh, logs", () => {
  const server = {
    id: "ins_1",
    label: "a",
    status: "running",
    gpuModel: "RTX 4090",
    gpuCount: 1,
    hourlyPriceUsd: "0.94",
    createdAt: "2026-11-20T09:00:00Z",
    connection: { ssh: { host: "h", port: 2222, user: "root" } },
  };
  it("destroy needs a typed confirm", async () => {
    const { fn, calls } = stubFetch({
      "DELETE /servers/ins_1": {
        body: { server: { ...server, status: "destroyed" } },
      },
    });
    const no = await run(["destroy", "ins_1"], {
      fetch: fn,
      interactive: true,
      ask: async () => "nope",
    });
    expect(no.code).toBe(1);
    // Only the key check (`GET /me`, here unanswered so it stays silent) ran; nothing was deleted.
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);
    const yes = await run(["destroy", "ins_1"], {
      fetch: fn,
      interactive: true,
      ask: async () => "ins_1",
    });
    expect(yes.out).toContain("destroyed");
    const flag = await run(["destroy", "ins_1", "--yes"], { fetch: fn });
    expect(flag.code).toBe(0);
  });
  it("recreate says every file is erased, needs a typed confirm or --yes, and calls POST /servers/{id}/recreate", async () => {
    const { fn, calls } = stubFetch({
      "POST /servers/ins_1/recreate": { body: { server } },
    });
    const pipe = await run(["recreate", "ins_1"], { fetch: fn });
    expect(pipe.code).toBe(2);
    expect(pipe.err).toContain("--yes");
    expect(pipe.err).toContain("Recreate erases every file");
    expect(calls).toHaveLength(0);
    /** @type {string[]} */
    const asked = [];
    await run(["servers", "recreate", "ins_1"], {
      fetch: fn,
      interactive: true,
      ask: async (/** @type {string} */ q) => {
        asked.push(q);
        return "ins_1";
      },
    });
    expect(asked[0]).toContain("Recreating ins_1");
    expect(asked[0]).not.toMatch(/recycl/i);
    expect(calls).toHaveLength(1);
    const help = await run(["--help"]);
    expect(help.out).toMatch(/^ {2}recreate /m);
    expect(help.out).not.toMatch(/^ {2}recycle /m);
    const servers = await run(["servers", "--help"]);
    expect(servers.out).toContain("apidly servers recreate");
    expect(servers.out).not.toContain("apidly servers recycle");
  });
  it("recycle (the hidden deprecated name) says every file is erased and needs a typed confirm or --yes", async () => {
    const { fn, calls } = stubFetch({
      "POST /servers/ins_1/recycle": { body: { server } },
    });
    const pipe = await run(["recycle", "ins_1"], { fetch: fn });
    expect(pipe.code).toBe(2);
    expect(pipe.err).toContain("--yes");
    expect(calls).toHaveLength(0);
    /** @type {string[]} */
    const asked = [];
    const no = await run(["recycle", "ins_1"], {
      fetch: fn,
      interactive: true,
      ask: async (/** @type {string} */ q) => {
        asked.push(q);
        return "y";
      },
    });
    expect(no.code).toBe(1);
    expect(calls).toHaveLength(0);
    expect(asked[0]).toContain("erases every file");
    expect(asked[0]).toContain("/workspace");
    expect(asked[0]).toContain("ports change");
    const yes = await run(["recycle", "ins_1"], {
      fetch: fn,
      interactive: true,
      ask: async () => "ins_1",
    });
    expect(yes.code).toBe(0);
    const flag = await run(["recycle", "ins_1", "--yes"], { fetch: fn });
    expect(flag.code).toBe(0);
    expect(calls).toHaveLength(2);
  });
  it("ssh execs ssh with host, port and user", async () => {
    const { fn } = stubFetch({ "GET /servers/ins_1": { body: { server } } });
    const runProcess = vi.fn(async () => 0);
    const r = await run(["ssh", "ins_1", "-i", "/k", "--", "ls"], {
      fetch: fn,
      runProcess,
    });
    expect(r.code).toBe(0);
    expect(runProcess).toHaveBeenCalledWith("ssh", [
      "-p",
      "2222",
      "-i",
      "/k",
      "root@h",
      "ls",
    ]);
  });
  it("ssh explains a stopped server", async () => {
    const { fn } = stubFetch({
      "GET /servers/ins_1": {
        body: { server: { ...server, status: "stopped", connection: null } },
      },
    });
    expect((await run(["ssh", "ins_1"], { fetch: fn })).err).toContain(
      "stopped"
    );
  });
  it("logs follow prints only new lines", () => {
    expect(newLogLines("a\nb\nc\n", "b\nc\nd\ne\n")).toEqual(["d", "e"]);
    expect(newLogLines("", "a\n")).toEqual(["a"]);
  });
  it("logs --tail is validated", async () => {
    expect((await run(["logs", "ins_1", "--tail", "5000"])).code).toBe(2);
  });
  it("shows whoami with runway", async () => {
    const { fn } = stubFetch({
      "GET /me": {
        body: {
          org: { name: "Acme", slug: "acme", status: "active" },
          key: { name: "k", prefix: "apc" },
          balance: {
            balanceUsd: "100.000000",
            burnPerHourUsd: "0.96",
            runwayHours: 104.1,
            monthToDateUsd: "5.2",
            state: "ok",
          },
        },
      },
    });
    const r = await run(["whoami"], { fetch: fn });
    expect(r.out).toContain("$100.00");
    expect(r.out).toContain("4.3 days");
  });
});

describe("limits", () => {
  const me = (/** @type {any} */ key, /** @type {any} */ extra = {}) => ({
    org: { name: "Acme", slug: "acme", status: "active" },
    key: { name: "agent", prefix: "apc_live", scope: "launch", ...key },
    balance: {
      balanceUsd: "100.000000",
      runwayHours: 104.1,
      state: "ok",
    },
    ...extra,
  });
  it("shows key, member, budget, balance and runway in one view", async () => {
    const { fn } = stubFetch({
      "GET /me": {
        body: me(
          { monthlyLimitMicros: "20000000", monthToDateMicros: "3000000" },
          { member: { monthlyLimitMicros: null, monthToDateMicros: "5000000" } }
        ),
      },
      "GET /budget/status": {
        body: {
          status: {
            month: "2026-12",
            level: "ok",
            hardStop: true,
            spentMicros: "40000000",
            budgetMicros: "200000000",
          },
        },
      },
    });
    const r = await run(["limits"], { fetch: fn });
    expect(r.code).toBe(0);
    expect(r.out).toContain("$20.00 a month, used $3.00, $17.00 left");
    expect(r.out).toContain("no limit set (used $5.00 this month)");
    expect(r.out).toContain("$200.00 a month, used $40.00");
    expect(r.out).toContain("$100.00");
    expect(r.out).toContain("4.3 days");
    expect(r.out).toContain(
      "Limits are checked about every minute; once a limit is reached, new launches are refused."
    );
    expect(r.out).not.toMatch(/unlimited/i);
  });
  it("says not visible to this key, never unlimited, when the API does not report a part", async () => {
    const { fn } = stubFetch({
      "GET /me": { body: me({}) },
      "GET /budget/status": {
        status: 403,
        body: { error: { code: "forbidden", message: "no" } },
      },
    });
    const r = await run(["limits"], { fetch: fn });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Key limit:      not visible to this key");
    expect(r.out).toContain("Member limit:   not visible to this key");
    expect(r.out).toContain("Monthly budget: not visible to this key");
    expect(r.out).not.toMatch(/unlimited/i);
  });
  it("--json carries known:false with the reason, and the same fields", async () => {
    const { fn } = stubFetch({
      "GET /me": {
        body: me({ monthlyLimitMicros: null, monthToDateMicros: "0" }),
      },
      "GET /budget/status": {
        body: {
          status: { month: "2026-12", spentMicros: "0", budgetMicros: null },
        },
      },
    });
    const r = await run(["limits", "--json"], { fetch: fn });
    const j = JSON.parse(r.out);
    expect(j.key.scope).toBe("launch");
    expect(j.key.monthlyLimit).toMatchObject({ known: true, limitUsd: null });
    expect(j.member.monthlyLimit).toEqual({
      known: false,
      reason: "not visible to this key",
    });
    expect(j.organization.monthlyBudget.limitUsd).toBeNull();
    expect(j.organization.balanceUsd).toBe("100.000000");
  });
  it("says a per-server token has no spending limit", async () => {
    const { fn } = stubFetch({
      "GET /me": { body: { key: { kind: "server", prefix: "srv" } } },
    });
    const r = await run(["limits"], { fetch: fn });
    expect(r.out).toContain("per-server token");
  });
  it("takes no arguments", async () => {
    expect((await run(["limits", "extra"])).code).toBe(2);
  });
});

describe("live-API findings", () => {
  it("--json errors carry the API's own message, the request id and retryAfter", async () => {
    const { fn } = stubFetch({
      "GET /me": {
        status: 429,
        body: { error: { code: "rate_limited", message: "Too many requests" } },
        headers: { "retry-after": "12", "x-request-id": "req_abc" },
      },
    });
    const r = await run(["whoami", "--json"], { fetch: fn });
    expect(r.code).toBe(7);
    const e = JSON.parse(r.err).error;
    expect(e).toMatchObject({
      code: "rate_limited",
      message: "Too many requests",
      status: 429,
      requestId: "req_abc",
      retryAfter: 12,
    });
  });

  it("plans history skips days without a snapshot", async () => {
    const { fn } = stubFetch({
      "GET /plans": { body: { plans: [plan({})], nextCursor: null } },
      "GET /plans/pln_1/history": {
        body: {
          planId: "pln_1",
          days: [
            null,
            {
              day: "2026-11-21",
              priceMicros: "940000",
              priceUsd: "0.940000",
              availability: "available",
            },
          ],
          minMicros: "940000",
          minUsd: "0.940000",
          maxMicros: "940000",
          maxUsd: "0.940000",
          observedDays: 1,
        },
      },
    });
    const r = await run(["plans", "history", "rtx-4090-1x"], { fetch: fn });
    expect(r.code).toBe(0);
    expect(r.out).toContain("2026-11-21");
  });

  it("plans history shows the interruptible column under our own name", async () => {
    for (const names of [
      ["interruptibleUsd", "interruptibleMinUsd", "interruptibleMaxUsd"],
    ]) {
      const [day, min, max] = names;
      const { fn } = stubFetch({
        "GET /plans": { body: { plans: [plan({})], nextCursor: null } },
        "GET /plans/pln_1/history": {
          body: {
            planId: "pln_1",
            days: [
              {
                day: "2026-11-21",
                priceMicros: "940000",
                priceUsd: "0.940000",
                [day]: "0.700000",
                availability: "available",
              },
            ],
            minMicros: "940000",
            minUsd: "0.940000",
            maxMicros: "940000",
            maxUsd: "0.940000",
            [min]: "0.700000",
            [max]: "0.700000",
            observedDays: 1,
          },
        },
      });
      const r = await run(["plans", "history", "rtx-4090-1x"], { fetch: fn });
      expect(r.code).toBe(0);
      expect(r.out).toContain("INTERRUPTIBLE/H");
      expect(r.out).toContain("interruptible $0.70");
      expect(r.out).not.toMatch(/\bbid/i);
    }
  });

  it("plans history with no snapshots says so instead of crashing", async () => {
    const { fn } = stubFetch({
      "GET /plans": { body: { plans: [plan({})], nextCursor: null } },
      "GET /plans/pln_1/history": {
        body: {
          planId: "pln_1",
          days: [null, null],
          minMicros: null,
          maxMicros: null,
          observedDays: 0,
        },
      },
    });
    const r = await run(["plans", "history", "rtx-4090-1x"], { fetch: fn });
    expect(r.code).toBe(0);
    expect(r.out).toContain("no price history");
  });

  it("the zsh completion script loads itself without a prior compinit", async () => {
    const r = await run(["completion", "zsh"]);
    expect(r.out).toContain("compinit");
  });
});

describe("switched-off features", () => {
  it("prints the API's sentence naming the feature and exits 1", async () => {
    const { fn } = stubFetch({
      "GET /reservations": {
        status: 404,
        body: {
          error: {
            code: "feature_unavailable",
            message:
              "Reserved pricing is not available on your account yet. Contact support if you need it.",
            requestId: "req_f",
          },
        },
      },
    });
    const r = await run(["reservations"], { fetch: fn });
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      "Reserved pricing is not available on your account yet."
    );
    expect(r.err).toContain("(feature_unavailable)");
  });
  it("lists terms already held with a hint while reserving is off", async () => {
    const { fn } = stubFetch({
      "GET /reservations": {
        body: { reservations: [], nextCursor: null, enabled: false },
      },
    });
    const r = await run(["reservations"], { fetch: fn });
    expect(r.code).toBe(0);
    expect(r.err).toContain("Reserving new terms is not available");
  });
  it.each([
    [{ enabled: false, code: "ABC", signups: 0, qualified: 0 }],
    [{ enabled: false, code: null, rules: null, signups: 0, qualified: 0 }],
  ])("shows no code while the referral programme is off (%j)", async (body) => {
    const { fn } = stubFetch({
      "GET /referrals": { body: { referrals: body } },
    });
    const r = await run(["referrals"], { fetch: fn });
    expect(r.code).toBe(0);
    expect(r.out).toBe("The referral programme is not open yet.");
    expect(r.out).not.toContain("ABC");
  });
  it("says HTTPS addresses are off and exits 1 when the gateway is switched off", async () => {
    const { fn } = stubFetch({
      "GET /servers/ins_1/gateway": {
        body: {
          enabled: false,
          baseDomain: null,
          customDomains: false,
          routes: [],
          available: [],
        },
      },
    });
    const r = await run(["gateway", "ins_1"], { fetch: fn });
    expect(r.code).toBe(1);
    expect(r.err).toContain("HTTPS addresses are not available");
    expect(r.err).toContain("(feature_unavailable)");
    const j = await run(["gateway", "ins_1", "--json"], { fetch: fn });
    expect(j.code).toBe(1);
    const e = JSON.parse(j.err).error;
    expect(e.code).toBe("feature_unavailable");
    expect(e.message).toBe(
      "HTTPS addresses are not available on your account yet. Contact support if you need them."
    );
  });
});

describe("money and time formats", () => {
  it("rounds amounts to cents, keeps sub-cent amounts, cuts balances down, and prices hours like the console", async () => {
    const { balanceMoney, localTime, rate } = await import("./format.js");
    expect(money("0.334720")).toBe("$0.33");
    expect(money("0.001658")).toBe("$0.0017");
    expect(balanceMoney("2.971494")).toBe("$2.97");
    expect(balanceMoney("0.996000")).toBe("$0.99");
    expect(balanceMoney("0.004000")).toBe("$0.004");
    expect(rate("0.167360")).toBe("$0.1674");
    expect(rate("1.234500")).toBe("$1.2345");
    expect(rate("0.200000")).toBe("$0.20");
    expect(rate("0.055400")).toBe("$0.0554");
    expect(rate("0.001200")).toBe("$0.0012");
    // Rounded up, never below what is charged: $0.13612 per hour reads "$0.1362".
    expect(rate("0.136120")).toBe("$0.1362");
    expect(rate("0.150150")).toBe("$0.1502");
    expect(localTime("2026-11-22T20:14:05Z", "UTC")).toBe(
      "2026-11-22 20:14 (UTC)"
    );
    expect(localTime("2026-11-22T20:14:05Z", "Asia/Kolkata")).toBe(
      "2026-11-23 01:44 (UTC+05:30)"
    );
  });
});

describe("list as a subcommand name, and ~ in file arguments", () => {
  it("accepts `list` / `ls` where the bare command is the listing", async () => {
    const { fn, calls } = stubFetch({
      "GET /servers": { body: { servers: [], nextCursor: null } },
      "GET /templates": { body: { templates: [tpl], nextCursor: null } },
    });
    const a = await run(["servers", "list"], { fetch: fn });
    expect(a.code).toBe(0);
    expect(a.out).toContain("No servers yet");
    const b = await run(["templates", "ls", "--json"], { fetch: fn });
    expect(b.code).toBe(0);
    expect(JSON.parse(b.out).templates).toHaveLength(1);
    expect(calls.map((c) => c.url.pathname)).toEqual([
      "/api/v1/servers",
      "/api/v1/templates",
    ]);
    const c = await run(["servers", "bogus"], { fetch: fn });
    expect(c.code).toBe(2);
    expect(c.err).toContain('Unknown servers command "bogus"');
  });

  it("expands a leading ~/ in `ssh-keys add` even when no shell did", async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(dir, ".ssh"));
    await writeFile(
      join(dir, ".ssh", "id_ed25519.pub"),
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample me@laptop\n"
    );
    const { fn, calls } = stubFetch({
      "POST /ssh-keys": {
        status: 201,
        body: {
          key: { id: "ssh_1", name: "me@laptop", fingerprint: "SHA256:x" },
        },
      },
    });
    const r = await run(["ssh-keys", "add", "~/.ssh/id_ed25519.pub"], {
      fetch: fn,
      env: { HOME: dir },
    });
    expect(r.code).toBe(0);
    expect(calls[0]?.body?.publicKey).toMatch(/^ssh-ed25519 /);
  });
});

describe("ssh-keys show", () => {
  it("reads one key by id and prints it; an unknown id fails", async () => {
    const key = {
      id: "ssh_1",
      name: "laptop",
      fingerprint: "SHA256:abc",
      publicKey: "ssh-ed25519 AAAA me@laptop",
      createdAt: "2026-11-01T10:00:00.000Z",
    };
    const { fn, calls } = stubFetch({
      "GET /ssh-keys/ssh_1": { body: { key } },
    });
    const r = await run(["ssh-keys", "show", "ssh_1"], { fetch: fn });
    expect(r.code).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "GET /api/v1/ssh-keys/ssh_1",
    ]);
    expect(r.out).toContain("laptop (ssh_1)");
    expect(r.out).toContain("SHA256:abc");
    expect(r.out).toContain("2026-11-01");
    const j = await run(["ssh-keys", "show", "ssh_1", "--json"], { fetch: fn });
    expect(JSON.parse(j.out)).toEqual({ key });
    const missing = await run(["ssh-keys", "show", "ssh_2"], { fetch: fn });
    expect(missing.code).not.toBe(0);
    const bare = await run(["ssh-keys", "show"], { fetch: fn });
    expect(bare.code).not.toBe(0);
  });
});

describe("small truths of the exit code and the empty lists", () => {
  it("logout with nothing saved says so and exits 0; with a saved key it removes it", async () => {
    const none = await run(["logout"], { env: { APIDLY_API_KEY: "" } });
    expect(none.code).toBe(0);
    expect(none.out).toContain("Nobody was signed in");
    expect(none.out).not.toContain("Signed out");
    const s = stubFetch({
      "GET /me": { body: { org: { id: "o", name: "N", slug: "n" } } },
    });
    const login = await run(["login", "--key", `apc_live_${"a".repeat(42)}`], {
      fetch: s.fn,
      env: { APIDLY_API_KEY: "" },
    });
    expect(login.code).toBe(0);
    const out = await run(["logout"], { env: { APIDLY_API_KEY: "" } });
    expect(out.out).toContain("Signed out. The saved key was removed.");
    const again = await run(["logout"], { env: { APIDLY_API_KEY: "" } });
    expect(again.out).toContain("Nobody was signed in");
  });

  it("webhooks test exits 1 when the delivery failed and 0 when it succeeded", async () => {
    const failed = await run(["webhooks", "test", "whk_1"], {
      fetch: stubFetch({
        "POST /webhooks/whk_1/test": {
          body: {
            delivery: { id: "whd_1", status: "failed", responseCode: 405 },
          },
        },
      }).fn,
    });
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("whd_1: failed (HTTP 405)");
    const ok = await run(["webhooks", "test", "whk_1"], {
      fetch: stubFetch({
        "POST /webhooks/whk_1/test": {
          body: {
            delivery: { id: "whd_2", status: "success", responseCode: 200 },
          },
        },
      }).fn,
    });
    expect(ok.code).toBe(0);
  });

  it("templates --own prints a line instead of a bare header when there are none", async () => {
    const f = stubFetch({
      "GET /templates": { body: { templates: [], nextCursor: null } },
    });
    const own = await run(["templates", "--own"], { fetch: f.fn });
    expect(own.out).toContain("No templates of your own");
    expect(own.out).not.toContain("SLUG");
    const search = await run(["templates", "--search", "zzz"], { fetch: f.fn });
    expect(search.out).toBe("No templates match.");
  });

  it("volumes fit with an unknown plan shows the API's not-found error, exit 1", async () => {
    const r = await run(["volumes", "fit", "nope"], {
      fetch: stubFetch({
        "GET /volumes/fit": {
          status: 404,
          body: {
            error: {
              code: "not_found",
              message:
                "No plan with this slug. List the slugs with GET /plans.",
            },
          },
        },
      }).fn,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("No plan with this slug");
  });
});

describe("--envfile, the spelling Node 20 and newer leave alone", () => {
  it("is read as --env-file, but not after a lone -- (the remote command)", async () => {
    const { spellEnvFile } = await import("./cli.js");
    expect(
      spellEnvFile(["variable-sets", "create", "prod", "--envfile", "-"])
    ).toEqual(["variable-sets", "create", "prod", "--env-file", "-"]);
    expect(spellEnvFile(["deploy", "--envfile=.env", "--wait"])).toEqual([
      "deploy",
      "--env-file=.env",
      "--wait",
    ]);
    expect(spellEnvFile(["exec", "ins_1", "--", "ls", "--envfile"])).toEqual([
      "exec",
      "ins_1",
      "--",
      "ls",
      "--envfile",
    ]);
  });
  it("reaches the command: --envfile - reads the variables from standard input", async () => {
    const s = stubFetch({
      "POST /variable-sets": {
        status: 201,
        body: {
          variableSet: { id: "vset_1", name: "prod", variableNames: ["A"] },
        },
      },
    });
    const r = await run(["variable-sets", "create", "prod", "--envfile", "-"], {
      fetch: s.fn,
      readStdin: async () => "A=1\n",
    });
    expect(r.code).toBe(0);
    expect(s.calls[0].body).toEqual({ name: "prod", variables: { A: "1" } });
  });
});

describe("global options before the command", () => {
  it("moves --json, -o and --api-url typed first to after the command", async () => {
    const { hoistGlobalOptions } = await import("./cli.js");
    expect(hoistGlobalOptions(["--json", "status"])).toEqual([
      "status",
      "--json",
    ]);
    expect(
      hoistGlobalOptions(["-o", "yaml", "servers", "show", "ins_1"])
    ).toEqual(["servers", "show", "ins_1", "-o", "yaml"]);
    expect(
      hoistGlobalOptions(["--api-url=http://x", "exec", "ins_1", "--", "ls"])
    ).toEqual(["exec", "ins_1", "--api-url=http://x", "--", "ls"]);
    expect(hoistGlobalOptions(["--help"])).toEqual(["--help"]);
    expect(hoistGlobalOptions(["--json"])).toEqual(["--json"]);
    const { fn } = stubFetch({
      "GET /servers": { body: { servers: [], nextCursor: null } },
    });
    const r = await run(["--json", "servers"], { fetch: fn });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).servers).toEqual([]);
  });
});

describe("export usage --group-by", () => {
  it.each([
    ["server", "instance"],
    ["api-key", "apiKey"],
    ["apiKey", "apiKey"],
    ["detail", "detail"],
    ["day", "day"],
  ])("sends %s to the API as groupBy=%s", async (flag, sent) => {
    const { fn, calls } = stubFetch({ "GET /billing/export": { body: {} } });
    await run(["export", "usage", "--group-by", flag], { fetch: fn });
    expect(calls[0]?.url.searchParams.get("groupBy")).toBe(sent);
  });

  it("lists every value the API accepts in its help", async () => {
    const r = await run(["export", "--help"]);
    expect(r.out).toContain(
      "--group-by server|day|gpu|member|template|tag|api-key|detail"
    );
  });
});
