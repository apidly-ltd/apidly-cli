import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { retryAfterSeconds } from "./client.js";
import { looseConfigWarning } from "./config.js";
import {
  describeError,
  EXIT,
  exitCodeFor,
  RequestTimeoutError,
} from "./errors.js";

const KEY = "apc_live_secretkeyvalue_0123456789";

/** One answer for every request. @param {number} status @param {string} body @param {Record<string, string>} [headers] */
function answer(status, body, headers = {}) {
  return vi.fn(
    async () =>
      new Response(body, {
        status,
        headers: { "content-type": "application/json", ...headers },
      })
  );
}
const apiError = (/** @type {string} */ code, /** @type {string} */ message) =>
  JSON.stringify({ error: { code, message } });

/** @type {string} */
let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "apidly-quality-"));
});

/** @param {string[]} argv @param {any} [deps] @param {Record<string, string>} [env] */
async function run(argv, deps = {}, env = { APIDLY_API_KEY: KEY }) {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    tty: false,
    sleep: async () => {},
    onInterrupt: () => () => {},
    ...deps,
    env: { APIDLY_CONFIG_DIR: dir, HOME: dir, ...env },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("API errors as a user sees them", () => {
  it("gives 401, 402, 404, 409, 429 and 5xx one clear message, a next step and an exit code per kind", async () => {
    const cases = [
      [401, "unauthenticated", /apidly init/],
      [402, "insufficient_balance", /apidly topup 20/],
      [404, "server_gone", /Next: Check the id/],
      [409, "busy_now", /Next: See the current state with `apidly status`/],
      [429, "rate_limited", /Retry in 7 seconds/],
      [503, "unavailable", /Retry in a moment/],
    ];
    for (const [status, code, next] of cases) {
      const r = await run(["balance"], {
        fetch: answer(
          /** @type {number} */ (status),
          apiError(/** @type {string} */ (code), "Said by the API."),
          { "retry-after": "7" }
        ),
      });
      expect(r.code, String(status)).toBe(
        /** @type {Record<number, number>} */ ({
          401: 4,
          402: 5,
          404: 1,
          409: 1,
          429: 7,
          503: 9,
        })[/** @type {number} */ (status)]
      );
      expect(r.out).toBe("");
      expect(r.err, String(status)).toMatch(/** @type {RegExp} */ (next));
      expect(r.err.startsWith("Error: ")).toBe(true);
    }
  });

  it("a refused key (401) is asked once, never retried, and the error names its code and request id", async () => {
    const fetch = answer(
      401,
      apiError("unauthenticated", "This API key is not valid."),
      { "x-request-id": "req_401" }
    );
    const sleep = vi.fn(async () => undefined);
    const r = await run(["balance"], { fetch, sleep });
    expect(r.code).toBe(4);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(r.err).toContain("This API key is not valid. (unauthenticated)");
    expect(r.err).toContain("(request id req_401)");
  });

  it("a 429 names its code and request id, and a write without an Idempotency-Key is sent once", async () => {
    const fetch = answer(429, apiError("rate_limited", "Too many requests."), {
      "retry-after": "2",
      "x-request-id": "req_429",
    });
    const sleep = vi.fn(async () => undefined);
    const r = await run(["servers", "start", "srv_1"], { fetch, sleep });
    expect(r.code).toBe(7);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(r.err).toContain("(rate_limited)");
    expect(r.err).toContain("Retry in 2 seconds");
    expect(r.err).toContain("(request id req_429)");
  });

  it("reads a Retry-After given as an HTTP date", async () => {
    const at = new Date(Date.now() + 90_000).toUTCString();
    const r = await run(["balance"], {
      fetch: answer(429, apiError("rate_limited", "Slow down."), {
        "retry-after": at,
      }),
    });
    expect(r.err).toMatch(/Retry in (8\d|90) seconds/);
    expect(retryAfterSeconds("Wed, 21 Oct 2015 07:28:00 GMT")).toBeNull();
    expect(retryAfterSeconds("2.5")).toBe(3);
    expect(retryAfterSeconds("soon")).toBeNull();
    expect(retryAfterSeconds(null)).toBeNull();
  });

  it("says that a non-API 404 page means the wrong address, not 'retry'", async () => {
    const r = await run(["balance"], {
      fetch: answer(404, "<html>Not here</html>", {
        "content-type": "text/html",
      }),
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("check the API address");
    expect(r.err).not.toContain("Retry in a moment");
  });

  it("explains a network failure and an invalid API address", async () => {
    const down = await run(["balance"], {
      fetch: vi.fn(async () => {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: { code: "ECONNREFUSED" },
        });
      }),
    });
    expect(down.code).toBe(8);
    expect(down.err).toContain("Could not reach");
    expect(down.err).toContain("ECONNREFUSED");
    const bad = await run(["balance", "--api-url", "notaurl"], {
      fetch: answer(200, "{}"),
    });
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("is not an http:// or https:// address");
    // The configured value is never echoed: only a sanitised origin, as `apidly doctor` prints it.
    expect(bad.err).not.toContain("notaurl");
    const secretish = await run(
      [
        "balance",
        "--api-url",
        "ftp://user:apidly_secret@evil.example/\u001b[2Jpath?key=1",
      ],
      { fetch: answer(200, "{}") }
    );
    expect(secretish.code).toBe(2);
    expect(secretish.err).not.toContain("apidly_secret");
    expect(secretish.err).not.toContain("\u001b");
    expect(secretish.err).not.toContain("key=1");
    // `config set api-url` still works, so a bad saved address can be fixed.
    const fix = await run(
      ["config", "get"],
      {},
      {
        APIDLY_API_KEY: KEY,
        APIDLY_API_URL: "notaurl",
      }
    );
    expect(fix.err).not.toContain("is not an http:// or https:// address");
  });
});

describe("--json output and errors", () => {
  it("prints the error as JSON on stderr even when the command or flag is unknown", async () => {
    for (const argv of [
      ["--json", "bogus"],
      ["balance", "--bogus", "--json"],
      ["balance", "-o", "yaml", "--nope"],
    ]) {
      const r = await run(argv);
      expect(r.code, argv.join(" ")).toBe(2);
      expect(r.out).toBe("");
      expect(JSON.parse(r.err).error.code).toBe("usage");
    }
  });

  it("refuses logs --follow with --json before calling the API (no text on a JSON stdout)", async () => {
    const fetch = answer(200, JSON.stringify({ logs: "a\nb\n" }));
    const r = await run(["logs", "ins_1", "--follow", "--json"], { fetch });
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(fetch).not.toHaveBeenCalled();
    const once = await run(["logs", "ins_1", "--json"], { fetch });
    expect(JSON.parse(once.out)).toEqual({ logs: "a\nb\n" });
  });
});

describe("secrets", () => {
  it("never prints the API key on stderr, also when the API echoes it and with --debug", async () => {
    const r = await run(["balance", "--debug"], {
      fetch: answer(
        400,
        apiError("invalid_body", `Key ${KEY} is not allowed here.`),
        { "x-echo": KEY }
      ),
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("--- raw response (--debug) ---");
    expect(r.err).toContain("[api key]");
    expect(r.out + r.err).not.toContain(KEY);
  });
});

describe("config file permissions", () => {
  it("warns on stderr when the saved key file is readable by others, and not at 0600", async () => {
    await mkdir(dir, { recursive: true });
    const file = join(dir, "config.json");
    await writeFile(file, JSON.stringify({ apiKey: KEY }));
    await chmod(file, 0o644);
    const fetch = answer(200, JSON.stringify({ balance: {} }));
    const loose = await run(["balance", "--json"], { fetch }, {});
    expect(loose.err).toContain("chmod 600");
    expect(loose.err).toContain("mode 644");
    expect(loose.err).not.toContain(KEY);
    await chmod(file, 0o600);
    expect(await looseConfigWarning({ APIDLY_CONFIG_DIR: dir })).toBeNull();
    const tight = await run(["balance", "--json"], { fetch }, {});
    expect(tight.err).not.toContain("chmod");
    // The key from the environment does not read the file, so no warning about it.
    await chmod(file, 0o644);
    const fromEnv = await run(["balance", "--json"], { fetch });
    expect(fromEnv.err).not.toContain("chmod");
    expect(
      await looseConfigWarning({ APIDLY_CONFIG_DIR: dir }, "win32")
    ).toBeNull();
  });
});

describe("Ctrl-C while waiting", () => {
  it("start --wait stops waiting with exit code 130 and leaves the server alone", async () => {
    /** @type {(() => void) | undefined} */
    let fire;
    const off = vi.fn();
    const calls = /** @type {string[]} */ ([]);
    const fetch = vi.fn(
      async (/** @type {any} */ url, /** @type {any} */ init) => {
        calls.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
        // The start call and every poll answer "starting": only Ctrl-C ends the wait.
        return Response.json({ server: { id: "ins_1", status: "starting" } });
      }
    );
    const r = await run(["start", "ins_1", "--wait"], {
      fetch,
      onInterrupt: (/** @type {() => void} */ cb) => {
        fire = cb;
        return off;
      },
      sleep: async () => {
        fire?.();
        await new Promise((res) => setTimeout(res, 5));
      },
    });
    expect(r.code).toBe(130);
    expect(r.err).toContain("Stopped waiting");
    expect(off).toHaveBeenCalled();
    expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
  });
});

describe("waiting for a slow launch", () => {
  it("says that another host is tried and what downloads, one line per step without the percentages", async () => {
    const provisioning = { id: "ins_1", status: "provisioning" };
    const pull = (/** @type {number} */ percent) => ({
      ...provisioning,
      startProgress: {
        stage: "downloading_image",
        percent,
        message: `Downloading the server's software image (${percent}%)`,
      },
    });
    const answers = [
      { id: "ins_1", status: "starting" },
      provisioning,
      pull(10),
      pull(60),
      { ...provisioning, launchAttempt: { n: 2, of: 4 } },
      { id: "ins_1", status: "running" },
    ];
    const fetch = vi.fn(async () => Response.json({ server: answers.shift() }));
    const r = await run(["start", "ins_1", "--wait"], {
      fetch,
      sleep: async () => undefined,
    });
    expect(r.code).toBe(0);
    expect(r.err.split("\n").filter((l) => l.startsWith("ins_1:"))).toEqual([
      "ins_1: provisioning",
      "ins_1: provisioning, downloading the server's software image",
      "ins_1: provisioning, trying another host (attempt 2 of 4; not charged until it runs)",
    ]);
  });
});

describe("error handling: exit codes, details and retries", () => {
  const sleep = async () => {};

  it("maps every kind of failure to its documented exit code", async () => {
    const cases = [
      [401, "unauthenticated", 4],
      [403, "forbidden", 4],
      [402, "insufficient_balance", 5],
      [409, "plan_unavailable", 6],
      [409, "constraint_unavailable", 6],
      [503, "no_capacity", 6],
      [429, "rate_limited", 7],
      [500, "internal", 9],
      [502, "bad_gateway", 9],
      [404, "not_found", 1],
      [400, "invalid_body", 1],
    ];
    for (const [status, code, exit] of cases) {
      const r = await run(["balance"], {
        sleep,
        fetch: answer(
          /** @type {number} */ (status),
          apiError(/** @type {string} */ (code), "Said.")
        ),
      });
      expect(r.code, `${status} ${code}`).toBe(exit);
    }
  });

  it("exits 8 when the API never answers or cannot be reached, with a message that says so", () => {
    const timeout = new RequestTimeoutError({
      url: "https://x.test",
      seconds: 60,
      write: false,
    });
    expect(exitCodeFor(timeout)).toBe(EXIT.network);
    expect(describeError(timeout)).toMatch(/did not answer within 60 seconds/);
    const down = Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ECONNREFUSED" },
    });
    expect(exitCodeFor(down)).toBe(EXIT.network);
    expect(exitCodeFor(new Error("other"))).toBe(EXIT.failed);
  });

  it("names the requirement to relax on constraint_unavailable, in text and in --json", async () => {
    const body = JSON.stringify({
      error: {
        code: "constraint_unavailable",
        message: "No host has 64 GB of RAM.",
        requestId: "req_7",
        unmet: ["minRamGb", "staticIp"],
      },
    });
    const text = await run(["balance"], { fetch: answer(409, body) });
    expect(text.err).toContain("--min-ram (minRamGb)");
    expect(text.err).toContain("--static-ip (staticIp)");
    expect(text.err).toContain("req_7");
    const json = await run(["balance", "--json"], {
      fetch: answer(409, body),
    });
    const e = JSON.parse(json.err).error;
    expect(e.details).toEqual({ unmet: ["minRamGb", "staticIp"] });
    expect(e.requestId).toBe("req_7");
    expect(e.nextStep).toMatch(/Relax a placement flag/);
  });

  it("tells a login problem to run apidly login, a low balance where to top up, and a rate limit how long to wait", async () => {
    const auth = await run(["balance"], {
      fetch: answer(401, apiError("unauthenticated", "Bad key.")),
    });
    expect(auth.err).toContain("apidly login");
    const money = await run(["balance"], {
      fetch: answer(402, apiError("insufficient_balance", "Low.")),
    });
    expect(money.err).toContain("apidly topup");
    const limited = await run(["balance"], {
      sleep,
      fetch: answer(429, apiError("rate_limited", "Slow."), {
        "retry-after": "30",
      }),
    });
    expect(limited.err).toContain("Retry in 30 seconds");
  });

  it("retries a GET on a 500", async () => {
    let n = 0;
    const flaky = vi.fn(async () => {
      n++;
      return n === 1
        ? new Response(apiError("internal", "Boom."), {
            status: 500,
            headers: { "content-type": "application/json" },
          })
        : new Response(JSON.stringify({ balance: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
    });
    await run(["balance"], { fetch: flaky, sleep });
    expect(n).toBeGreaterThan(1);
  });

  it("lists the exit codes in --help", async () => {
    const r = await run(["--help"]);
    for (const n of ["4", "5", "6", "7", "8", "9"]) {
      expect(r.out).toMatch(new RegExp(`^ {2}${n} {4}`, "m"));
    }
  });
});
