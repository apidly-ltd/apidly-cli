import { createHash } from "node:crypto";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { CLI_VERSION } from "./constants.js";

/*
 * Capability gap sweep 2026-11-24: `plans search` (one-line offer query), config profiles (`--profile`,
 * `config profiles|use`), `update` (checked self-update) and `servers wait`.
 */

/** @param {Record<string, any>} routes */
function stub(routes) {
  const calls =
    /** @type {{ method: string, url: URL, auth: string | null }[]} */ ([]);
  const fn = vi.fn(async (url, init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url: u,
      auth: new Headers(init?.headers).get("authorization"),
    });
    const key = `${method} ${u.pathname.replace("/api/v1", "")}`;
    let r = routes[key];
    if (typeof r === "function") {
      r = r(calls.at(-1));
    }
    if (!r) {
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: key } }),
        { status: 404 }
      );
    }
    if (r.bytes) {
      return new Response(r.bytes, { status: r.status ?? 200 });
    }
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status ?? 200,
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
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-gaps-"));
});

/** @param {string[]} argv @param {any} [deps] @param {Record<string, string>} [env] */
async function run(argv, deps = {}, env = { APIDLY_API_KEY: "apc_live_test" }) {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    tty: false,
    sleep: async () => undefined,
    ...deps,
    env: { APIDLY_CONFIG_DIR: dir, ...env },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const plan = {
  id: "pln_1",
  slug: "rtx-4090-2x",
  gpuModel: "RTX 4090",
  gpuCount: 2,
  vramGb: 48,
  vcpus: 16,
  ramGb: 64,
  diskGb: 100,
  hourlyPriceUsd: "0.900000",
  availability: "available",
};

describe("plans search", () => {
  it("sends the query line to the API and keeps the API's order unless --sort is given", async () => {
    const s = stub({
      "GET /plans": { body: { plans: [plan], nextCursor: null } },
    });
    const r = await run(
      [
        "plans",
        "search",
        "vram>=24",
        "gpus>=2",
        "sort=perf_per_dollar",
        "--json",
      ],
      { fetch: s.fn }
    );
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).plans[0].slug).toBe("rtx-4090-2x");
    const q = Object.fromEntries(s.calls[0]?.url.searchParams ?? []);
    expect(q.query).toBe("vram>=24 gpus>=2 sort=perf_per_dollar");
    expect(q.sort).toBeUndefined();
    const flag = await run(["plans", "-q", "price<1", "--sort", "price"], {
      fetch: s.fn,
    });
    expect(flag.code).toBe(0);
    const q2 = Object.fromEntries(s.calls[1]?.url.searchParams ?? []);
    expect(q2).toMatchObject({ query: "price<1", sort: "price" });
  });

  it("shows the API's reason for a query it cannot read, and refuses the query twice", async () => {
    const s = stub({
      "GET /plans": {
        status: 400,
        body: {
          error: { code: "invalid_query", message: 'Unknown key "colour".' },
        },
      },
    });
    const r = await run(["plans", "search", "colour=red"], { fetch: s.fn });
    expect(r.code).toBe(1);
    expect(r.err).toContain('Unknown key "colour"');
    const twice = await run(
      ["plans", "search", "gpus=1", "--query", "gpus=2"],
      {
        fetch: s.fn,
      }
    );
    expect(twice.code).toBe(2);
    expect((await run(["plans", "search"], { fetch: s.fn })).code).toBe(2);
  });
});

describe("config profiles", () => {
  const me = (/** @type {string} */ slug) => ({
    body: {
      org: { name: slug, slug },
      key: { name: "k", prefix: "apc_live_x" },
      balance: {
        balanceUsd: "1.000000",
        burnPerHourUsd: "0.000000",
        runwayHours: null,
        monthToDateUsd: "0.000000",
        state: "ok",
      },
    },
  });

  it("saves a second account as a profile and picks it with --profile, APIDLY_PROFILE or config use", async () => {
    const s = stub({ "GET /me": me("acme") });
    expect(
      (
        await run(
          ["login", "--key", "apc_live_default_key"],
          { fetch: s.fn },
          {}
        )
      ).code
    ).toBe(0);
    const added = await run(
      [
        "login",
        "--key",
        "apc_live_staging_key",
        "--profile",
        "staging",
        "--api-url",
        "https://staging.example.com",
      ],
      { fetch: s.fn },
      {}
    );
    expect(added.code).toBe(0);
    expect(added.out).toContain('as profile "staging"');
    expect(added.out).toContain("config use staging");
    const file = join(dir, "config.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved.apiKey).toBe("apc_live_default_key");
    expect(saved.profiles.staging).toEqual({
      apiKey: "apc_live_staging_key",
      apiUrl: "https://staging.example.com",
    });

    await run(["whoami"], { fetch: s.fn }, {});
    await run(["whoami", "--profile", "staging"], { fetch: s.fn }, {});
    await run(["whoami"], { fetch: s.fn }, { APIDLY_PROFILE: "staging" });
    expect(s.calls.slice(-3).map((c) => [c.url.host, c.auth])).toEqual([
      ["apidly.com", "Bearer apc_live_default_key"],
      ["staging.example.com", "Bearer apc_live_staging_key"],
      ["staging.example.com", "Bearer apc_live_staging_key"],
    ]);

    const listed = await run(["config", "profiles", "--json"], {}, {});
    const rows = JSON.parse(listed.out).profiles;
    expect(rows.map((/** @type {any} */ p) => [p.name, p.current])).toEqual([
      ["default", true],
      ["staging", false],
    ]);
    expect(listed.out).not.toContain("apc_live_staging_key");

    expect((await run(["config", "use", "staging"], {}, {})).code).toBe(0);
    await run(["whoami"], { fetch: s.fn }, {});
    expect(s.calls.at(-1)?.auth).toBe("Bearer apc_live_staging_key");
    // An explicit --profile still wins over the saved choice.
    await run(["whoami", "--profile", "default"], { fetch: s.fn }, {});
    expect(s.calls.at(-1)?.auth).toBe("Bearer apc_live_default_key");

    // config set api-url changes the profile in use only.
    await run(
      ["config", "set", "api-url", "https://other.example.com"],
      {},
      {}
    );
    const after = JSON.parse(await readFile(file, "utf8"));
    expect(after.profiles.staging.apiUrl).toBe("https://other.example.com");
    expect(after.apiUrl).toBe("https://apidly.com");
  });

  it("refuses an unknown or badly named profile, and removes one only with --yes", async () => {
    const s = stub({ "GET /me": me("acme") });
    const missing = await run(
      ["servers", "--profile", "nope"],
      { fetch: s.fn },
      {}
    );
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('No saved profile "nope"');
    const bad = await run(["whoami", "--profile", "../x"], { fetch: s.fn }, {});
    expect(bad.code).toBe(2);
    expect(s.calls).toHaveLength(0);

    await run(
      ["login", "--key", "apc_live_a", "--profile", "ci"],
      { fetch: s.fn },
      {}
    );
    const ask = await run(["config", "profiles", "rm", "ci"], {}, {});
    expect(ask.code).toBe(2);
    const gone = await run(["config", "profiles", "rm", "ci", "--yes"], {}, {});
    expect(gone.code).toBe(0);
    const saved = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
    expect(saved.profiles).toEqual({});
  });

  it("logout of a named profile keeps the others; a file without profiles is removed as before", async () => {
    const s = stub({ "GET /me": me("acme") });
    await run(["login", "--key", "apc_live_main"], { fetch: s.fn }, {});
    await run(
      ["login", "--key", "apc_live_ci", "--profile", "ci"],
      { fetch: s.fn },
      {}
    );
    await run(["logout", "--profile", "ci"], {}, {});
    const saved = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
    expect(saved.apiKey).toBe("apc_live_main");
    expect(saved.profiles).toEqual({});
  });

  it("offers --profile and the new words in shell completion", async () => {
    for (const shell of ["bash", "zsh", "fish"]) {
      const r = await run(["completion", shell], {}, {});
      expect(r.out).toContain("profile");
      expect(r.out).toContain("update");
      expect(r.out).toContain("wait");
      expect(r.out).toContain("search");
    }
  });
});

describe("update", () => {
  const pkg = Buffer.from("fake package bytes");
  const sha = createHash("sha256").update(pkg).digest("hex");
  const latest = (/** @type {string} */ version, sum = sha) => ({
    body: {
      version,
      files: [
        {
          kind: "cli",
          name: `apidly-cli-${version}.tgz`,
          version,
          sha256: sum,
        },
      ],
    },
  });

  it("says when the CLI is current, and --check exits 3 when a newer one is out", async () => {
    const cur = stub({ "GET /downloads/latest.json": latest(CLI_VERSION) });
    const same = await run(
      ["update", "--check", "--json"],
      { fetch: cur.fn },
      {}
    );
    expect(same.code).toBe(0);
    expect(JSON.parse(same.out)).toEqual({
      current: CLI_VERSION,
      latest: CLI_VERSION,
      updateAvailable: false,
    });
    const next = stub({ "GET /downloads/latest.json": latest("99.0.0") });
    const r = await run(["update", "--check"], { fetch: next.fn }, {});
    expect(r.code).toBe(3);
    expect(r.out).toContain("99.0.0 is out");
  });

  it("installs only a download whose checksum matches, and never without --yes off a terminal", async () => {
    const runProcess = vi.fn(async () => 0);
    const s = stub({
      "GET /downloads/latest.json": latest("99.0.0"),
      "GET /downloads/apidly-cli-99.0.0.tgz": { bytes: pkg },
    });
    const noYes = await run(["update"], { fetch: s.fn, runProcess }, {});
    expect(noYes.code).toBe(1);
    expect(runProcess).not.toHaveBeenCalled();

    const ok = await run(
      ["update", "--yes", "--json"],
      { fetch: s.fn, runProcess },
      {}
    );
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({
      installed: "99.0.0",
      sha256: sha,
    });
    expect(runProcess).toHaveBeenCalledTimes(1);
    const [cmd, args] = /** @type {any} */ (runProcess.mock.calls[0]);
    expect(cmd).toBe("npm");
    expect(args.slice(0, 2)).toEqual(["install", "-g"]);
    expect(args[2]).toMatch(/apidly-cli-99\.0\.0\.tgz$/);

    const bad = stub({
      "GET /downloads/latest.json": latest("99.0.0", "0".repeat(64)),
      "GET /downloads/apidly-cli-99.0.0.tgz": { bytes: pkg },
    });
    const r = await run(["update", "--yes"], { fetch: bad.fn, runProcess }, {});
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not match the published checksum");
    expect(runProcess).toHaveBeenCalledTimes(1);
  });

  it("prints the commands with --print and refuses a file name it could not print safely", async () => {
    const s = stub({ "GET /downloads/latest.json": latest("99.0.0") });
    const r = await run(["update", "--print"], { fetch: s.fn }, {});
    expect(r.out).toContain("npm install -g ./apidly-cli-99.0.0.tgz");
    expect(r.out).toContain(sha);
    const evil = stub({
      "GET /downloads/latest.json": {
        body: {
          version: "99.0.0",
          files: [
            { kind: "cli", name: "x;rm -rf ~", version: "99.0.0", sha256: sha },
          ],
        },
      },
    });
    const e = await run(["update", "--print"], { fetch: evil.fn }, {});
    expect(e.code).toBe(1);
    expect(e.out).toBe("");
  });
});

describe("servers wait", () => {
  it("polls until the state is reached and prints the server as JSON", async () => {
    let n = 0;
    const s = stub({
      "GET /servers/ins_1": () => ({
        body: {
          server: { id: "ins_1", status: n++ < 2 ? "starting" : "running" },
        },
      }),
    });
    const r = await run(["servers", "wait", "ins_1", "--json"], {
      fetch: s.fn,
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).server.status).toBe("running");
    expect(s.calls.length).toBe(3);
  });

  it("fails fast when the server cannot get there, and checks its flags", async () => {
    const s = stub({
      "GET /servers/ins_1": {
        body: { server: { id: "ins_1", status: "error" } },
      },
    });
    expect(
      (await run(["servers", "wait", "ins_1"], { fetch: s.fn })).code
    ).toBe(1);
    expect(
      (
        await run(["servers", "wait", "ins_1", "--for", "paused"], {
          fetch: s.fn,
        })
      ).code
    ).toBe(2);
    expect(
      (
        await run(["servers", "wait", "ins_1", "--timeout", "0"], {
          fetch: s.fn,
        })
      ).code
    ).toBe(2);
  });
});
