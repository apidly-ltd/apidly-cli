import { chmod, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  commandHelp,
  main,
  nearestCommand,
  nearestName,
  withOptionHint,
  withSubcommandHint,
} from "./cli.js";
import { commands } from "./commands.js";
import { loadConfig, saveConfig } from "./config.js";
import { fitWidths, renderTable } from "./format.js";
import { nodeReadsEnvProxy, proxyFromEnv, proxyPlan } from "./proxy.js";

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
    ...deps,
    env: {
      APIDLY_CONFIG_DIR: dir,
      APIDLY_API_KEY: "apc_live_test",
      ...(deps.env ?? {}),
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A fetch answering every call with one status and body. @param {number} status @param {unknown} body */
const answer = (status, body) =>
  /** @type {typeof fetch} */ (
    /** @type {unknown} */ (
      async () => new Response(JSON.stringify(body), { status })
    )
  );

describe("a flag without its value", () => {
  it("ends the parser's sentence before pointing at --help", async () => {
    const r = await run(["deploy", "--plan"]);
    expect(r.code).toBe(2);
    expect(r.err).toBe(
      "Error: Option '--plan <value>' argument missing. Run `apidly deploy --help`."
    );
  });
});

describe("did you mean", () => {
  it("names the closest option of the command for a mistyped flag, also as JSON", async () => {
    const res = await run(["servers", "--stauts", "running"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain(
      "Unknown option '--stauts'. Did you mean --status?"
    );
    const json = await run(["servers", "--jsno", "--json"]);
    expect(json.code).toBe(2);
    expect(json.out).toBe("");
    const e = JSON.parse(json.err).error;
    expect(e.code).toBe("usage");
    expect(e.message).toContain("Did you mean --json?");
    expect(withOptionHint("Unknown option '--zzzzzz'.", { json: {} })).toBe(
      "Unknown option '--zzzzzz'."
    );
  });

  it("maps words from other tools to the command that does it, and keeps short typos strict", () => {
    expect(nearestCommand("delete")).toBe("destroy");
    expect(nearestCommand("create")).toBe("deploy");
    expect(nearestCommand("ls")).toBe("servers");
    expect(nearestCommand("sever")).toBe("servers");
    expect(nearestCommand("stauts")).toBe("status");
    expect(nearestCommand("xq")).toBeNull();
    // Two edits in a four-letter word is a different word, not a typo.
    expect(nearestName("lsit", ["wait", "show"])).toBeNull();
    expect(nearestName("show", ["show"])).toBeNull();
  });

  it("does not suggest a different word for a short typo", async () => {
    expect(nearestName("bogus", ["logs", "list"])).toBeNull();
    expect(nearestName("lgos", ["logs"])).toBe("logs");
    expect(nearestName("stauts", ["status"])).toBe("status");
    const res = await run(["servers", "bogus"]);
    expect(res.code).toBe(2);
    expect(res.err).not.toContain("Did you mean");
  });

  it("shows the root help for global options without a command", async () => {
    for (const argv of [["--api-url", "https://x.test"], ["--debug"]]) {
      const res = await run(argv);
      expect(res.code).toBe(2);
      expect(res.out).toContain("Usage:");
      expect(res.err).not.toContain("Unknown command");
    }
    const json = await run(["--json"]);
    expect(json.code).toBe(2);
    expect(json.out).toBe("");
    expect(JSON.parse(json.err).error.code).toBe("usage");
    expect(json.err).not.toContain("Unknown command");
  });

  it("says a global option needs its value, or does not exist, instead of calling it an unknown command", async () => {
    for (const argv of [["--api-url"], ["--profile"], ["-o"]]) {
      const res = await run(argv);
      expect(res.code).toBe(2);
      expect(res.err).toContain(`Option '${argv[0]}' needs a value`);
      expect(res.err).not.toContain("Unknown command");
    }
    const unknown = await run(["--jsno", "servers"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("Unknown option '--jsno'");
    const json = await run(["-x", "--json"]);
    expect(JSON.parse(json.err).error.message).toContain("Unknown option '-x'");
  });

  it("prints the version as JSON when asked", async () => {
    const plain = await run(["--version"]);
    const json = await run(["--version", "--json"]);
    expect(JSON.parse(json.out)).toEqual({ version: plain.out });
    expect(JSON.parse((await run(["-v", "-o", "json"])).out)).toEqual({
      version: plain.out,
    });
    expect(JSON.parse((await run(["--json", "--version"])).out).version).toBe(
      plain.out
    );
  });

  it("names the closest subcommand or shortcut of a group", async () => {
    const res = await run(["servers", "delete", "ins_1"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain(
      'Unknown servers command "delete". Did you mean `apidly servers rm`? Run `apidly servers --help`.'
    );
    expect(
      withSubcommandHint('Unknown volumes command "delete". Run x.')
    ).toContain("`apidly volumes rm`");
    expect(
      withSubcommandHint('Unknown webhooks command "rotate-secrt". Run x.')
    ).toContain("`apidly webhooks rotate-secret`");
    expect(withSubcommandHint('Unknown nosuch command "x". Run x.')).toBe(
      'Unknown nosuch command "x". Run x.'
    );
  });
});

describe("destructive commands without a terminal", () => {
  it("refuse with a usage error (exit 2) and name --yes, in text and JSON", async () => {
    for (const argv of [
      ["destroy", "ins_1"],
      ["servers", "destroy", "ins_1"],
    ]) {
      const res = await run(argv);
      expect(res.code).toBe(2);
      expect(res.err).toContain("Pass --yes");
    }
    const json = await run(["destroy", "ins_1", "--json"]);
    expect(json.code).toBe(2);
    expect(JSON.parse(json.err).error.message).toContain("--yes");
  });
});

describe("colour and escape codes", () => {
  it("prints none to a pipe, with or without NO_COLOR", async () => {
    for (const env of [{}, { NO_COLOR: "1" }]) {
      for (const argv of [
        ["--help"],
        ["servers", "--help"],
        ["completion", "bash"],
      ]) {
        const res = await run(argv, { env });
        expect(res.out + res.err).not.toMatch(/\u001b/);
      }
    }
  });
});

describe("help text", () => {
  it("starts every option description in one column, the global options included", () => {
    for (const c of commands.filter((x) => !x.hidden)) {
      const lines = commandHelp(c).split("\n");
      const start = lines.indexOf("Options:") + 1;
      const end = lines.findIndex((l, i) => i > start && l === "");
      const opts = lines.slice(start, end === -1 ? undefined : end);
      const columns = new Set(
        opts.map((l) => /^\s*\S.*?\S {2,}(?=\S)/.exec(l)?.[0].length)
      );
      expect([c.name, columns.size]).toEqual([c.name, 1]);
    }
  });
});

describe("tables", () => {
  const headers = ["ID", "LABEL", "NOTE"];
  const rows = [
    ["ins_01JABCDEFGHJKMNPQRSTVWXYZ0", "a".repeat(40), "b".repeat(60)],
  ];

  it("keeps every character when there is no width to fit (piped output)", () => {
    const text = renderTable(headers, rows, { maxWidth: 0 });
    expect(text).toContain("b".repeat(60));
    expect(fitWidths(headers, rows, 0)).toEqual([30, 40, 60]);
  });

  it("shortens the widest text columns to fit a terminal, never the id column", () => {
    const text = renderTable(headers, rows, { maxWidth: 80 });
    for (const line of text.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
    expect(text).toContain("ins_01JABCDEFGHJKMNPQRSTVWXYZ0");
    expect(text).toContain("…");
  });

  it("stops at the narrowest readable width instead of cutting everything", () => {
    const widths = fitWidths(headers, rows, 20);
    expect(widths).toEqual([30, 12, 12]);
  });
});

describe("proxy", () => {
  const node26 = { version: "v26.1.0", execArgv: [], canSet: true };
  it("reads HTTPS_PROXY first, then the lower-case and HTTP_ forms", () => {
    expect(proxyFromEnv({})).toBe("");
    expect(proxyFromEnv({ http_proxy: "http://p:1" })).toBe("http://p:1");
    expect(
      proxyFromEnv({ HTTPS_PROXY: "http://a:1", HTTP_PROXY: "http://b:1" })
    ).toBe("http://a:1");
  });

  it("turns the proxy on in-process, by restart on older Node.js, or warns", () => {
    expect(proxyPlan({}, node26)).toBe("none");
    expect(proxyPlan({ HTTPS_PROXY: "http://p:3128" }, node26)).toBe("set");
    expect(
      proxyPlan(
        { HTTPS_PROXY: "http://p:3128", NODE_USE_ENV_PROXY: "1" },
        node26
      )
    ).toBe("none");
    expect(
      proxyPlan(
        { https_proxy: "http://p:3128" },
        { version: "v24.3.0", execArgv: [], canSet: false }
      )
    ).toBe("respawn");
    expect(
      proxyPlan(
        { HTTPS_PROXY: "http://p:3128" },
        { version: "v24.3.0", execArgv: ["--use-env-proxy"], canSet: false }
      )
    ).toBe("none");
    expect(
      proxyPlan(
        { HTTPS_PROXY: "http://p:3128" },
        { version: "v20.18.0", execArgv: [], canSet: false }
      )
    ).toBe("unsupported");
    expect(nodeReadsEnvProxy("v22.21.0")).toBe(true);
    expect(nodeReadsEnvProxy("v22.20.0")).toBe(false);
  });
});

describe("login", () => {
  it("says how to give a key when stdin is not a terminal", async () => {
    const res = await run(["login"], {
      env: { APIDLY_API_KEY: "" },
      readStdin: async () => "",
    });
    expect(res.code).toBe(1);
    expect(res.err).toContain(
      "pipe the key on stdin, pass --key KEY or set APIDLY_API_KEY"
    );
    expect(res.err).toContain("/console/api-keys");
  });

  it("points at the console before asking, and hides nothing it then saves", async () => {
    /** @type {string[]} */ const asked = [];
    const res = await run(["login"], {
      env: { APIDLY_API_KEY: "" },
      interactive: true,
      ask: async (/** @type {string} */ q) => {
        asked.push(q);
        return "apc_live_good";
      },
      fetch: answer(200, { org: { id: "org_1", name: "Acme", slug: "acme" } }),
    });
    expect(res.code).toBe(0);
    expect(res.err).toContain(
      '/console/api-keys (API keys, then "Create key")'
    );
    expect(asked).toEqual(["Paste your API key (input hidden): "]);
    expect((await loadConfig({ APIDLY_CONFIG_DIR: dir })).apiKey).toBe(
      "apc_live_good"
    );
  });

  it("explains a refused key without sending the reader back to login, exits 4 and saves nothing", async () => {
    const refused = answer(401, {
      error: { code: "unauthenticated", message: "Bad key." },
    });
    const res = await run(["login", "--key", "apc_live_wrong"], {
      env: { APIDLY_API_KEY: "" },
      fetch: refused,
    });
    expect(res.code).toBe(4);
    expect(res.err).toContain(
      "refused this key (HTTP 401), so nothing was saved"
    );
    expect(res.err).not.toContain("apidly login");
    expect(await loadConfig({ APIDLY_CONFIG_DIR: dir })).toEqual({});
    const json = await run(["login", "--key", "apc_live_wrong", "--json"], {
      env: { APIDLY_API_KEY: "" },
      fetch: refused,
    });
    expect(json.code).toBe(4);
    expect(json.out).toBe("");
    expect(JSON.parse(json.err).error).toMatchObject({
      code: "unauthenticated",
      status: 401,
    });
  });
});

describe("config file", () => {
  it.skipIf(process.platform === "win32")(
    "is mode 600 after saving, also when it was readable by others before",
    async () => {
      const env = { APIDLY_CONFIG_DIR: dir };
      const file = join(dir, "config.json");
      await writeFile(file, "{}\n");
      await chmod(file, 0o644);
      await saveConfig({ apiKey: "apc_live_x" }, env);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      const fresh = join(dir, "fresh");
      await saveConfig({ apiKey: "apc_live_x" }, { APIDLY_CONFIG_DIR: fresh });
      expect((await stat(join(fresh, "config.json"))).mode & 0o777).toBe(0o600);
      expect((await stat(fresh)).mode & 0o777).toBe(0o700);
    }
  );

  it("--quiet hides the more-results hint on stderr, keeps results, and is a known global option", async () => {
    const page = answer(200, {
      templates: [{ slug: "t", name: "T", category: "c" }],
      nextCursor: "cur_9",
    });
    const loud = await run(["templates", "--limit", "1"], { fetch: page });
    const quiet = await run(["templates", "--limit", "1", "--quiet"], {
      fetch: page,
    });
    expect(loud.err).toContain("cur_9");
    expect(quiet.code).toBe(0);
    expect(quiet.err).toBe("");
    expect(quiet.out).toBe(loud.out);
    expect((await run(["--help"])).out).toContain("--quiet");
  });
});
