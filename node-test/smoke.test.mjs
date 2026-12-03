// Runtime smoke test on plain `node --test`, so it runs on the oldest Node in `engines` (vitest needs a newer one).
// Spawns the real `apidly` bin with the running Node against a local stub API and a throwaway config directory.
// Run: node --test node-test/smoke.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/apidly.js", import.meta.url));
const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
);
const KEY = "apidly_smoke_key";
const configDir = mkdtempSync(join(tmpdir(), "apidly-cli-smoke-"));
const seen = [];
let base = "";

const server = createServer((req, res) => {
  seen.push({
    method: req.method,
    url: req.url,
    auth: req.headers.authorization,
  });
  res.setHeader("content-type", "application/json");
  const path = new URL(req.url, "http://x").pathname;
  if (path === "/api/v1/balance") {
    res.end(
      JSON.stringify({
        balance: { balanceUsd: "12.50", burnRateUsdPerHour: "0.00" },
      })
    );
  } else if (path === "/api/v1/servers") {
    res.end(JSON.stringify({ servers: [], nextCursor: null }));
  } else {
    res.statusCode = 404;
    res.setHeader("x-request-id", "req_smoke");
    res.end(
      JSON.stringify({
        error: { code: "not_found", message: "No such server." },
      })
    );
  }
});

/** @returns {Promise<{ code: number, stdout: string, stderr: string }>} */
function apidly(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [bin, ...args],
      {
        env: {
          PATH: process.env.PATH,
          APIDLY_API_KEY: KEY,
          APIDLY_API_URL: base,
          APIDLY_CONFIG_DIR: configDir,
          NO_COLOR: "1",
        },
        timeout: 30_000,
      },
      (err, stdout, stderr) =>
        resolve({
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout,
          stderr,
        })
    );
  });
}

before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  rmSync(configDir, { recursive: true, force: true });
});

describe(`apidly CLI on Node ${process.version}`, () => {
  it("prints its version", async () => {
    const r = await apidly(["--version"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), pkg.version);
  });

  it("prints help", async () => {
    const r = await apidly(["--help"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Global options:/);
    assert.match(r.stdout, /\bservers\b/);
  });

  it("reads the balance and lists servers as JSON from the API", async () => {
    const b = await apidly(["balance", "--json"]);
    assert.equal(b.code, 0, b.stderr);
    assert.match(b.stdout, /12\.5/);
    const s = await apidly(["servers", "list", "--json"]);
    assert.equal(s.code, 0, s.stderr);
    JSON.parse(s.stdout);
    const api = seen.filter((x) => x.url.startsWith("/api/v1/"));
    assert.ok(api.some((x) => x.url.startsWith("/api/v1/balance")));
    assert.ok(api.some((x) => x.url.startsWith("/api/v1/servers")));
    assert.ok(api.every((x) => x.auth === `Bearer ${KEY}`));
  });

  it("exits 1 on an API error and 2 on an unknown command", async () => {
    const nf = await apidly(["servers", "show", "srv_missing"]);
    assert.equal(nf.code, 1);
    assert.match(nf.stderr + nf.stdout, /No such server/);
    const bad = await apidly(["no-such-command"]);
    assert.equal(bad.code, 2);
  });

  it("leaves quietly, with no stack trace, when the reader closes the pipe", async () => {
    const r = await new Promise((resolve) =>
      execFile(
        "sh",
        ["-c", 'node "$0" doctor --offline | true', bin],
        { env: { ...process.env, APIDLY_API_KEY: KEY, HOME: configDir } },
        (_e, stdout, stderr) => resolve({ stdout, stderr })
      )
    );
    assert.doesNotMatch(r.stderr, /EPIPE|node:events|at /);
  });
});
