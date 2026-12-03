/**
 * A small, strict YAML reader for `apidly.yaml` (no dependencies: the CLI ships without any).
 *
 * It reads a deliberately small part of YAML 1.2 and REFUSES everything else with the line number, so a file can never be
 * read differently from what it looks like:
 *   - block mappings (`key: value`, `key:` + an indented block) and block sequences (`- value`, `- key: value`);
 *   - plain, 'single-quoted' and "double-quoted" scalars, typed by the YAML 1.2 core rules (null, ~, true, false, decimal
 *     integers and decimals; `yes`, `no`, `on`, `off` and `0x10` stay text);
 *   - one-line flow lists of scalars (`[a, "b", 3]`), and the empty `[]` and `{}`;
 *   - `#` comments, one leading `---`.
 * Refused: tabs in indentation, anchors and aliases (`&a`, `*a`), tags (`!x`), merge keys (`<<`), block scalars (`|`, `>`),
 * flow mappings with content, multi-line plain scalars, several documents, directives and duplicate keys.
 *
 * A JSON document (a file that starts with `{`) is read with JSON.parse instead.
 */

/** A problem in the file, with its 1-based line (0 when unknown). */
export class DocumentError extends Error {
  /** @param {string} message @param {number} line */
  constructor(message, line) {
    super(message);
    this.name = "DocumentError";
    this.line = line;
  }
}

/** @typedef {{ no: number, indent: number, text: string }} Line */

/**
 * The text of a line without its comment. A `#` starts a comment at the start of the text or after a space or tab,
 * outside quotes.
 * @param {string} s @param {number} no
 */
function stripComment(s, no) {
  /** @type {string | null} */
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === '"') {
      if (c === "\\") {
        i++;
      } else if (c === '"') {
        quote = null;
      }
    } else if (quote === "'") {
      if (c === "'") {
        if (s[i + 1] === "'") {
          i++;
        } else {
          quote = null;
        }
      }
    } else if (
      c === "#" &&
      (i === 0 || s[i - 1] === " " || s[i - 1] === "\t")
    ) {
      return s.slice(0, i).trimEnd();
    } else if (
      (c === '"' || c === "'") &&
      (i === 0 || /[\s[,:-]/.test(/** @type {string} */ (s[i - 1])))
    ) {
      quote = c;
    }
  }
  if (quote) {
    throw new DocumentError(
      `a ${quote === '"' ? "double" : "single"} quote is not closed on this line`,
      no
    );
  }
  return s.trimEnd();
}

/** @param {string} text @returns {Line[]} */
function toLines(text) {
  const raw = text.replace(/^﻿/, "").split("\n");
  /** @type {Line[]} */
  const lines = [];
  let started = false;
  raw.forEach((r, i) => {
    const no = i + 1;
    const s = r.endsWith("\r") ? r.slice(0, -1) : r;
    const lead = /^[ \t]*/.exec(s)?.[0] ?? "";
    const rest = s.slice(lead.length);
    if (rest === "" || rest.startsWith("#")) {
      return;
    }
    if (lead.includes("\t")) {
      throw new DocumentError("indent with spaces, not tabs", no);
    }
    if (lead === "" && /^---(\s|$)/.test(rest)) {
      if (started) {
        throw new DocumentError(
          "only one document per file: remove this `---` and what follows, or put it in another file",
          no
        );
      }
      started = true;
      if (stripComment(rest.slice(3), no).trim() !== "") {
        throw new DocumentError("put nothing after `---` on its line", no);
      }
      return;
    }
    if (lead === "" && /^\.\.\.(\s|$)/.test(rest)) {
      throw new DocumentError(
        "`...` (end of document) is not supported here; remove it",
        no
      );
    }
    if (lead === "" && rest.startsWith("%")) {
      throw new DocumentError(
        "YAML directives (`%YAML`, `%TAG`) are not supported here; remove the line",
        no
      );
    }
    started = true;
    const body = stripComment(rest, no);
    if (body !== "") {
      lines.push({ no, indent: lead.length, text: body });
    }
  });
  return lines;
}

const DOUBLE_ESCAPES = /** @type {Record<string, string>} */ ({
  '"': '"',
  "\\": "\\",
  "/": "/",
  n: "\n",
  t: "\t",
  r: "\r",
  b: "\b",
  f: "\f",
  0: "\0",
});

/**
 * A quoted scalar at the start of `s`. Returns the value and the rest of the text after the closing quote.
 * @param {string} s @param {number} no @returns {{ value: string, rest: string }}
 */
function readQuoted(s, no) {
  const q = s[0];
  let out = "";
  for (let i = 1; i < s.length; i++) {
    const c = /** @type {string} */ (s[i]);
    if (q === "'") {
      if (c === "'") {
        if (s[i + 1] === "'") {
          out += "'";
          i++;
          continue;
        }
        return { value: out, rest: s.slice(i + 1) };
      }
      out += c;
      continue;
    }
    if (c === '"') {
      return { value: out, rest: s.slice(i + 1) };
    }
    if (c === "\\") {
      const e = s[i + 1] ?? "";
      if (e === "u") {
        const hex = s.slice(i + 2, i + 6);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) {
          throw new DocumentError(
            "`\\u` needs four hex digits, like \\u00e9",
            no
          );
        }
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 5;
        continue;
      }
      const v = DOUBLE_ESCAPES[e];
      if (v === undefined) {
        throw new DocumentError(
          `"\\${e}" is not an escape this file understands (use \\n, \\t, \\", \\\\ or \\uXXXX)`,
          no
        );
      }
      out += v;
      i++;
      continue;
    }
    out += c;
  }
  throw new DocumentError(
    "a quote is not closed on this line (a value cannot continue on the next line)",
    no
  );
}

const INT = /^[-+]?\d+$/;
const FLOAT = /^[-+]?(?:\.\d+|\d+(?:\.\d*)?)(?:[eE][-+]?\d+)?$/;

/** A plain scalar typed by the YAML 1.2 core rules. @param {string} s @param {number} no */
function plainScalar(s, no) {
  const c = s[0];
  if (c === "&" || c === "*") {
    throw new DocumentError(
      `anchors and aliases (${c}name) are not supported here; repeat the value instead`,
      no
    );
  }
  if (c === "!") {
    throw new DocumentError(
      "type tags (!name) are not supported here; remove the tag",
      no
    );
  }
  if (c === "|" || c === ">") {
    throw new DocumentError(
      `block text (${c}) is not supported here; write the value on one line in double quotes, with \\n for line breaks`,
      no
    );
  }
  if (c === "@" || c === "`") {
    throw new DocumentError(
      `a value cannot start with ${c} unless it is quoted: write "${s}"`,
      no
    );
  }
  if (c === "{" || c === "[") {
    throw new DocumentError(
      `put "${s}" in quotes, or write the list or mapping in block style`,
      no
    );
  }
  if (/^-(\s|$)/.test(s) || /^\?(\s|$)/.test(s)) {
    throw new DocumentError(
      "a list item cannot start on the same line as a key; put it on the next line, indented",
      no
    );
  }
  if (/:(\s|$)/.test(s)) {
    throw new DocumentError(
      `put the value in quotes: it contains ": " (${JSON.stringify(s)})`,
      no
    );
  }
  if (s === "~" || s === "null" || s === "Null" || s === "NULL") {
    return null;
  }
  if (s === "true" || s === "True" || s === "TRUE") {
    return true;
  }
  if (s === "false" || s === "False" || s === "FALSE") {
    return false;
  }
  if (INT.test(s) || FLOAT.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || (INT.test(s) && !Number.isSafeInteger(n))) {
      throw new DocumentError(
        `${s} is too large a number; put it in quotes if it is text`,
        no
      );
    }
    return n;
  }
  return s;
}

/** Split a flow list's inside on commas outside quotes. @param {string} s @param {number} no */
function splitFlow(s, no) {
  /** @type {string[]} */
  const parts = [];
  let cur = "";
  /** @type {string | null} */
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = /** @type {string} */ (s[i]);
    if (quote) {
      cur += c;
      if (quote === '"' && c === "\\") {
        cur += s[i + 1] ?? "";
        i++;
      } else if (c === quote) {
        if (quote === "'" && s[i + 1] === "'") {
          cur += "'";
          i++;
        } else {
          quote = null;
        }
      }
    } else if (c === ",") {
      parts.push(cur.trim());
      cur = "";
    } else {
      if ((c === '"' || c === "'") && cur.trim() === "") {
        quote = c;
      }
      if (c === "[" || c === "]" || c === "{" || c === "}") {
        throw new DocumentError(
          "lists inside lists are not supported in one-line lists; use block style",
          no
        );
      }
      cur += c;
    }
  }
  parts.push(cur.trim());
  if (parts.some((p) => p === "")) {
    throw new DocumentError(
      "an empty item in a one-line list (two commas, or a comma at the end)",
      no
    );
  }
  return parts;
}

/** A value written on the same line as its key or dash. @param {string} s @param {number} no @returns {unknown} */
function inlineValue(s, no) {
  if (s[0] === '"' || s[0] === "'") {
    const { value, rest } = readQuoted(s, no);
    if (rest.trim() !== "") {
      throw new DocumentError(
        `unexpected text after the closing quote: ${rest.trim()}`,
        no
      );
    }
    return value;
  }
  if (s[0] === "[") {
    if (!s.endsWith("]")) {
      throw new DocumentError(
        "a one-line list must end with ] on the same line",
        no
      );
    }
    const inner = s.slice(1, -1).trim();
    if (inner === "") {
      return [];
    }
    return splitFlow(inner, no).map((p) => {
      if (p[0] === '"' || p[0] === "'") {
        const { value, rest } = readQuoted(p, no);
        if (rest.trim() !== "") {
          throw new DocumentError(
            `unexpected text after the closing quote: ${rest.trim()}`,
            no
          );
        }
        return value;
      }
      return plainScalar(p, no);
    });
  }
  if (s[0] === "{") {
    if (s.replace(/\s/g, "") === "{}") {
      return {};
    }
    throw new DocumentError(
      "one-line mappings ({ a: 1 }) are not supported here; write one key per line",
      no
    );
  }
  return plainScalar(s, no);
}

/** The key of a `key: value` line, or null when the text is not one. @param {string} s @param {number} no */
function splitKey(s, no) {
  if (s[0] === '"' || s[0] === "'") {
    const { value, rest } = readQuoted(s, no);
    const m = /^\s*:(?:\s+(.*)|$)/.exec(rest);
    if (!m) {
      return null;
    }
    return { key: value, rest: (m[1] ?? "").trim() };
  }
  const m = /^([^\s:#][^:]*?)\s*:(?:\s+(.*)|$)/.exec(s);
  if (!m) {
    return null;
  }
  const key = /** @type {string} */ (m[1]);
  if (key === "<<") {
    throw new DocumentError(
      "merge keys (<<) are not supported here; repeat the keys instead",
      no
    );
  }
  if (/^[&*!|>@`{[?-]/.test(key) && !/^-[^\s]/.test(key)) {
    throw new DocumentError(
      `"${key}" is not a key this file understands; put it in quotes if it is one`,
      no
    );
  }
  return { key, rest: (m[2] ?? "").trim() };
}

const isItem = (/** @type {string} */ t) => t === "-" || t.startsWith("- ");

/**
 * Parse the subset. Returns the value and the line of every path (`servers[0].disk_gb`); the root is "".
 * @param {string} text
 * @returns {{ value: unknown, lines: Map<string, number> }}
 */
export function parseYaml(text) {
  const lines = toLines(text);
  /** @type {Map<string, number>} */
  const where = new Map();
  let pos = 0;

  /** @param {string} path @param {string} key */
  const join = (path, key) => (path === "" ? key : `${path}.${key}`);

  /** @param {number} indent @param {string} path @returns {unknown} */
  function block(indent, path) {
    const line = /** @type {Line} */ (lines[pos]);
    return isItem(line.text) ? sequence(indent, path) : mapping(indent, path);
  }

  /** The block under a `key:` or `-` line that has nothing after it. @param {number} parent @param {string} path @param {boolean} allowSameIndentList */
  function nested(parent, path, allowSameIndentList) {
    const next = lines[pos];
    if (!next) {
      return null;
    }
    if (next.indent > parent) {
      return block(next.indent, path);
    }
    if (allowSameIndentList && next.indent === parent && isItem(next.text)) {
      return sequence(parent, path);
    }
    return null;
  }

  /** @param {number} indent */
  function noDeeper(indent) {
    const next = lines[pos];
    if (next && next.indent > indent) {
      throw new DocumentError(
        "unexpected indentation: a value cannot continue on the next line (put it in quotes on one line), or the line above needs a key",
        next.no
      );
    }
  }

  /** @param {number} indent @param {string} path */
  function mapping(indent, path) {
    /** @type {Record<string, unknown>} */
    const out = {};
    while (pos < lines.length) {
      const line = /** @type {Line} */ (lines[pos]);
      if (line.indent < indent) {
        break;
      }
      if (line.indent > indent) {
        throw new DocumentError("unexpected indentation", line.no);
      }
      if (isItem(line.text)) {
        throw new DocumentError(
          "a list item where a key was expected; check the indentation",
          line.no
        );
      }
      const kv = splitKey(line.text, line.no);
      if (!kv) {
        throw new DocumentError(
          `expected "key: value", found ${JSON.stringify(line.text)}`,
          line.no
        );
      }
      if (Object.hasOwn(out, kv.key)) {
        throw new DocumentError(
          `"${kv.key}" appears twice in the same block`,
          line.no
        );
      }
      const p = join(path, kv.key);
      where.set(p, line.no);
      pos++;
      if (kv.rest === "") {
        out[kv.key] = nested(indent, p, true);
      } else {
        out[kv.key] = inlineValue(kv.rest, line.no);
        noDeeper(indent);
      }
    }
    return out;
  }

  /** @param {number} indent @param {string} path */
  function sequence(indent, path) {
    /** @type {unknown[]} */
    const out = [];
    while (pos < lines.length) {
      const line = /** @type {Line} */ (lines[pos]);
      if (line.indent < indent) {
        break;
      }
      if (line.indent > indent) {
        throw new DocumentError("unexpected indentation", line.no);
      }
      if (!isItem(line.text)) {
        break;
      }
      const p = `${path}[${out.length}]`;
      where.set(p, line.no);
      const after = line.text.slice(1);
      const rest = after.trimStart();
      if (rest === "") {
        pos++;
        out.push(nested(indent, p, false));
        continue;
      }
      const col = indent + 1 + (after.length - rest.length);
      // `- key: value` and `- - x`: the rest of the line starts a block at its own column.
      if (isItem(rest) || splitKey(rest, line.no)) {
        lines[pos] = { no: line.no, indent: col, text: rest };
        out.push(block(col, p));
        continue;
      }
      pos++;
      out.push(inlineValue(rest, line.no));
      noDeeper(indent);
    }
    return out;
  }

  if (lines.length === 0) {
    return { value: null, lines: where };
  }
  const first = /** @type {Line} */ (lines[0]);
  where.set("", first.no);
  let value;
  if (
    lines.length === 1 &&
    !isItem(first.text) &&
    !splitKey(first.text, first.no)
  ) {
    value = inlineValue(first.text, first.no);
    pos = 1;
  } else {
    value = block(first.indent, "");
  }
  if (pos < lines.length) {
    const extra = /** @type {Line} */ (lines[pos]);
    throw new DocumentError(
      "unexpected text; check the indentation of this line",
      extra.no
    );
  }
  return { value, lines: where };
}

/**
 * Read an `apidly.yaml` (or `.json`) document. JSON when the text starts with `{` (after spaces and a BOM).
 * @param {string} text
 * @returns {{ value: unknown, lines: Map<string, number>, format: "yaml" | "json" }}
 */
export function parseDocument(text) {
  const t = text.replace(/^﻿/, "");
  if (/^\s*\{/.test(t)) {
    try {
      return { value: JSON.parse(t), lines: new Map(), format: "json" };
    } catch (e) {
      const msg = /** @type {Error} */ (e).message;
      const at = /position (\d+)/.exec(msg);
      const line = at ? t.slice(0, Number(at[1])).split("\n").length : 0;
      throw new DocumentError(`not valid JSON: ${msg}`, line);
    }
  }
  return { ...parseYaml(t), format: "yaml" };
}
