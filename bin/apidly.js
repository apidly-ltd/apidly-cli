#!/usr/bin/env node
import { main } from "../src/cli.js";
import { applyEnvProxy } from "../src/proxy.js";

// `apidly servers | head`: the reader closed the pipe. That is not an error, so leave quietly instead of a stack trace.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (/** @type {NodeJS.ErrnoException} */ e) => {
    if (e.code === "EPIPE") {
      process.exit(0);
    }
    throw e;
  });
}

// HTTPS_PROXY / HTTP_PROXY / NO_PROXY: Node's fetch ignores them unless told to.
const proxied = await applyEnvProxy();
process.exitCode = proxied ?? (await main(process.argv.slice(2)));
