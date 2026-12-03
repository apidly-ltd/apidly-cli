import { spawn } from "node:child_process";
import http from "node:http";

/**
 * The proxy the environment names for API calls (HTTPS_PROXY first, as the API is https), or "".
 * @param {Record<string, string | undefined>} env
 */
export function proxyFromEnv(env) {
  return (
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    ""
  ).trim();
}

/**
 * Whether this Node.js reads NODE_USE_ENV_PROXY at start-up (24 and 22.21 or newer).
 * @param {string} version like "v22.21.0"
 */
export function nodeReadsEnvProxy(version) {
  const [major = 0, minor = 0] = version
    .replace(/^v/, "")
    .split(".")
    .map((n) => Number.parseInt(n, 10));
  return major >= 24 || (major === 22 && minor >= 21);
}

/**
 * How to send the CLI's requests through the proxy in HTTPS_PROXY / HTTP_PROXY (NO_PROXY is honoured by Node.js
 * itself). Node's fetch ignores those variables unless told to:
 * - "none": no proxy is set, or Node.js already uses it (NODE_USE_ENV_PROXY=1 or --use-env-proxy);
 * - "set": turn it on in this process (`http.setGlobalProxyFromEnv`, Node.js 25.4 and newer);
 * - "respawn": run the CLI again with NODE_USE_ENV_PROXY=1 (Node.js 22.21 and 24 read it only at start-up);
 * - "unsupported": this Node.js cannot use a proxy for fetch.
 * @param {Record<string, string | undefined>} env
 * @param {{ version: string, execArgv: string[], canSet: boolean }} node
 * @returns {"none" | "set" | "respawn" | "unsupported"}
 */
export function proxyPlan(env, node) {
  if (!proxyFromEnv(env)) {
    return "none";
  }
  if (
    env.NODE_USE_ENV_PROXY === "1" ||
    node.execArgv.includes("--use-env-proxy")
  ) {
    return "none";
  }
  if (node.canSet) {
    return "set";
  }
  return nodeReadsEnvProxy(node.version) ? "respawn" : "unsupported";
}

/**
 * Make fetch honour HTTPS_PROXY / HTTP_PROXY / NO_PROXY. Returns an exit code when the CLI ran in a child process
 * (the caller exits with it), otherwise null and the caller runs the CLI itself.
 * @returns {Promise<number | null>}
 */
export async function applyEnvProxy() {
  const setter = /** @type {any} */ (http).setGlobalProxyFromEnv;
  const plan = proxyPlan(process.env, {
    version: process.version,
    execArgv: process.execArgv,
    canSet: typeof setter === "function",
  });
  if (plan === "set") {
    setter.call(http, process.env);
    return null;
  }
  if (plan === "unsupported") {
    process.stderr.write(
      `Warning: a proxy is set (HTTPS_PROXY / HTTP_PROXY), but Node.js ${process.version} cannot send the CLI's requests through it. Use Node.js 22.21, 24 or newer.\n`
    );
    return null;
  }
  if (plan === "none") {
    return null;
  }
  // Ctrl-C reaches the child too (same process group); this process only waits for its exit code.
  const noop = () => undefined;
  process.on("SIGINT", noop);
  process.on("SIGTERM", noop);
  return await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [...process.execArgv, ...process.argv.slice(1)],
      { stdio: "inherit", env: { ...process.env, NODE_USE_ENV_PROXY: "1" } }
    );
    child.on("error", () => resolve(1));
    child.on("close", (code, signal) =>
      resolve(code ?? (signal === "SIGINT" ? 130 : 1))
    );
  });
}
