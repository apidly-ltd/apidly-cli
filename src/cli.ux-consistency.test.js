import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { configPath } from "./config.js";
import {
  ApiError,
  CliError,
  describeError,
  EXIT,
  exitCodeFor,
  NO_CAPACITY,
} from "./errors.js";

/** @type {string} */
let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-ux-"));
});

/** @param {string[]} argv @param {any} [deps] */
async function run(argv, deps = {}) {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    tty: false,
    sleep: async () => undefined,
    ...deps,
    env: { APIDLY_CONFIG_DIR: dir, APIDLY_API_KEY: "apc_live_test" },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const apiErr = (
  /** @type {number} */ status,
  /** @type {string} */ code,
  /** @type {string} */ message
) => new ApiError({ status, code, message });

describe("logout takes no positional argument", () => {
  it("refuses `logout work` and keeps every saved key", async () => {
    const file = configPath({ APIDLY_CONFIG_DIR: dir });
    const saved = JSON.stringify({
      apiKey: "apc_live_a",
      profiles: { work: { apiKey: "apc_live_b" } },
    });
    await writeFile(file, saved, "utf8");
    const r = await run(["logout", "work"]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(
      /Unexpected argument: work\. Use `apidly logout --profile work`/
    );
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(file, "utf8")).toBe(saved);
  });
});

describe("429 caps keep the API sentence", () => {
  it("does not call a job cap a rate limit", () => {
    const e = apiErr(
      429,
      "too_many_jobs",
      "Too many jobs are waiting on this endpoint. Wait for some to finish."
    );
    const text = describeError(e, {});
    expect(text).toContain("Wait for some to finish.");
    expect(text).not.toMatch(/Rate limit reached/);
  });
  it("keeps the rate-limit text for rate_limited", () => {
    const e = apiErr(429, "rate_limited", "Slow down.");
    expect(describeError(e, {})).toMatch(/Rate limit reached/);
    expect(exitCodeFor(e)).toBe(EXIT.rateLimited);
  });
});

describe("5xx with their own meaning", () => {
  it("shows the exec_timeout sentence and still exits 9", () => {
    const e = apiErr(
      504,
      "exec_timeout",
      "The command timed out. It may still be running."
    );
    expect(describeError(e, {})).toContain("It may still be running.");
    expect(exitCodeFor(e)).toBe(EXIT.server);
  });
  it("keeps the generic text for internal errors", () => {
    expect(describeError(apiErr(500, "internal", "boom"), {})).toMatch(
      /The service had a problem/
    );
  });
});

describe("nothing in stock exits 6 with no_capacity", () => {
  it("CliError carries the code and exit code", () => {
    const e = new CliError("x", NO_CAPACITY);
    expect(/** @type {any} */ (e).exitCode).toBe(6);
    expect(/** @type {any} */ (e).code).toBe("no_capacity");
  });
});

describe("list commands reject extra positionals", () => {
  for (const argv of [
    ["invoices", "inv_123"],
    ["activity", "x"],
    ["regions", "x"],
    ["gpus", "x"],
    ["whoami", "x"],
  ]) {
    it(`apidly ${argv.join(" ")} exits 2`, async () => {
      const fetch = vi.fn();
      const r = await run(argv, { fetch });
      expect(r.code).toBe(2);
      expect(fetch).not.toHaveBeenCalled();
    });
  }
});
