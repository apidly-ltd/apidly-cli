import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";

/* `apidly deploy --vm`: a full virtual machine (kind "vm", SSH only, on demand). */

/** @param {Record<string, any>} routes */
function stub(routes) {
  const calls = /** @type {{ method: string, body: any }[]} */ ([]);
  const fn = vi.fn(async (url, init) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    calls.push({
      method,
      body: init?.body ? JSON.parse(init.body) : undefined,
    });
    const r = routes[`${method} ${u.pathname.replace("/api/v1", "")}`];
    if (!r) {
      return new Response(JSON.stringify({ error: { code: "not_found" } }), {
        status: 404,
      });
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
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-vm-"));
});

/** @param {string[]} argv @param {any} deps */
async function run(argv, deps) {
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

const routes = {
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
      templates: [
        {
          id: "tpl_vm",
          slug: "ubuntu-22-04-vm",
          name: "Ubuntu VM",
          launchMode: "ssh",
          kind: "vm",
          defaultDiskGb: 80,
        },
        {
          id: "tpl_c",
          slug: "ubuntu-cuda",
          name: "Ubuntu CUDA",
          launchMode: "ssh",
          kind: "container",
          defaultDiskGb: 60,
        },
      ],
    },
  },
  "GET /organization/defaults": { body: { defaults: null } },
  "POST /servers": { body: { dryRun: true, quote: { blockers: [] } } },
};

describe("deploy --vm", () => {
  it("defaults the template to the virtual machine one and sends kind vm", async () => {
    const s = stub(routes);
    const r = await run(
      [
        "deploy",
        "--plan",
        "p",
        "--vm",
        "--ssh-key",
        "key_1",
        "--dry-run",
        "--json",
      ],
      { fetch: s.fn }
    );
    expect(r.code).toBe(0);
    const post = s.calls.find((c) => c.method === "POST");
    expect(post?.body).toMatchObject({
      templateId: "tpl_vm",
      kind: "vm",
      diskGb: 80,
    });
    expect(post?.body.pricing).toBeUndefined();
  });

  it("a virtual machine template alone also sends kind vm", async () => {
    const s = stub(routes);
    await run(
      [
        "deploy",
        "--plan",
        "p",
        "--template",
        "ubuntu-22-04-vm",
        "--ssh-key",
        "k",
        "--dry-run",
        "--json",
      ],
      { fetch: s.fn }
    );
    expect(s.calls.find((c) => c.method === "POST")?.body.kind).toBe("vm");
  });

  it("refuses --vm with a container template, and --interruptible with a VM", async () => {
    const s = stub(routes);
    const a = await run(
      [
        "deploy",
        "--plan",
        "p",
        "--vm",
        "--template",
        "ubuntu-cuda",
        "--ssh-key",
        "k",
        "--dry-run",
      ],
      { fetch: s.fn }
    );
    expect(a.code).toBe(2);
    expect(a.err).toContain("container");
    const b = await run(
      [
        "deploy",
        "--plan",
        "p",
        "--vm",
        "--interruptible",
        "--ssh-key",
        "k",
        "--dry-run",
      ],
      { fetch: s.fn }
    );
    expect(b.code).toBe(2);
    expect(s.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("a launch file with kind vm acts as --vm", async () => {
    const file = join(dir, "vm.json");
    await writeFile(
      file,
      JSON.stringify({ planId: "pln_1", templateId: "tpl_vm", kind: "vm" })
    );
    const s = stub(routes);
    const r = await run(
      ["deploy", "-f", file, "--ssh-key", "k", "--dry-run", "--json"],
      { fetch: s.fn }
    );
    expect(r.code).toBe(0);
    expect(s.calls.find((c) => c.method === "POST")?.body.kind).toBe("vm");
  });
});
