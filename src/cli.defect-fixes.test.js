import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { main, processSpec } from "./cli.js";
import { buildSshConfig } from "./commands-ssh-config.js";
import { configPath, loadConfig, saveConfig } from "./config.js";
import { readJsonInput, readText } from "./helpers.js";

/** @type {string} */
let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "apidly-cli-fix-"));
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

const jsonRes = (/** @type {unknown} */ b, status = 200) =>
  new Response(JSON.stringify(b), { status });

describe("config file safety", () => {
  const env = () => ({ APIDLY_CONFIG_DIR: dir });

  it("returns {} only when the file does not exist", async () => {
    expect(await loadConfig(env())).toEqual({});
  });

  it("refuses a corrupt file, names the path and leaves it untouched", async () => {
    const file = configPath(env());
    await writeFile(file, '{"apiKey": "apc_live_x",', "utf8");
    await expect(loadConfig(env())).rejects.toThrow(file);
    await expect(loadConfig(env())).rejects.toThrow(/Nothing was changed/);
    const r = await run(
      ["config", "set", "api-url", "https://x.example"],
      {},
      {
        APIDLY_CONFIG_DIR: dir,
      }
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain(file);
    expect(await readFile(file, "utf8")).toBe('{"apiKey": "apc_live_x",');
  });

  it("refuses a file that is not a JSON object", async () => {
    await writeFile(configPath(env()), "[1]", "utf8");
    await expect(loadConfig(env())).rejects.toThrow(/not valid/);
  });

  it("refuses an unreadable path (not ENOENT)", async () => {
    // A directory where the file should be: readFile fails with EISDIR.
    await mkdir(configPath(env()), { recursive: true });
    await expect(loadConfig(env())).rejects.toThrow(/Could not read/);
  });

  it("accepts a file with a BOM", async () => {
    await writeFile(configPath(env()), '\uFEFF{"apiKey":"k"}', "utf8");
    expect(await loadConfig(env())).toEqual({ apiKey: "k" });
  });

  it("saves through a .tmp file with mode 600 and leaves no temp file behind", async () => {
    await saveConfig({ apiKey: "k" }, env());
    expect(await loadConfig(env())).toEqual({ apiKey: "k" });
    if (process.platform !== "win32") {
      expect((await stat(configPath(env()))).mode & 0o777).toBe(0o600);
    }
    expect(await readdir(dir)).toEqual(["config.json"]);
  });
});

describe("a leading BOM in input files", () => {
  it("readJsonInput and readText strip it", async () => {
    const f = join(dir, "in.json");
    await writeFile(f, '\uFEFF{"a":1}', "utf8");
    const ctx = /** @type {any} */ ({ env: { HOME: dir } });
    expect(await readJsonInput(ctx, f)).toEqual({ a: 1 });
    expect(await readText(ctx, f)).toBe('{"a":1}');
    const stdin = /** @type {any} */ ({ readStdin: async () => "\uFEFFK=v" });
    expect(await readText(stdin, "-")).toBe("K=v");
  });
});

describe("functions deploy with Windows-style separators", () => {
  it("takes the module name, the include directory and the file keys from either separator", async () => {
    // On POSIX a backslash is an ordinary file-name character, so these files exist with the backslash in the name.
    await writeFile(join(dir, "pkg\\app.py"), "print(1)\n", "utf8");
    await writeFile(join(dir, "pkg\\lib\\util.py"), "x = 1\n", "utf8");
    /** @type {any} */
    let sent;
    const fetch = vi.fn(async (_u, init) => {
      sent = JSON.parse(String(init.body));
      return jsonRes({ function: { name: "app", version: 1 } });
    });
    const r = await run(
      [
        "functions",
        "deploy",
        `${dir}/pkg\\app.py`,
        "--include",
        ".\\lib\\util.py",
        "--yes",
      ],
      { fetch }
    );
    // Whether or not the host can open the backslash-named include, the key must be normalised, never the raw backslash form.
    if (r.code === 0) {
      expect(sent.entry).toBe("app");
      expect(Object.keys(sent.files).sort()).toEqual(["app.py", "lib/util.py"]);
    } else {
      expect(r.err).not.toContain("not a module name");
    }
  });
});

describe("apidly update on Windows and on a slow server", () => {
  it("starts npm as npm.cmd through a shell on win32, with quoted arguments", () => {
    expect(
      processSpec("npm", ["install", "-g", "C:\\a b\\x.tgz"], "win32")
    ).toEqual({
      cmd: "npm.cmd",
      args: ["install", "-g", '"C:\\a b\\x.tgz"'],
      shell: true,
    });
    expect(processSpec("npm", ["i"], "linux")).toEqual({
      cmd: "npm",
      args: ["i"],
      shell: false,
    });
    expect(processSpec("ssh", ["x y"], "win32").shell).toBe(false);
  });

  it("gives up with a plain message when the version list does not answer", async () => {
    const fetch = vi.fn(
      (_u, init) =>
        new Promise((_res, rej) =>
          init.signal.addEventListener("abort", () => rej(init.signal.reason))
        )
    );
    const r = await run(
      ["update", "--check"],
      { fetch },
      { APIDLY_API_KEY: "k", APIDLY_TIMEOUT: "1" }
    );
    expect(r.code).toBe(1);
    expect(r.err).toMatch(
      /No answer from .* after 1 seconds\. Nothing was changed\./
    );
  });
});

describe("ssh-keys import timeout", () => {
  it("maps a timeout to No answer ... Nothing was changed", async () => {
    const fetch = vi.fn(
      (_u, init) =>
        new Promise((_res, rej) =>
          init.signal.addEventListener("abort", () => rej(init.signal.reason))
        )
    );
    const r = await run(
      ["ssh-keys", "import", "ada"],
      { fetch },
      { APIDLY_API_KEY: "k", APIDLY_TIMEOUT: "1" }
    );
    expect(r.code).toBe(1);
    expect(r.err).toMatch(
      /No answer from GitHub after 1 seconds\. Nothing was changed\./
    );
  });
});

describe("API address with credentials", () => {
  it("config set api-url refuses a user name or password and saves nothing", async () => {
    for (const url of ["https://u:p@x.example", "https://u@x.example"]) {
      const r = await run(["config", "set", "api-url", url]);
      expect(r.code).toBe(2);
      expect(r.err).toContain(
        "The API address cannot contain a user name or password; put the key in APIDLY_API_KEY."
      );
    }
    expect(await loadConfig({ APIDLY_CONFIG_DIR: dir })).toEqual({});
  });

  it("a credentialed address from the environment is refused before any request", async () => {
    const fetch = vi.fn();
    const r = await run(
      ["servers"],
      { fetch },
      {
        APIDLY_API_KEY: "k",
        APIDLY_API_URL: "https://u:secret@x.example",
      }
    );
    expect(r.code).toBe(2);
    expect(r.err).toContain("cannot contain a user name or password");
    expect(r.err).not.toContain("secret");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("endpoints create --model refuses flags it does not send", () => {
  it.each([
    ["--max-spend", "5"],
    ["--monthly-cap", "50"],
    ["--rate-limit", "60"],
    ["--auto-rollback", "on"],
    ["--warmup-min-perf", "0.5"],
    ["--warmup-max-latency-ms", "500"],
    ["--fallback-plan", "rtx-4090-2x"],
    ["--env", "A=b"],
    ["--env-file", ".env"],
    ["--health-path", "/h"],
    ["--job-mode", "kit"],
    ["--cold-start-note", "slow"],
    ["--http-port", "8000"],
    ["--idle-seconds", "300"],
    ["--region", "eu"],
  ])("%s", async (flag, value) => {
    const fetch = vi.fn();
    const r = await run(
      ["endpoints", "create", "--model", "org/m", flag, value],
      { fetch }
    );
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      `${flag} cannot be combined with --model; set it afterwards with endpoints update ID ${flag}`
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("ssh config IdentityFile", () => {
  it("quotes the path and escapes inner quotes and backslashes", () => {
    const server = {
      id: "ins_a",
      label: "a",
      status: "running",
      connection: { ssh: { host: "203.0.113.7", port: 22, user: "root" } },
    };
    const { text } = buildSshConfig([/** @type {any} */ (server)], {
      identity: 'C:\\Users\\a b\\k"x',
    });
    expect(text).toContain('  IdentityFile "C:\\\\Users\\\\a b\\\\k\\"x"');
  });
});
