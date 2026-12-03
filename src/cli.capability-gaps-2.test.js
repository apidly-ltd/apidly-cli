import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { completionCachePath } from "./completion-words.js";

/*
 * Capability gaps, second pass (2026-11-24): `logs --since/--until` and a cursor-based `--follow`, dynamic shell
 * completion (`apidly __complete`), `volumes upload`, `registries check`, `variable-sets` and `deploy --var-set`.
 */

/** @param {Record<string, any>} routes */
function stub(routes) {
  const calls =
    /** @type {{ method: string, url: URL, body: any, auth: string | null }[]} */ ([]);
  const fn = vi.fn(async (url, init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url: u,
      body: init?.body ? JSON.parse(init.body) : undefined,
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
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-gaps2-"));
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

describe("logs --since / --until / --follow", () => {
  it("sends the window, warns about untimed lines, and follows with the cursor and the time floor", async () => {
    let n = 0;
    const s = stub({
      "GET /servers/ins_1/logs": () => {
        n++;
        if (n === 1) {
          return {
            body: {
              logs: "2026-11-24T10:00:00Z a",
              cursor: "c1.1.aaaaaaaaaaaaaaaaaaaaaaaa",
              gap: false,
              timeFilter: {
                since: "2026-11-24T09:45:00.000Z",
                until: null,
                matchedLines: 1,
                untimedLines: 2,
                mayBeIncomplete: false,
              },
            },
          };
        }
        if (n === 2) {
          return {
            body: {
              logs: "2026-11-24T10:00:03Z b",
              cursor: "c1.1.bbbbbbbbbbbbbbbbbbbbbbbb",
              gap: true,
              timeFilter: null,
            },
          };
        }
        throw new Error("stop");
      },
    });
    const r = await run(["logs", "ins_1", "--since", "15m", "--follow"], {
      fetch: s.fn,
    });
    expect(r.out.split("\n")).toEqual([
      "2026-11-24T10:00:00Z a",
      "2026-11-24T10:00:03Z b",
    ]);
    expect(r.err).toContain("2 line(s) without a time");
    expect(r.err).toContain("Some lines may have been missed");
    expect(s.calls[0].url.searchParams.get("since")).toBe("15m");
    expect(s.calls[1].url.searchParams.get("after")).toBe(
      "c1.1.aaaaaaaaaaaaaaaaaaaaaaaa"
    );
    expect(s.calls[1].url.searchParams.get("since")).toBe("15m");
    expect(s.calls[2].url.searchParams.get("after")).toBe(
      "c1.1.bbbbbbbbbbbbbbbbbbbbbbbb"
    );
  });
  it("checks the time forms and the combinations", async () => {
    expect((await run(["logs", "ins_1", "--since", "yesterday"])).code).toBe(2);
    expect(
      (await run(["logs", "ins_1", "--since", "2026-11-24T10:00:00"])).code
    ).toBe(2);
    expect(
      (await run(["logs", "ins_1", "--until", "1h", "--follow"])).code
    ).toBe(2);
    expect(
      (await run(["logs", "ins_1", "--since", "1h", "--download"])).code
    ).toBe(2);
    const s = stub({
      "GET /servers/ins_1/logs": {
        body: { logs: "x", cursor: null, gap: false, timeFilter: null },
      },
    });
    const r = await run(
      ["logs", "ins_1", "--since", "2026-11-24T10:00:00+01:00", "--json"],
      { fetch: s.fn }
    );
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).cursor).toBeNull();
  });
});

describe("dynamic shell completion", () => {
  it("lists profile names from the config only, without a request", async () => {
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        apiKey: "apc_live_default",
        profiles: { work: { apiKey: "apc_live_work" } },
      }),
      { mode: 0o600 }
    );
    const s = stub({});
    const r = await run(["__complete", "profiles"], { fetch: s.fn }, {});
    expect(r.out.split("\n")).toEqual(["default", "work"]);
    expect(s.calls).toHaveLength(0);
  });

  it("caches server ids for a minute in a mode 600 file without the key, and keeps old words when the API fails", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const s = stub({
      "GET /servers": {
        body: {
          servers: [
            { id: "ins_a", label: "train\tbox", status: "running" },
            { id: "ins_gone", label: "x", status: "destroyed" },
          ],
        },
      },
      "GET /plans": {
        body: {
          plans: [{ id: "pln_1", slug: "rtx-4090-1x", name: "RTX 4090" }],
        },
      },
    });
    const first = await run(["__complete", "servers"], { fetch: s.fn });
    expect(first.out).toBe("ins_a\ttrain box, running");
    const file = completionCachePath({ APIDLY_CONFIG_DIR: dir });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const cached = await readFile(file, "utf8");
    expect(cached).not.toContain("apc_live_test");
    // Within the minute: no request.
    await run(["__complete", "servers"], { fetch: s.fn });
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].url.searchParams.get("limit")).toBe("100");
    // Stale, and the API fails: the old words, nothing on stderr, exit 0.
    now += 120_000;
    const failing = stub({ "GET /servers": { status: 500, body: {} } });
    const stale = await run(["__complete", "servers"], { fetch: failing.fn });
    expect(stale).toEqual({
      code: 0,
      out: "ins_a\ttrain box, running",
      err: "",
    });
    // Plans by slug; offline mode never asks.
    const plans = await run(["__complete", "plans"], { fetch: s.fn });
    expect(plans.out).toBe("rtx-4090-1x\tRTX 4090");
    const offline = stub({});
    const none = await run(
      ["__complete", "servers"],
      { fetch: offline.fn },
      { APIDLY_API_KEY: "apc_live_other", APIDLY_COMPLETE_OFFLINE: "1" }
    );
    expect(offline.calls).toHaveLength(0);
    expect(none.code).toBe(0);
    vi.restoreAllMocks();
  });

  it("wires --profile, --plan and server ids into every shell script", async () => {
    for (const shell of ["bash", "zsh", "fish"]) {
      const r = await run(["completion", shell], {}, {});
      expect(r.out).toContain("apidly __complete");
      expect(r.out).toMatch(/(__complete|_apidly_dyn) profiles/);
      expect(r.out).toMatch(/(__complete|_apidly_dyn) plans/);
      expect(r.out).toMatch(/(__complete|_apidly_dyn) servers/);
      expect(r.out).not.toContain("__complete)");
    }
    const bash = (await run(["completion", "bash"], {}, {})).out;
    expect(bash).toMatch(/ {4}logs\) COMPREPLY=.*_apidly_dyn servers/);
    expect(bash).not.toMatch(/ {4}plans\) COMPREPLY=.*_apidly_dyn servers/);
  });
});

const availability = {
  availability: {
    volumeId: "vol_1",
    state: "available_now",
    plans: [
      {
        id: "pln_b",
        slug: "rtx-4090-1x",
        name: "RTX 4090",
        gpuModel: "RTX 4090",
        gpuCount: 1,
        hourlyPriceMicros: "900000",
      },
      {
        id: "pln_a",
        slug: "rtx-3090-1x",
        name: "RTX 3090",
        gpuModel: "RTX 3090",
        gpuCount: 1,
        hourlyPriceMicros: "300000",
      },
    ],
    checkedAt: "2026-11-24T10:00:00Z",
  },
};
const uploadRoutes = (/** @type {any} */ over = {}) => ({
  "GET /volumes/vol_1/availability": { body: availability },
  "GET /plans": {
    body: {
      plans: [
        {
          id: "pln_a",
          slug: "rtx-3090-1x",
          gpuModel: "RTX 3090",
          gpuCount: 1,
          diskGb: 40,
        },
        {
          id: "pln_b",
          slug: "rtx-4090-1x",
          gpuModel: "RTX 4090",
          gpuCount: 1,
          diskGb: 40,
        },
      ],
    },
  },
  "GET /templates": {
    body: {
      templates: [
        { id: "tpl_u", slug: "ubuntu-cuda", name: "Ubuntu", defaultDiskGb: 20 },
      ],
    },
  },
  "GET /organization/defaults": {
    body: { defaults: { sshKeyIds: ["key_1"] } },
  },
  "POST /servers": (/** @type {any} */ c) =>
    c.url.searchParams.get("dryRun")
      ? {
          body: {
            dryRun: true,
            quote: { totalHourlyUsd: "0.310000", blockers: [] },
          },
        }
      : {
          status: 201,
          body: {
            deployment: { id: "dep_1", status: "provisioning" },
            server: { id: "ins_up" },
          },
        },
  "GET /servers/ins_up": {
    body: {
      server: {
        id: "ins_up",
        status: "running",
        connection: {
          ssh: { host: "198.51.100.9", port: 40_022, user: "root" },
        },
      },
    },
  },
  "DELETE /servers/ins_up": {
    body: { server: { id: "ins_up", status: "destroying" } },
  },
  ...over,
});

describe("volumes upload", () => {
  it("launches the cheapest plan on the volume's machine, copies with scp and destroys the server", async () => {
    const s = stub(uploadRoutes());
    /** @type {string[][]} */
    const procs = [];
    const r = await run(
      [
        "volumes",
        "upload",
        "vol_1",
        "./model",
        "--dest",
        "models/x",
        "-r",
        "--yes",
      ],
      {
        fetch: s.fn,
        runProcess: async (
          /** @type {string} */ c,
          /** @type {string[]} */ a
        ) => {
          procs.push([c, ...a]);
          return 0;
        },
      }
    );
    expect(r.code).toBe(0);
    expect(r.err).toContain("$0.31");
    const created = s.calls.find(
      (c) => c.method === "POST" && !c.url.searchParams.get("dryRun")
    );
    expect(created?.body).toMatchObject({
      planId: "pln_a",
      templateId: "tpl_u",
      volumeId: "vol_1",
      volumeMountPath: "/volume",
      sshKeyIds: ["key_1"],
    });
    expect(procs[0]).toEqual([
      "scp",
      "-P",
      "40022",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-r",
      "./model",
      "root@198.51.100.9:/volume/models/x",
    ]);
    expect(s.calls.at(-1)?.method).toBe("DELETE");
    expect(r.out).toContain("was destroyed");
  });

  it("destroys the server when the copy fails, and refuses a volume that cannot take a server", async () => {
    const s = stub(uploadRoutes());
    const r = await run(["volumes", "upload", "vol_1", "./x", "--yes"], {
      fetch: s.fn,
      runProcess: async () => 1,
    });
    expect(r.code).toBe(1);
    expect(s.calls.at(-1)).toMatchObject({ method: "DELETE" });
    const busy = stub(
      uploadRoutes({
        "GET /volumes/vol_1/availability": {
          body: {
            availability: {
              ...availability.availability,
              state: "in_use",
              plans: [],
            },
          },
        },
      })
    );
    const b = await run(["volumes", "upload", "vol_1", "./x", "--yes"], {
      fetch: busy.fn,
    });
    expect(b.code).toBe(1);
    expect(b.err).toContain("in_use");
    expect(busy.calls.some((c) => c.method === "POST")).toBe(false);
    // Never launches without consent off a terminal.
    const ask = await run(["volumes", "upload", "vol_1", "./x"], {
      fetch: stub(uploadRoutes()).fn,
    });
    expect(ask.code).not.toBe(0);
    expect(
      (
        await run([
          "volumes",
          "upload",
          "vol_1",
          "./x",
          "--dest",
          "a b",
          "--yes",
        ])
      ).code
    ).toBe(2);
  });
});

describe("registries check", () => {
  it("prints the result and exits 1 on a refused login", async () => {
    const ok = stub({
      "POST /registries/reg_1/check": {
        body: { check: { host: "ghcr.io", result: "accepted", reason: null } },
      },
    });
    const a = await run(["registries", "check", "reg_1"], { fetch: ok.fn });
    expect(a).toMatchObject({ code: 0 });
    expect(a.out).toContain("accepted");
    const bad = stub({
      "POST /registries/reg_1/check": {
        body: { check: { host: "ghcr.io", result: "refused", reason: null } },
      },
    });
    const b = await run(["registries", "check", "reg_1"], { fetch: bad.fn });
    expect(b.code).toBe(1);
    expect(b.out).toContain("REFUSED");
    const un = stub({
      "POST /registries/reg_1/check": {
        body: {
          check: {
            host: "docker.io",
            result: "unchecked",
            reason: "auth_elsewhere",
          },
        },
      },
    });
    const u = await run(["registries", "check", "reg_1"], { fetch: un.fn });
    expect(u.code).toBe(0);
    expect(u.out).toContain("another host");
  });
});

describe("variable sets", () => {
  it("reads values from a file or stdin only, merges updates, and attaches sets at deploy", async () => {
    const s = stub({
      "POST /variable-sets": (/** @type {any} */ c) => ({
        status: 201,
        body: {
          variableSet: {
            id: "vset_1",
            name: c.body.name,
            variableNames: Object.keys(c.body.variables),
          },
        },
      }),
      "PATCH /variable-sets/prod": {
        body: {
          variableSet: {
            id: "vset_1",
            name: "prod",
            variableNames: ["DB_URL", "NEW"],
          },
        },
      },
    });
    const created = await run(
      ["variable-sets", "create", "prod", "--env-file", "-"],
      {
        fetch: s.fn,
        readStdin: async () => "DB_URL=postgres://x\nHF_TOKEN=hf_1\n",
      }
    );
    expect(created.code).toBe(0);
    expect(created.out).not.toContain("hf_1");
    expect(s.calls[0].body).toEqual({
      name: "prod",
      variables: { DB_URL: "postgres://x", HF_TOKEN: "hf_1" },
    });
    await run(
      ["var-sets", "update", "prod", "--env-file", "-", "--unset", "HF_TOKEN"],
      { fetch: s.fn, readStdin: async () => "NEW=1\n" }
    );
    expect(s.calls[1].body).toEqual({
      variables: { NEW: "1", HF_TOKEN: null },
    });
    expect((await run(["variable-sets", "create", "x"])).code).toBe(2);
    expect((await run(["variable-sets", "update", "x"])).code).toBe(2);
  });

  it("deploy --var-set sends variableSetIds (the launch file's first) and refuses more than 5", async () => {
    const file = join(dir, "launch.json");
    await writeFile(
      file,
      JSON.stringify({
        planId: "pln_1",
        templateId: "tpl_1",
        variableSetIds: ["base"],
      })
    );
    const s = stub({
      "GET /plans": {
        body: {
          plans: [
            {
              id: "pln_1",
              slug: "p",
              gpuModel: "RTX 4090",
              gpuCount: 1,
              diskGb: 50,
            },
          ],
        },
      },
      "GET /templates": {
        body: {
          templates: [{ id: "tpl_1", slug: "t", name: "T", launchMode: "app" }],
        },
      },
      "GET /organization/defaults": { body: { defaults: null } },
      "POST /servers": { body: { dryRun: true, quote: { blockers: [] } } },
    });
    const r = await run(
      [
        "deploy",
        "-f",
        file,
        "--var-set",
        "prod",
        "--var-set",
        "base",
        "--dry-run",
        "--json",
      ],
      { fetch: s.fn }
    );
    expect(r.code).toBe(0);
    const post = s.calls.find((c) => c.method === "POST");
    expect(post?.body.variableSetIds).toEqual(["base", "prod"]);
    const many = ["a", "b", "c", "d", "e", "f"].flatMap((x) => [
      "--var-set",
      x,
    ]);
    expect(
      (
        await run(
          ["deploy", "--plan", "p", "--template", "t", ...many, "--dry-run"],
          { fetch: s.fn }
        )
      ).code
    ).toBe(2);
  });
});
