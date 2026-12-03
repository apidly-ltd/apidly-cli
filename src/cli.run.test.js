import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { forHours } from "./commands-run.js";

/** A fake API: "METHOD /path" (under /api/v1) -> answer. @param {Record<string, { status?: number, body?: unknown }>} routes */
function fakeApi(routes) {
  /** @type {{ method: string, path: string, body: any }[]} */
  const calls = [];
  const fn = vi.fn(async (/** @type {any} */ url, /** @type {any} */ init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const path = u.pathname.replace("/api/v1", "");
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const a = routes[`${method} ${path}`];
    if (!a) {
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: "no route" } }),
        { status: 404 }
      );
    }
    return new Response(JSON.stringify(a.body ?? {}), {
      status: a.status ?? 200,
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
  dir = await mkdtemp(join(tmpdir(), "apidly-run-"));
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
    env: { APIDLY_CONFIG_DIR: dir, HOME: dir, APIDLY_API_KEY: "apc_live_test" },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const plan = {
  id: "pln_1",
  slug: "rtx-3090-1x",
  name: "RTX 3090",
  gpuModel: "RTX 3090",
  gpuCount: 1,
  vramGb: 24,
  hourlyPriceUsd: "0.280000",
  availability: "available",
};
const ok = {
  input: "Qwen/Qwen2.5-7B-Instruct",
  status: "ok",
  model: {
    id: "Qwen/Qwen2.5-7B-Instruct",
    source: "hub",
    kind: "chat",
    format: "safetensors",
    parametersB: 7.62,
    precision: "BF16",
    gated: false,
    license: { name: "Apache 2.0", url: "https://example.test/license" },
    maxContext: 32_768,
    curated: true,
    page: "https://huggingface.co/Qwen/Qwen2.5-7B-Instruct",
  },
  unsupportedReason: null,
  compat: "ok",
  estimate: {
    gpuMemoryGb: 19,
    modelMemoryGb: 18.8,
    weightsGb: 14.2,
    kvCacheGb: 0.4,
    overheadGb: 1.5,
    contextTokens: 8192,
    kvFromLayers: true,
    diskGb: 40,
    downloadGb: 14.2,
    readyMinutes: 15,
  },
  template: { id: "tpl_vllm", slug: "vllm-openai", name: "vLLM" },
  useTemplate: null,
  launch: {
    templateId: "tpl_vllm",
    diskGb: 40,
    env: { MODEL: "Qwen/Qwen2.5-7B-Instruct", MAX_MODEL_LEN: "8192" },
    label: "qwen2-5-7b-instruct",
  },
  plan,
  hourlyMicros: "296000",
  hourlyUsd: "0.296000",
  reason: { code: "fits" },
  budget: null,
  faster: null,
  multiGpu: false,
  alternatives: [],
  access: { gated: false, secretName: null, tokenVariable: "HF_TOKEN" },
  usage: {
    api: "chat",
    port: 8000,
    auth: { kind: "generated", variable: "VLLM_API_KEY" },
    curl: "curl http://SERVER_ADDRESS/v1/chat/completions",
    python: "from openai import OpenAI",
  },
};
const server = { id: "ins_1", label: "q", status: "running", connection: null };
const routes = (/** @type {any} */ resolved = ok) => ({
  "POST /models/resolve": { body: resolved },
  "POST /servers": {
    status: 201,
    body: {
      deployment: { id: "dep_1", status: "active" },
      server: { ...server, status: "provisioning" },
      automation: { saved: true },
    },
  },
  "GET /servers/ins_1": { body: { server } },
});

describe("apidly run", () => {
  it("needs a model name", async () => {
    const r = await run(["run"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Name a model");
  });

  it("off a terminal it shows nothing started without --yes", async () => {
    const api = fakeApi(routes());
    const r = await run(["run", "Qwen/Qwen2.5-7B-Instruct"], {
      fetch: api.fetch,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Pass --yes");
    expect(api.calls.some((c) => c.path === "/servers")).toBe(false);
  });

  it("resolves, then starts the ordinary request with the template, disk, variables and automatic stop", async () => {
    const api = fakeApi(routes());
    const r = await run(
      ["run", "Qwen/Qwen2.5-7B-Instruct", "--budget", "0.50", "--yes"],
      { fetch: api.fetch }
    );
    expect(r.code).toBe(0);
    expect(api.calls[0]?.body).toEqual({
      model: "Qwen/Qwen2.5-7B-Instruct",
      maxHourlyUsd: "0.50",
    });
    const deploy = api.calls.find(
      (c) => c.method === "POST" && c.path === "/servers"
    );
    expect(deploy?.body).toMatchObject({
      planId: "pln_1",
      templateId: "tpl_vllm",
      diskGb: 40,
      env: { MODEL: "Qwen/Qwen2.5-7B-Instruct", MAX_MODEL_LEN: "8192" },
      tags: ["quick-start"],
      automation: { maxRuntimeHours: 2 },
    });
    expect(r.err).toContain("about 19 GB needed (an estimate");
    expect(r.err).toContain("Apache 2.0");
    expect(r.out).toContain("is running Qwen/Qwen2.5-7B-Instruct");
    expect(r.out).toContain("SERVER_ADDRESS");
    expect(r.out).toContain(
      "API_KEY: the server writes it to /workspace/credentials.txt"
    );
    expect(r.out).not.toContain("any text");
  });

  it("a gated model without a stored token: how to add one, nothing started", async () => {
    const api = fakeApi(
      routes({
        ...ok,
        status: "needs_token",
        launch: null,
        plan: null,
        access: { gated: true, secretName: null, tokenVariable: "HF_TOKEN" },
      })
    );
    const r = await run(["run", "meta-llama/Llama-3.1-8B-Instruct", "--yes"], {
      fetch: api.fetch,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("apidly secrets set HF_TOKEN");
    expect(api.calls.some((c) => c.path === "/servers")).toBe(false);
  });

  it("no capacity: the alternatives as commands", async () => {
    const api = fakeApi(
      routes({
        ...ok,
        status: "no_capacity",
        launch: null,
        plan: null,
        alternatives: [
          {
            kind: "quantization",
            model: "Qwen/Qwen2.5-72B-Instruct-AWQ",
            gpuMemoryGb: 50,
            hourlyMicros: "1400000",
            hourlyUsd: "1.400000",
          },
        ],
      })
    );
    const r = await run(["run", "Qwen/Qwen2.5-72B-Instruct", "--yes"], {
      fetch: api.fetch,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("apidly run Qwen/Qwen2.5-72B-Instruct-AWQ");
    expect(r.err).toContain("fewer bits");
  });

  it("switched off: says so and points to the other ways", async () => {
    const api = fakeApi({
      "POST /models/resolve": {
        status: 404,
        body: {
          error: {
            code: "feature_unavailable",
            message: "Run a model is not available.",
          },
        },
      },
    });
    const r = await run(["run", "llama3.2:3b", "--yes"], { fetch: api.fetch });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("apidly up api");
  });

  it("prices hours exactly", () => {
    expect(forHours("0.296000", 2)).toBe("0.592000");
    expect(forHours("0.296000", 0.25)).toBe("0.074000");
  });
});
