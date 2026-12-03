import { parseArgs } from "node:util";
import { describe, expect, it } from "vitest";
import { commandHelp, findCommand, GLOBAL_OPTIONS, rootHelp } from "./cli.js";
import { commands } from "./commands.js";
import { EXAMPLES } from "./examples.js";

/** Words of one example line, the way a shell splits them (quotes kept together), without its comment. @param {string} line */
function words(line) {
  const out = [];
  let cur = "";
  let quote = "";
  let started = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) {
        quote = "";
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (ch === " ") {
      if (started) {
        out.push(cur);
      }
      cur = "";
      started = false;
    } else if (ch === "#" && !started) {
      break;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) {
    out.push(cur);
  }
  // `printf ... | apidly ...`, `source <(apidly ...)` and `apidly ... > FILE` are shell around the command.
  const at = out.findIndex((w) => w === "apidly" || w === "<(apidly");
  const cmd = out.slice(at + 1);
  const redirect = cmd.indexOf(">");
  const args = redirect === -1 ? cmd : cmd.slice(0, redirect);
  return {
    found: at !== -1,
    args: args.map((w) => w.replace(/\)$/, "")),
  };
}

describe("help examples", () => {
  const visible = commands.filter((c) => !c.hidden);

  it("gives every visible command at least one example in its --help", () => {
    for (const c of visible) {
      expect(EXAMPLES[c.name]?.length ?? 0, c.name).toBeGreaterThan(0);
      expect(commandHelp(c)).toContain("Examples:");
      for (const e of EXAMPLES[c.name] ?? []) {
        expect(commandHelp(c)).toContain(e);
      }
    }
  });

  it("names only commands that exist", () => {
    const names = new Set(commands.map((c) => c.name));
    for (const name of Object.keys(EXAMPLES)) {
      expect(names.has(name), name).toBe(true);
    }
  });

  it("types every example the way the parser accepts it, for the command it is listed under", () => {
    for (const c of visible) {
      for (const e of EXAMPLES[c.name] ?? []) {
        const { found, args } = words(e);
        expect(found, e).toBe(true);
        const [name, ...rest] = args;
        const hit = findCommand(String(name), rest);
        expect(hit?.cmd.name, e).toBe(c.name);
        expect(
          () =>
            parseArgs({
              args: /** @type {any} */ (hit).rest,
              options: { ...GLOBAL_OPTIONS, ...(c.options ?? {}) },
              allowPositionals: true,
              strict: true,
            }),
          e
        ).not.toThrow();
      }
    }
  });

  it("documents the exit codes in the root help", () => {
    const help = rootHelp();
    expect(help).toContain("Exit codes:");
    for (const code of ["0", "1", "2", "3", "130"]) {
      expect(help).toMatch(new RegExp(`^ {2}${code} +\\S`, "m"));
    }
  });
});
