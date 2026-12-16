import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareVersions,
  SAFE_FILE,
  shownOrigin,
  versionParts,
} from "./commands-doctor.js";
import { CLI_VERSION } from "./constants.js";
import { CliError, ExitStatus, UsageError } from "./errors.js";
import { renderKv } from "./format.js";
import {
  confirm,
  emit,
  noExtra,
  requestTimeoutMs,
  timeoutError,
} from "./helpers.js";

/*
 * `apidly update`: check for a newer CLI and install it. Everything comes from the API address the CLI already uses
 * (`/downloads/latest.json` and the package next to it), never from a third party. The package is installed only when its
 * SHA-256 matches the one `latest.json` lists, through `npm install -g` of the verified local file.
 */

/** Largest package accepted (the CLI is well under 1 MB). */
export const MAX_PACKAGE_BYTES = 20 * 1024 * 1024;

/** @typedef {import("./helpers.js").Command} Command */
/** @typedef {import("./helpers.js").Ctx} Ctx */

/** Lets an abort of the shared signal escape a `.catch(() => null)` on a body read. @param {unknown} e */
function rethrowAbort(e) {
  const name = /** @type {{ name?: string }} */ (e)?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    throw e;
  }
  return null;
}

/**
 * The newest CLI the site lists, or a CliError that says why it cannot be read.
 * @param {Ctx} ctx
 * @returns {Promise<{ version: string, name: string, sha256: string, size: number | null }>}
 */
export async function latestCli(ctx) {
  const site = shownOrigin(ctx.apiUrl) ?? "the API address";
  let res;
  let latest = null;
  try {
    res = await ctx.fetch(new URL("/downloads/latest.json", ctx.apiUrl), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(requestTimeoutMs(ctx.env)),
    });
    latest = res.ok ? await res.json().catch(rethrowAbort) : null;
  } catch (e) {
    throw (
      timeoutError(e, site, ctx.env) ??
      new CliError(
        `Could not reach ${site} to look for a newer version; you run ${CLI_VERSION}.`
      )
    );
  }
  const want = versionParts(latest?.version);
  const file = Array.isArray(latest?.files)
    ? latest.files.find((/** @type {any} */ f) => f?.kind === "cli")
    : null;
  const fileVersion = versionParts(file?.version ?? latest?.version);
  if (
    !(want && fileVersion) ||
    compareVersions(want, fileVersion) !== 0 ||
    typeof file?.name !== "string" ||
    !SAFE_FILE.test(file.name) ||
    !/^[0-9a-f]{64}$/.test(String(file?.sha256 ?? ""))
  ) {
    throw new CliError(
      `Could not read the latest version from ${site}/downloads/latest.json (HTTP ${res.status}); you run ${CLI_VERSION}.`
    );
  }
  return {
    version: want.join("."),
    name: file.name,
    sha256: String(file.sha256),
    size: Number.isSafeInteger(file.size) ? file.size : null,
  };
}

/** @returns {Command} */
export function updateCommand() {
  return {
    name: "update",
    aliases: ["upgrade"],
    summary: "Check for a newer CLI and install it (checksum verified)",
    usage: [
      "apidly update [--yes]",
      "apidly update --check   (exit 3 when a newer version is out)",
      "apidly update --print   (print the commands instead of running them)",
    ],
    anonymous: true,
    options: {
      check: {
        type: "boolean",
        description: "Only say whether a newer version is out (exit 3 if so)",
      },
      print: {
        type: "boolean",
        description: "Print the download and install commands, run nothing",
      },
      yes: { type: "boolean", short: "y", description: "Do not ask" },
    },
    async run(ctx, { values, positionals }) {
      noExtra(positionals, 0);
      if (values.check && values.print) {
        throw new UsageError("Use --check or --print, not both.");
      }
      const latest = await latestCli(ctx);
      const have = versionParts(CLI_VERSION) ?? [0, 0, 0];
      const want = /** @type {number[]} */ (versionParts(latest.version));
      const newer = compareVersions(have, want) < 0;
      const site = shownOrigin(ctx.apiUrl) ?? "";
      const url = `${site}/downloads/${latest.name}`;
      const base = {
        current: CLI_VERSION,
        latest: latest.version,
        updateAvailable: newer,
      };
      if (values.check || !newer) {
        emit(ctx, base, () =>
          newer
            ? `You run ${CLI_VERSION}; ${latest.version} is out. Install it with \`apidly update\`.`
            : `You run ${CLI_VERSION}, the latest version.`
        );
        if (newer && values.check) {
          throw new ExitStatus(3);
        }
        return;
      }
      if (values.print) {
        const lines = [
          `curl -fsSLO ${url}`,
          `echo "${latest.sha256}  ${latest.name}" | shasum -a 256 -c -`,
          `npm install -g ./${latest.name}`,
        ];
        return emit(ctx, { ...base, commands: lines }, () => lines.join("\n"));
      }
      await confirm(
        ctx,
        values,
        `Install apidly ${latest.version} (you run ${CLI_VERSION}) with npm install -g?`
      );
      let bytes;
      try {
        const res = await ctx.fetch(
          new URL(`/downloads/${latest.name}`, ctx.apiUrl),
          { signal: AbortSignal.timeout(requestTimeoutMs(ctx.env)) }
        );
        if (!res.ok) {
          throw new CliError(
            `Downloading ${url} answered HTTP ${res.status}. Nothing was changed.`
          );
        }
        bytes = Buffer.from(await res.arrayBuffer());
      } catch (e) {
        if (e instanceof CliError) {
          throw e;
        }
        throw (
          timeoutError(e, site, ctx.env) ??
          new CliError(`Could not download ${url}. Nothing was changed.`)
        );
      }
      if (bytes.length > MAX_PACKAGE_BYTES) {
        throw new CliError(
          `The download is larger than expected (${bytes.length} bytes). Nothing was changed.`
        );
      }
      const sum = createHash("sha256").update(bytes).digest("hex");
      if (sum !== latest.sha256) {
        throw new CliError(
          `The download does not match the published checksum (got ${sum}, want ${latest.sha256}). Nothing was installed.`
        );
      }
      const dir = await mkdtemp(join(tmpdir(), "apidly-update-"));
      const file = join(dir, latest.name);
      try {
        await writeFile(file, bytes, { mode: 0o600 });
        const code = await ctx.runProcess("npm", ["install", "-g", file]);
        if (code !== 0) {
          throw new CliError(
            `npm install -g exited with ${code}; you still run ${CLI_VERSION}. If it was a permission error, run \`apidly update --print\` and run those commands with the rights your global npm folder needs.`
          );
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      emit(ctx, { ...base, installed: latest.version, sha256: sum }, () =>
        renderKv([
          ["Installed", latest.version],
          ["Was", CLI_VERSION],
          ["SHA-256", `${sum} (matches ${site}/downloads/latest.json)`],
        ])
      );
    },
  };
}
