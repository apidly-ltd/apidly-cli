import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import {
  autoStartOf,
  autoStopOf,
  nextStop,
  parseAge,
} from "./commands-guided.js";

/**
 * A fake API: "METHOD /path" (the path under /api/v1, ids as they are sent) -> answer, or a function of the request.
 * @typedef {{ status?: number, body?: unknown, headers?: Record<string, string> }} Answer
 * @param {Record<string, Answer | ((req: { url: URL, body: any }) => Answer)>} routes
 */
function fakeApi(routes) {
  /** @type {{ method: string, path: string, url: URL, body: any }[]} */
  const calls = [];
  const fn = vi.fn(async (/** @type {any} */ url, /** @type {any} */ init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const path = u.pathname.replace("/api/v1", "");
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, url: u, body });
    const r = routes[`${method} ${path}`];
    const a = typeof r === "function" ? r({ url: u, body }) : r;
    if (!a) {
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: "no route" } }),
        { status: 404, headers: { "x-request-id": "req_nf" } }
      );
    }
    return new Response(JSON.stringify(a.body ?? {}), {
      status: a.status ?? 200,
      headers: a.headers,
    });
  });
  return {
    fetch: /** @type {typeof fetch} */ (/** @type {unknown} */ (fn)),
    calls,
  };
}

/** @type {string} */
let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "apidly-guided-"));
});

/** @param {string[]} argv @param {any} [deps] */
async function run(argv, deps = {}) {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    sleep: async () => {},
    onInterrupt: () => () => {},
    ...deps,
    env: {
      APIDLY_CONFIG_DIR: dir,
      HOME: dir,
      ...(deps.noKey ? {} : { APIDLY_API_KEY: "apc_live_test" }),
      ...(deps.env ?? {}),
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const ME = {
  org: { id: "o", name: "Acme", slug: "acme", status: "active" },
  key: { id: "k", name: "ci", prefix: "apc_", scope: "full" },
  balance: {
    balanceUsd: "25.000000",
    burnPerHourUsd: "0.000000",
    runwayHours: null,
    monthToDateUsd: "0",
    state: "ok",
  },
};
const plan = {
  id: "pln_1",
  slug: "rtx-4090-1x",
  name: "RTX 4090",
  gpuModel: "RTX 4090",
  gpuCount: 1,
  vramGb: 24,
  hourlyPriceUsd: "0.940000",
  storageHourlyUsdPerGb: "0.000400",
  diskGb: 20,
  availability: "available",
};
const quick = {
  goal: "chat",
  goals: ["chat", "images", "notebook", "train", "api"],
  status: "ok",
  template: {
    id: "tpl_chat",
    slug: "open-webui-ollama",
    name: "Chat",
    launchMode: "app",
    use: "page",
  },
  plan,
  diskGb: 60,
  reason: { code: "fits", haveGb: 24, needGb: 8 },
  budget: null,
  hourlyUsd: "0.964000",
  stoppedHourlyUsd: "0.024000",
  hours: 2,
  totalUsd: "1.928000",
  faster: null,
};
const running = {
  id: "ins_9",
  label: "chat",
  status: "running",
  gpuModel: "RTX 4090",
  gpuCount: 1,
  hourlyPriceUsd: "0.940000",
  storageHourlyUsd: "0.024000",
  startedAt: "2026-11-22T10:00:00.000Z",
  createdAt: "2026-11-22T09:58:00.000Z",
  connection: {
    appUrl: "https://chat-ins9.gw.example",
    login: { kind: "password", user: "admin", password: "s3cret-pass" },
  },
};

describe("apidly init", () => {
  it("refuses without a key when stdin is not a terminal, and asks nothing", async () => {
    const ask = vi.fn();
    const r = await run(["init"], { noKey: true, ask });
    expect(r.code).toBe(1);
    expect(r.err).toContain("stdin is not a terminal");
    expect(r.err).toContain("--key KEY");
    expect(r.err).toContain("/console/api-keys");
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks for the key, checks it, saves it 0600, offers the SSH key and shows balance and the cheapest plan", async () => {
    const pub = join(dir, "id_ed25519.pub");
    await writeFile(pub, "ssh-ed25519 AAAAC3Nza me@laptop\n");
    const api = fakeApi({
      "GET /me": { body: ME },
      "GET /ssh-keys": { body: { keys: [], nextCursor: null } },
      "POST /ssh-keys": {
        status: 201,
        body: { key: { id: "key_2", name: "me@laptop" } },
      },
      "GET /plans": {
        body: {
          plans: [{ ...plan, availability: "unavailable", slug: "gone" }, plan],
          nextCursor: null,
        },
      },
    });
    const answers = ["apc_live_new", "y"];
    const ask = vi.fn(
      async (/** @type {string} */ _q, /** @type {any} */ _o) =>
        answers.shift() ?? ""
    );
    const r = await run(["init", "--ssh-key-file", pub], {
      noKey: true,
      interactive: true,
      ask,
      fetch: api.fetch,
    });
    expect(r.code).toBe(0);
    expect(ask.mock.calls[0]?.[1]).toEqual({ secret: true });
    expect(r.err).toContain("/console/api-keys");
    const file = join(dir, "config.json");
    expect(JSON.parse(await readFile(file, "utf8")).apiKey).toBe(
      "apc_live_new"
    );
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const post = api.calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({
      name: "me@laptop",
      publicKey: "ssh-ed25519 AAAAC3Nza me@laptop",
    });
    expect(
      api.calls.find((c) => c.path === "/plans")?.url.searchParams.get("sort")
    ).toBe("price");
    expect(r.out).toContain("$25.00");
    expect(r.out).toContain(
      "1x RTX 4090 at $0.948/h with its smallest disk (20 GB), compute and disk (rtx-4090-1x)"
    );
    expect(r.out).toContain("apidly up chat");
  });

  it("saves nothing when the key is refused", async () => {
    const api = fakeApi({
      "GET /me": {
        status: 401,
        body: {
          error: { code: "unauthenticated", message: "This key is not valid." },
        },
        headers: { "x-request-id": "req_401" },
      },
    });
    const r = await run(["init", "--key", "apc_bad"], {
      noKey: true,
      fetch: api.fetch,
    });
    expect(r.code).toBe(4);
    expect(r.err).toContain("nothing was saved");
    expect(r.err).toContain("req_401");
    await expect(stat(join(dir, "config.json"))).rejects.toThrow();
  });

  it("uploads the key only with --upload-ssh-key when not on a terminal, and prints JSON", async () => {
    const pub = join(dir, "k.pub");
    await writeFile(pub, "ssh-ed25519 AAAA x@y");
    const routes = {
      "GET /me": { body: ME },
      "GET /ssh-keys": { body: { keys: [], nextCursor: null } },
      "POST /ssh-keys": {
        status: 201,
        body: { key: { id: "key_3", name: "x@y" } },
      },
      "GET /plans": { body: { plans: [], nextCursor: null } },
    };
    const a = fakeApi(routes);
    const without = await run(
      ["init", "--key", "k", "--ssh-key-file", pub, "--json"],
      {
        noKey: true,
        fetch: a.fetch,
      }
    );
    expect(without.code).toBe(0);
    expect(JSON.parse(without.out).sshKey.status).toBe("not_uploaded");
    expect(a.calls.some((c) => c.method === "POST")).toBe(false);
    const b = fakeApi(routes);
    const withFlag = await run(
      [
        "init",
        "--key",
        "k",
        "--ssh-key-file",
        pub,
        "--upload-ssh-key",
        "--json",
      ],
      { noKey: true, fetch: b.fetch }
    );
    const j = JSON.parse(withFlag.out);
    expect(j.sshKey).toMatchObject({ status: "uploaded", id: "key_3" });
    expect(j.cheapestPlan).toBeNull();
  });
});

describe("apidly up", () => {
  const routes = (/** @type {any} */ over = {}) => ({
    "GET /quickstart": { body: quick },
    "GET /balance": { body: { balance: ME.balance } },
    "POST /servers": {
      status: 201,
      body: {
        deployment: { id: "dep_9", status: "active" },
        server: { ...running, status: "provisioning", connection: null },
      },
    },
    "PUT /servers/ins_9/automation": {
      body: { rules: { maxRuntimeHours: 2 } },
    },
    "GET /servers/ins_9": { body: { server: running } },
    ...over,
  });

  it("asks the API for the goal's plan with the budget and hours, and needs --yes off a terminal", async () => {
    const api = fakeApi(routes());
    const r = await run(["up", "chat", "--budget", "0.50", "--hours", "3"], {
      fetch: api.fetch,
    });
    expect(r.code).toBe(2);
    expect(r.err).toContain("Pass --yes");
    const q = api.calls.find((c) => c.path === "/quickstart");
    expect(Object.fromEntries(q?.url.searchParams ?? [])).toEqual({
      goal: "chat",
      maxHourlyUsd: "0.50",
      hours: "3",
    });
    expect(api.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("shows the plan and cost, confirms, launches, sets the automatic stop, waits and prints how to open it", async () => {
    const api = fakeApi(routes());
    const ask = vi.fn(async () => "y");
    const r = await run(["up", "chat"], {
      fetch: api.fetch,
      interactive: true,
      ask,
    });
    expect(r.code).toBe(0);
    expect(r.err).toContain("1x RTX 4090, 24 GB GPU memory (rtx-4090-1x)");
    expect(r.err).toContain("$0.964 per hour while running");
    expect(r.err).toContain("$1.93 for 2 hours");
    expect(r.err).toContain("$0.024 per hour for the disk");
    expect(ask).toHaveBeenCalledWith("Start this server? [y/N] ");
    const post = api.calls.find((c) => c.method === "POST");
    expect(post?.body).toMatchObject({
      planId: "pln_1",
      templateId: "tpl_chat",
      diskGb: 60,
      tags: ["quick-start"],
      sshKeyIds: [],
    });
    expect(api.calls.find((c) => c.method === "PUT")?.body).toEqual({
      maxRuntimeHours: 2,
    });
    expect(r.out).toContain("Server ins_9 is running.");
    expect(r.out).toContain("https://chat-ins9.gw.example");
    expect(r.out).toContain("s3cret-pass");
    expect(r.out).toContain("stops by itself after 2 hours");
  });

  it("keeps waiting while the server is running but still finishing setup (model download)", async () => {
    let polls = 0;
    const api = fakeApi(
      routes({
        "GET /servers/ins_9": () => {
          polls += 1;
          return {
            body: {
              server:
                polls < 3
                  ? {
                      ...running,
                      setupState: "finishing",
                      startProgress: {
                        stage: "finishing_setup",
                        percent: 40,
                        minutes: 5,
                        message: "Finishing setup: downloading the model (40%)",
                      },
                    }
                  : { ...running, setupState: null, startProgress: null },
            },
          };
        },
      })
    );
    const r = await run(["up", "chat", "--yes"], {
      fetch: api.fetch,
      sleep: async () => undefined,
    });
    expect(r.code).toBe(0);
    expect(polls).toBeGreaterThanOrEqual(3);
    expect(r.out).toContain("Server ins_9 is running.");
  });

  it("leaves the server running on Ctrl-C and prints the stop command", async () => {
    const api = fakeApi(
      routes({
        "GET /servers/ins_9": {
          body: {
            server: { ...running, status: "provisioning", connection: null },
          },
        },
      })
    );
    /** @type {() => void} */
    let fire = () => {};
    const r = await run(["up", "chat", "--yes"], {
      fetch: api.fetch,
      onInterrupt: (/** @type {() => void} */ cb) => {
        fire = cb;
        return () => {};
      },
      sleep: async () => {
        fire();
        await new Promise((res) => setTimeout(res, 5));
      },
    });
    expect(r.code).toBe(130);
    expect(r.err).toContain("Stopped waiting. Server ins_9 keeps starting");
    expect(r.err).toContain("apidly stop ins_9");
    expect(
      api.calls.some((c) => c.path.endsWith("/stop") || c.method === "DELETE")
    ).toBe(false);
  });

  it("starts nothing when nothing is in stock, and prints Try instead lines for a failed launch", async () => {
    const none = fakeApi(
      routes({
        "GET /quickstart": {
          body: { ...quick, status: "no_capacity", plan: null },
        },
      })
    );
    const a = await run(["up", "chat", "--yes"], { fetch: none.fetch });
    expect(a.code).toBe(1);
    expect(a.err).toContain("Nothing was started or charged");
    expect(none.calls.some((c) => c.method === "POST")).toBe(false);

    const failed = fakeApi(
      routes({
        "POST /servers": {
          status: 201,
          body: {
            deployment: {
              id: "dep_f",
              status: "failed",
              reason: "no_capacity",
              alternatives: [
                {
                  planId: "pln_2",
                  name: "RTX 3090",
                  hourlyPriceMicros: "450000",
                  withinAgreed: true,
                },
              ],
            },
          },
        },
        "GET /plans": {
          body: {
            plans: [{ ...plan, id: "pln_2", slug: "rtx-3090-1x" }],
            nextCursor: null,
          },
        },
      })
    );
    const b = await run(["up", "chat", "--yes"], { fetch: failed.fetch });
    expect(b.code).toBe(1);
    expect(b.err).toContain("nothing is charged");
    expect(b.err).toContain("Try instead:");
    expect(b.err).toContain(
      "apidly deploy --plan rtx-3090-1x --template open-webui-ollama --disk 60"
    );
  });

  it("prints JSON, validates its flags and lists the goals on a 400", async () => {
    const api = fakeApi(routes());
    const r = await run(["up", "chat", "--yes", "--json", "--no-auto-stop"], {
      fetch: api.fetch,
    });
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.server.id).toBe("ins_9");
    expect(j.autoStop).toEqual({ set: false, hours: null });
    expect(api.calls.some((c) => c.method === "PUT")).toBe(false);
    expect((await run(["up", "chat", "--budget", "lots"])).code).toBe(2);
    expect((await run(["up", "chat", "--hours", "0.1"])).code).toBe(2);
    expect((await run(["up"])).err).toContain(
      "apidly up chat|images|notebook|train|api"
    );
    const bad = fakeApi({
      "GET /quickstart": {
        status: 400,
        body: {
          error: { code: "invalid_query", message: "goal is not valid." },
        },
      },
    });
    const e = await run(["up", "pizza", "--yes"], { fetch: bad.fetch });
    expect(e.code).toBe(1);
    expect(e.err).toContain("Goals: chat, images, notebook, train, api");
  });
});

describe("apidly status", () => {
  it("shows balance and runway, servers with cost so far and auto-stop, and what needs attention", async () => {
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    const api = fakeApi({
      "GET /me": {
        body: {
          ...ME,
          balance: {
            ...ME.balance,
            balanceUsd: "3.000000",
            burnPerHourUsd: "0.964000",
            runwayHours: 3.1,
            state: "low",
          },
        },
      },
      "GET /servers": {
        body: {
          servers: [
            running,
            { ...running, id: "ins_8", status: "stopped", startedAt: null },
          ],
          nextCursor: null,
        },
      },
      "GET /servers/ins_9/billing": {
        body: { billing: { totalUsd: "0.480000" } },
      },
      "GET /servers/ins_8/billing": {
        body: { billing: { totalUsd: "2.000000" } },
      },
      "GET /servers/ins_9/automation": {
        body: { rules: { maxRuntimeHours: 2, stopAt: null } },
      },
      "GET /servers/ins_8/automation": {
        body: {
          rules: { schedule: { timezone: "UTC", windows: [] } },
          nextStopAt: null,
          nextStartAt: "2026-11-23T09:00:00.000Z",
        },
      },
      "GET /deployments": {
        body: {
          deployments: [
            {
              id: "dep_f",
              label: "chat",
              status: "failed",
              reason: "no_capacity",
              templateId: "tpl_chat",
              diskGb: 60,
              createdAt: recent,
              alternatives: [
                {
                  planId: "pln_1",
                  name: "RTX 4090",
                  hourlyPriceMicros: "940000",
                  withinAgreed: true,
                },
              ],
            },
          ],
          nextCursor: null,
        },
      },
      "GET /plans": { body: { plans: [plan], nextCursor: null } },
      "GET /templates": {
        body: {
          templates: [{ id: "tpl_chat", slug: "open-webui-ollama" }],
          nextCursor: null,
        },
      },
    });
    const r = await run(["status"], {
      fetch: api.fetch,
      env: { TZ: "America/Mexico_City" },
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("$3.00");
    expect(r.out).toContain("3.1 hours");
    expect(r.out).toContain("$0.48");
    // The reader's own zone with its offset, never unlabelled UTC.
    expect(r.out).toContain("2026-11-22 06:00 (UTC-06:00)");
    expect(
      (await run(["status"], { fetch: api.fetch, env: { TZ: "UTC" } })).out
    ).toContain("2026-11-22 12:00 (UTC)");
    // The all-in price per hour now: compute and disk while running, the disk alone while stopped.
    expect(r.out).toContain("COSTS NOW");
    expect(r.out).toContain("$0.964/h");
    // A stopped server still pays for its disk: per hour, per day and the command that ends it.
    expect(r.out).toContain(
      "ins_8 (chat) is stopped, but its disk still costs $0.024 per hour ($0.58 a day) until you destroy it. If you no longer need its files: apidly destroy ins_8"
    );
    expect(r.out).toContain("Balance is low");
    expect(r.out).toContain("Launch dep_f (chat) failed");
    expect(r.out).toContain(
      "apidly deploy --plan rtx-4090-1x --template open-webui-ollama --disk 60"
    );
    expect(
      api.calls
        .find((c) => c.path === "/deployments")
        ?.url.searchParams.get("status")
    ).toBe("failed");
    const j = JSON.parse(
      (await run(["status", "--json"], { fetch: api.fetch })).out
    );
    expect(j.servers[0]).toMatchObject({
      costSoFarUsd: "0.480000",
      autoStopAt: "2026-11-22T12:00:00.000Z",
      autoStartAt: null,
    });
    // A stopped server on a weekly schedule: when it starts again, in the reader's zone.
    expect(j.servers[1]).toMatchObject({
      autoStopAt: null,
      autoStartAt: "2026-11-23T09:00:00.000Z",
    });
    expect(r.out).toContain("AUTO-START");
    expect(r.out).toContain("2026-11-23 03:00 (UTC-06:00)");
    expect(j.attention.map((/** @type {any} */ a) => a.kind)).toEqual([
      "low_balance",
      "stopped_disk_billing",
      "launch_failed",
    ]);
  });

  it("prints a server still finishing setup with its elapsed time, and a crashed start with its charge", async () => {
    const api = fakeApi({
      "GET /me": { body: ME },
      "GET /servers": {
        body: {
          servers: [
            {
              ...running,
              setupState: "finishing",
              startProgress: {
                stage: "finishing_setup",
                percent: null,
                minutes: 10,
                elapsedMinutes: 3,
                message:
                  "Finishing setup: downloading the model, 3 of about 10 min",
              },
            },
          ],
          nextCursor: null,
        },
      },
      "GET /servers/ins_9/billing": { body: { billing: { totalUsd: "0.05" } } },
      "GET /servers/ins_9/automation": {
        body: { rules: { maxRuntimeHours: 2, stopAt: null } },
      },
      "GET /deployments": {
        body: {
          deployments: [
            {
              id: "dep_c",
              label: "tgi",
              status: "failed",
              reason: "start_crashed",
              statusMessage:
                "The app stopped while starting: its software does not support this GPU model. We closed the server when we found the error; it was charged US$0.012300 until then.",
              templateId: "tpl_chat",
              diskGb: 60,
              createdAt: new Date(Date.now() - 60_000).toISOString(),
            },
          ],
          nextCursor: null,
        },
      },
      "GET /plans": { body: { plans: [plan], nextCursor: null } },
      "GET /templates": { body: { templates: [], nextCursor: null } },
    });
    const r = await run(["status"], { fetch: api.fetch, env: { TZ: "UTC" } });
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "running, finishing setup: downloading the model, 3 of about 10 min"
    );
    expect(r.out).toContain("it was charged US$0.012300 until then.");
    expect(r.out).not.toContain(
      "Launch dep_c (tgi) failed (start_crashed). Nothing was charged."
    );
  });

  it("flags a running server without an automatic stop", async () => {
    const api = fakeApi({
      "GET /me": { body: ME },
      "GET /servers": { body: { servers: [running], nextCursor: null } },
      "GET /servers/ins_9/automation": {
        body: { rules: { maxRuntimeHours: null } },
      },
      "GET /deployments": { body: { deployments: [], nextCursor: null } },
    });
    const r = await run(["status", "--json"], { fetch: api.fetch });
    expect(JSON.parse(r.out).attention).toEqual([
      expect.objectContaining({ kind: "no_auto_stop" }),
    ]);
  });
});

describe("stop --all and destroy --all", () => {
  const old = {
    ...running,
    id: "ins_old",
    createdAt: new Date(Date.now() - 5 * 3_600_000).toISOString(),
  };
  const fresh = {
    ...running,
    id: "ins_new",
    createdAt: new Date(Date.now() - 600_000).toISOString(),
  };
  const stopped = { ...running, id: "ins_off", status: "stopped" };
  const routes = {
    "GET /servers": {
      body: { servers: [old, fresh, stopped], nextCursor: null },
    },
    "POST /servers/ins_old/stop": {
      body: { server: { ...old, status: "stopping" } },
    },
    "POST /servers/ins_new/stop": {
      body: { server: { ...fresh, status: "stopping" } },
    },
    "DELETE /servers/ins_old": {
      body: { server: { ...old, status: "destroyed" } },
    },
    "DELETE /servers/ins_new": {
      body: { server: { ...fresh, status: "destroyed" } },
    },
    "DELETE /servers/ins_off": {
      body: { server: { ...stopped, status: "destroyed" } },
    },
  };

  it("lists what stops and what keeps costing money, then asks", async () => {
    const api = fakeApi(routes);
    const ask = vi.fn(async () => "y");
    const r = await run(["stop", "--all"], {
      fetch: api.fetch,
      interactive: true,
      ask,
    });
    expect(r.code).toBe(0);
    expect(r.err).toContain("ins_old");
    expect(r.err).toContain("ins_new");
    expect(r.err).not.toContain("ins_off");
    expect(r.err).toContain(
      "disks are kept and still cost about $0.048 per hour"
    );
    expect(
      api.calls.filter((c) => c.method === "POST").map((c) => c.path)
    ).toEqual(["/servers/ins_old/stop", "/servers/ins_new/stop"]);
  });

  it("filters with --older-than and refuses off a terminal without --yes", async () => {
    const api = fakeApi(routes);
    const r = await run(
      ["stop", "--all", "--older-than", "2h", "--yes", "--json"],
      { fetch: api.fetch }
    );
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).server.id).toBe("ins_old");
    const n = await run(["destroy", "--all"], { fetch: fakeApi(routes).fetch });
    expect(n.code).toBe(2);
    expect(n.err).toContain("Pass --yes to destroy 3 servers");
    expect((await run(["stop", "ins_1", "--all"])).code).toBe(2);
    expect((await run(["stop", "ins_1", "--older-than", "2h"])).code).toBe(2);
    expect((await run(["stop", "--all", "--older-than", "soon"])).code).toBe(2);
  });

  it("destroy --all wants the number typed", async () => {
    const api = fakeApi(routes);
    const no = await run(["destroy", "--all"], {
      fetch: api.fetch,
      interactive: true,
      ask: async () => "yes",
    });
    expect(no.code).toBe(1);
    expect(api.calls.some((c) => c.method === "DELETE")).toBe(false);
    const yes = await run(["destroy", "--all"], {
      fetch: api.fetch,
      interactive: true,
      ask: async () => "3",
    });
    expect(yes.code).toBe(0);
    expect(api.calls.filter((c) => c.method === "DELETE")).toHaveLength(3);
  });
});

describe("friendly errors", () => {
  it("suggests the nearest command", async () => {
    const r = await run(["stauts"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Did you mean `apidly status`?");
    expect((await run(["deplyo"])).err).toContain("`apidly deploy`");
    expect((await run(["zzzzzzzz"])).err).toContain("apidly init");
  });

  it("prints the catalogue sentence, a next step, the help link and the request id; --debug adds the raw answer", async () => {
    const api = fakeApi({
      "GET /servers/ins_x": {
        status: 404,
        body: {
          error: {
            code: "not_found",
            message: "That server does not exist.",
            docsUrl: "https://apidly.test/docs/troubleshooting#api-error-codes",
          },
        },
        headers: { "x-request-id": "req_77" },
      },
    });
    const r = await run(["servers", "show", "ins_x"], { fetch: api.fetch });
    expect(r.code).toBe(1);
    expect(r.err).toContain("That server does not exist. (not_found)");
    expect(r.err).toContain("Next: Check the id: `apidly status`");
    expect(r.err).toContain(
      "More help: https://apidly.test/docs/troubleshooting#api-error-codes"
    );
    expect(r.err).toContain("(request id req_77)");
    expect(r.err).not.toContain("raw response");
    const d = await run(["servers", "show", "ins_x", "--debug"], {
      fetch: api.fetch,
    });
    expect(d.err).toContain("--- raw response (--debug) ---");
    expect(d.err).toContain("GET https://apidly.com/api/v1/servers/ins_x");
    expect(d.err).toContain("HTTP 404");
    expect(d.err).toContain('"docsUrl"');
    const j = await run(["servers", "show", "ins_x", "--json"], {
      fetch: api.fetch,
    });
    expect(JSON.parse(j.err).error).toMatchObject({
      code: "not_found",
      requestId: "req_77",
      nextStep: expect.stringContaining("apidly status"),
    });
  });
});

describe("helpers and completion", () => {
  it("parses ages and the next automatic stop", () => {
    expect(parseAge("2h")).toBe(7_200_000);
    expect(parseAge("30m")).toBe(1_800_000);
    expect(parseAge("1d")).toBe(86_400_000);
    expect(() => parseAge("2 weeks")).toThrow();
    const s = { startedAt: "2026-11-22T10:00:00.000Z" };
    expect(nextStop({ maxRuntimeHours: 1.5 }, s, Date.parse(s.startedAt))).toBe(
      Date.parse("2026-11-22T11:30:00.000Z")
    );
    expect(nextStop({ maxRuntimeHours: null, stopAt: null }, s, 0)).toBeNull();
  });

  it("takes the next automatic stop from the server's nextStopAt, and works it out only for an older server", () => {
    const s = { startedAt: "2026-11-22T10:00:00.000Z" };
    const now = Date.parse(s.startedAt);
    // A weekly schedule only the server can resolve: its answer wins.
    expect(
      autoStopOf(
        {
          rules: { maxRuntimeHours: null, schedule: { windows: [] } },
          nextStopAt: "2026-11-22T18:00:00.000Z",
        },
        s,
        now
      )
    ).toBe(Date.parse("2026-11-22T18:00:00.000Z"));
    // The server says nothing will stop it: not second-guessed.
    expect(
      autoStopOf({ rules: { maxRuntimeHours: 1 }, nextStopAt: null }, s, now)
    ).toBeNull();
    // An older server without the field: derived from the rules.
    expect(autoStopOf({ rules: { maxRuntimeHours: 1.5 } }, s, now)).toBe(
      Date.parse("2026-11-22T11:30:00.000Z")
    );
    expect(autoStopOf(null, s, now)).toBeNull();
  });

  it("takes the next scheduled start from the server's nextStartAt, and never guesses it", () => {
    expect(autoStartOf({ nextStartAt: "2026-11-23T09:00:00.000Z" })).toBe(
      Date.parse("2026-11-23T09:00:00.000Z")
    );
    expect(autoStartOf({ nextStartAt: null })).toBeNull();
    expect(autoStartOf({ rules: { schedule: { windows: [] } } })).toBeNull();
    expect(autoStartOf(null)).toBeNull();
  });

  it("completes the new commands and the goals", async () => {
    for (const shell of ["bash", "zsh", "fish"]) {
      const r = await run(["completion", shell]);
      expect(r.out).toContain("init");
      expect(r.out).toContain("status");
      expect(r.out).toMatch(/\bup\b/);
      expect(r.out).toContain("notebook");
      expect(r.out).toContain("older-than");
    }
  });
});

describe("first-run fixes (w48)", () => {
  const SERVERS_KEY = {
    ...ME,
    key: {
      ...ME.key,
      scope: "servers",
      permissions: ["servers.view", "servers.deploy", "servers.manage"],
    },
  };

  it("destroy refuses before asking when the key cannot delete servers", async () => {
    const api = fakeApi({
      "GET /me": { body: SERVERS_KEY },
      "GET /servers": { body: { servers: [running], nextCursor: null } },
    });
    const ask = vi.fn(async () => "1");
    const all = await run(["destroy", "--all"], {
      fetch: api.fetch,
      interactive: true,
      ask,
    });
    expect(all.code).toBe(1);
    expect(all.err).toContain("This API key cannot delete servers");
    expect(all.err).toContain('"servers.destroy"');
    const one = await run(["destroy", "ins_9"], {
      fetch: api.fetch,
      interactive: true,
      ask,
    });
    expect(one.code).toBe(1);
    expect(ask).not.toHaveBeenCalled();
    expect(api.calls.some((c) => c.method === "DELETE")).toBe(false);

    const read = fakeApi({
      "GET /me": {
        body: {
          ...ME,
          key: { ...ME.key, scope: "read", permissions: ["servers.view"] },
        },
      },
    });
    const r = await run(["destroy", "ins_9"], {
      fetch: read.fetch,
      interactive: true,
      ask,
    });
    expect(r.err).toContain(
      'it has the "read" scope and this needs "servers" or higher'
    );
  });

  it("destroy asks as before when /me lists servers.destroy", async () => {
    const api = fakeApi({
      "GET /me": {
        body: {
          ...SERVERS_KEY,
          key: {
            ...SERVERS_KEY.key,
            permissions: ["servers.view", "servers.destroy"],
          },
        },
      },
      "DELETE /servers/ins_9": {
        body: { server: { ...running, status: "destroyed" } },
      },
    });
    const r = await run(["destroy", "ins_9"], {
      fetch: api.fetch,
      interactive: true,
      ask: async () => "ins_9",
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("destroyed");
  });

  it("up keeps the automatic stop with a request our team reviews, and words the review plainly", async () => {
    const api = fakeApi({
      "GET /quickstart": { body: quick },
      "GET /balance": { body: { balance: ME.balance } },
      "POST /servers": {
        status: 202,
        body: {
          deployment: { id: "dep_r", status: "pending_approval" },
          server: null,
          automation: { saved: true, rules: { maxRuntimeHours: 2 } },
        },
      },
    });
    const r = await run(["up", "chat", "--yes"], { fetch: api.fetch });
    expect(r.code).toBe(0);
    expect(api.calls.find((c) => c.method === "POST")?.body.automation).toEqual(
      {
        maxRuntimeHours: 2,
      }
    );
    expect(api.calls.some((c) => c.method === "PUT")).toBe(false);
    expect(r.out).toContain("is being reviewed before the server starts");
    expect(r.out).toContain("up to one business day");
    expect(r.out).toContain("Automatic stop: saved with the request");
    expect(r.out).not.toContain("owner or admin");
    expect(r.out).not.toContain("SERVER_ID");
    const j = JSON.parse(
      (await run(["up", "chat", "--yes", "--json"], { fetch: api.fetch })).out
    );
    expect(j.autoStop).toEqual({ set: true, hours: 2 });
  });

  it("up without a goal offers a numbered menu on a terminal, and the examples elsewhere", async () => {
    const api = fakeApi({
      "GET /quickstart": ({ url }) =>
        url.searchParams.get("goal")
          ? { body: { ...quick, goal: url.searchParams.get("goal") } }
          : {
              body: {
                goal: null,
                status: "choose_goal",
                goals: ["chat", "images"],
                goalOptions: [
                  {
                    id: "chat",
                    title: "Chat with an AI model",
                    status: "ok",
                    fromHourlyUsd: "0.167360",
                  },
                  {
                    id: "images",
                    title: "Generate images",
                    status: "no_capacity",
                    fromHourlyUsd: null,
                  },
                ],
              },
            },
      "GET /balance": { body: { balance: ME.balance } },
    });
    const asked = /** @type {string[]} */ ([]);
    const r = await run(["up"], {
      fetch: api.fetch,
      interactive: true,
      ask: async (/** @type {string} */ q) => {
        asked.push(q);
        return q.startsWith("Pick") ? "1" : "n";
      },
    });
    expect(r.err).toContain("1) chat");
    expect(r.err).toContain(
      "Chat with an AI model  from $0.1674 per running hour, disk included"
    );
    expect(r.err).toContain("nothing available right now");
    expect(asked[0]).toBe("Pick 1-2 or a name: ");
    expect(
      api.calls
        .filter((c) => c.path === "/quickstart")[1]
        ?.url.searchParams.get("goal")
    ).toBe("chat");
    const pipe = await run(["up"], { fetch: api.fetch });
    expect(pipe.code).toBe(2);
    expect(pipe.err).toContain("apidly up chat --hours 2");
  });

  it("status shows nothing billed for a provisioning server, and what it will cost once running", async () => {
    const api = fakeApi({
      "GET /me": { body: ME },
      "GET /servers": {
        body: {
          servers: [
            {
              ...running,
              id: "ins_7",
              status: "provisioning",
              startedAt: null,
              connection: null,
            },
          ],
          nextCursor: null,
        },
      },
      "GET /servers/ins_7/billing": {
        body: { billing: { totalUsd: "0.000000" } },
      },
      "GET /deployments": { body: { deployments: [], nextCursor: null } },
    });
    const r = await run(["status"], { fetch: api.fetch });
    expect(r.code).toBe(0);
    expect(r.out).toContain("nothing yet, $0.964/h once running");
    expect(r.out).not.toContain("$0.024/h");
    expect(r.out).not.toContain("its disk still costs");
    const j = JSON.parse(
      (await run(["status", "--json"], { fetch: api.fetch })).out
    );
    expect(j.servers[0]).toMatchObject({
      hourlyNowUsd: "0.000000",
      onceRunningUsd: "0.964000",
    });
  });

  it("status says what a low balance means when nothing runs, and money reads in cents", async () => {
    const api = fakeApi({
      "GET /me": {
        body: {
          ...ME,
          balance: {
            ...ME.balance,
            balanceUsd: "2.971494",
            burnPerHourUsd: "0.000000",
            runwayHours: null,
            state: "low",
          },
        },
      },
      "GET /servers": { body: { servers: [], nextCursor: null } },
      "GET /deployments": { body: { deployments: [], nextCursor: null } },
    });
    const r = await run(["status"], { fetch: api.fetch });
    expect(r.out).toContain("Balance:      $2.97");
    expect(r.out).not.toContain("n/a (nothing running) left");
    expect(r.out).toContain(
      "Balance is low ($2.97). Nothing is costing money right now"
    );
  });
});
