/** A cell that is an id (`ins_01J...`, `vol_ab12`): never shortened, it is what the next command needs. */
const ID_CELL = /^[a-z]{2,8}_[A-Za-z0-9_-]+$|^-$/;
/** The narrowest a shortened column gets. */
const MIN_COLUMN = 12;

/**
 * Column widths that fit `maxWidth`: the widest text columns give up characters first, never below MIN_COLUMN or their
 * header, and the first column and columns of ids are never shortened. Without a limit (output that is not a
 * terminal) the natural widths.
 * @param {string[]} headers @param {string[][]} cells @param {number} maxWidth 0 for no limit
 */
export function fitWidths(headers, cells, maxWidth) {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...cells.map((r) => (r[i] ?? "").length))
  );
  if (!(maxWidth > 0)) {
    return widths;
  }
  const floor = headers.map((h, i) =>
    i === 0 || cells.every((r) => ID_CELL.test(r[i] ?? "-"))
      ? (widths[i] ?? 0)
      : Math.min(widths[i] ?? 0, Math.max(MIN_COLUMN, h.length))
  );
  const total = () =>
    widths.reduce((a, b) => a + b, 0) + 2 * (widths.length - 1);
  while (total() > maxWidth) {
    let pick = -1;
    for (let i = 0; i < widths.length; i++) {
      const room = (widths[i] ?? 0) - (floor[i] ?? 0);
      if (room > 0 && (pick === -1 || (widths[i] ?? 0) > (widths[pick] ?? 0))) {
        pick = i;
      }
    }
    if (pick === -1) {
      break;
    }
    widths[pick] = (widths[pick] ?? 0) - 1;
  }
  return widths;
}

/** The terminal's width when stdout is one (a table there is fitted to it), else 0: piped output is never cut. */
const terminalColumns = () =>
  process.stdout.isTTY ? (process.stdout.columns ?? 0) : 0;

/**
 * Render rows as an aligned text table. On a terminal, long text cells are shortened with "…" so a row fits the
 * window; piped output (and `--json` / `-o yaml`) keeps every character.
 * @param {string[]} headers
 * @param {(string | number | null | undefined)[][]} rows
 * @param {{ maxWidth?: number }} [opts] the width to fit (default: the terminal's, none when not a terminal)
 */
export function renderTable(headers, rows, opts = {}) {
  const cells = rows.map((r) =>
    r.map((c) => (c === null || c === undefined || c === "" ? "-" : String(c)))
  );
  const widths = fitWidths(headers, cells, opts.maxWidth ?? terminalColumns());
  const cut = (/** @type {string} */ c, /** @type {number} */ w) =>
    c.length > w ? `${c.slice(0, Math.max(0, w - 1))}…` : c;
  const line = (/** @type {string[]} */ r) =>
    r
      .map((c, i) => cut(c, widths[i] ?? 0).padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  return [
    line(headers),
    line(widths.map((w) => "-".repeat(w))),
    ...cells.map(line),
  ].join("\n");
}

/**
 * A decimal dollar amount (string with up to six places, or a number) to integer micros, or null. No float arithmetic
 * for strings; digits past the sixth place are cut.
 * @param {string | number | null | undefined} usd
 * @returns {bigint | null}
 */
export function toMicros(usd) {
  if (usd === null || usd === undefined || usd === "") {
    return null;
  }
  const text = typeof usd === "number" ? usd.toFixed(6) : String(usd).trim();
  const m = /^(-)?(\d*)(?:\.(\d*))?$/.exec(text);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) {
    return null;
  }
  const micros = BigInt(
    `${m[2] || "0"}${(m[3] ?? "").slice(0, 6).padEnd(6, "0")}`
  );
  return m[1] ? -micros : micros;
}

/** Integer division toward negative infinity (the console's balance rule). @param {bigint} v @param {bigint} d */
const floorDiv = (v, d) => {
  const q = v / d;
  return v % d !== 0n && v < 0n ? q - 1n : q;
};

/** Integer division toward positive infinity (prices and estimates). @param {bigint} v @param {bigint} d */
const ceilDiv = (v, d) => -floorDiv(-v, d);

/** Integer division rounding half away from zero. @param {bigint} v @param {bigint} d */
const roundDiv = (v, d) => {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const q = a / d + ((a % d) * 2n >= d ? 1n : 0n);
  return neg ? -q : q;
};

/**
 * Micros as "$1.23" with `digits` decimals (at least `min`, trailing zeros past `min` trimmed).
 * @param {bigint} micros @param {number} digits @param {number} min @param {"ceil" | "floor" | "nearest"} rounding
 */
function show(micros, digits, min, rounding) {
  const unit = 10n ** BigInt(6 - digits);
  const cut =
    rounding === "floor" ? floorDiv : rounding === "ceil" ? ceilDiv : roundDiv;
  const r = cut(micros, unit);
  const neg = r < 0n;
  const abs = (neg ? -r : r).toString().padStart(digits + 1, "0");
  const int = abs.slice(0, abs.length - digits);
  let frac = abs.slice(abs.length - digits);
  while (frac.length > min && frac.endsWith("0")) {
    frac = frac.slice(0, -1);
  }
  return `${neg ? "-" : ""}$${int}${frac ? `.${frac}` : ""}`;
}

/** Decimals that keep two significant digits of a non-zero amount under one cent ($0.0017, $0.000012). @param {bigint} abs */
const subCentDigits = (abs) => (abs >= 100n ? 4 : 6);

/**
 * An amount of money (a cost, a total, a charge): cents, "$0.94", "$100.00". An amount under one cent that is not zero
 * keeps its sub-cent digits ("$0.0017") so a real charge never reads "$0.00".
 * @param {string | number | null | undefined} usd decimal string with up to six places
 */
export function money(usd) {
  const micros = toMicros(usd);
  if (micros === null) {
    return "-";
  }
  const abs = micros < 0n ? -micros : micros;
  if (abs > 0n && abs < 10_000n) {
    return show(micros, subCentDigits(abs), 2, "nearest");
  }
  return show(micros, 2, 2, "nearest");
}

/**
 * A balance, the console's rule (`useMoney().balance`): cut DOWN to cents, never rounded up, so $2.971494 reads "$2.97"
 * and $0.996 reads "$0.99". A balance under one cent that is not zero keeps its sub-cent digits.
 * @param {string | number | null | undefined} usd
 */
export function balanceMoney(usd) {
  const micros = toMicros(usd);
  if (micros === null) {
    return "-";
  }
  const abs = micros < 0n ? -micros : micros;
  if (abs > 0n && abs < 10_000n) {
    return show(micros, 6, 2, "floor");
  }
  return show(micros, 2, 2, "floor");
}

/**
 * A price per hour, by the same rule as the console: at least 2 decimals,
 * up to 4 when needed, zeros beyond 2 dropped ("$0.20", "$0.1674", "$0.0554", "$1.2345"), up to 6 for a price under one
 * cent. Rounded UP at the last decimal, like the console: a rate is never shown below what is charged.
 * @param {string | number | null | undefined} usd
 */
export function rate(usd) {
  const micros = toMicros(usd);
  if (micros === null) {
    return "-";
  }
  const abs = micros < 0n ? -micros : micros;
  return show(micros, abs === 0n || abs >= 10_000n ? 4 : 6, 2, "ceil");
}

/**
 * Sum of decimal dollar amounts as a decimal string with six places (exact, in micros). Missing parts count as zero.
 * @param {...(string | number | null | undefined)} parts
 */
export function addUsd(...parts) {
  const total = parts.reduce(
    (/** @type {bigint} */ sum, p) => sum + (toMicros(p) ?? 0n),
    0n
  );
  const neg = total < 0n;
  const abs = (neg ? -total : total).toString().padStart(7, "0");
  return `${neg ? "-" : ""}${abs.slice(0, -6)}.${abs.slice(-6)}`;
}

/** A decimal dollar amount times a whole number, exact (a per-hour price for a day: `timesUsd(p, 24)`). @param {string | number | null | undefined} usd @param {number} n */
export const timesUsd = (usd, n) =>
  addUsd(...Array.from({ length: n }, () => usd));

/**
 * A moment in the reader's own time zone with its offset, never unlabelled UTC: "2026-11-22 15:20 (UTC-06:00)".
 * `timeZone` is for tests; by default the computer's zone. A zone at UTC says "UTC".
 * @param {string | number | Date | null | undefined} at
 * @param {string} [timeZone]
 */
export function localTime(at, timeZone) {
  if (at === null || at === undefined || at === "") {
    return "-";
  }
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) {
    return String(at);
  }
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value])
  );
  const offset = String(parts.timeZoneName ?? "").replace("GMT", "");
  const zone = offset === "" || offset === "+00:00" ? "UTC" : `UTC${offset}`;
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} (${zone})`;
}

/** @param {number | null | undefined} hours */
export function runway(hours) {
  if (hours === null || hours === undefined) {
    return "n/a (nothing running)";
  }
  if (hours < 48) {
    return `${hours.toFixed(1)} hours`;
  }
  return `${(hours / 24).toFixed(1)} days (${Math.round(hours)} hours)`;
}

/** Key/value block, labels aligned. @param {[string, unknown][]} pairs */
export function renderKv(pairs) {
  const w = Math.max(...pairs.map(([k]) => k.length));
  return pairs
    .map(
      ([k, v]) =>
        `${`${k}:`.padEnd(w + 1)} ${v === null || v === undefined || v === "" ? "-" : v}`
    )
    .join("\n");
}

/** @param {unknown} value */
export function toJson(value) {
  return JSON.stringify(value, null, 2);
}

/** @param {string} s */
function yamlString(s) {
  return /^[A-Za-z_/][\w./@:+-]*$/.test(s) &&
    !/^(true|false|null|yes|no|on|off|~)$/i.test(s)
    ? s
    : JSON.stringify(s);
}

/** @param {unknown} v */
const isScalar = (v) => v === null || typeof v !== "object";

/** @param {unknown} v */
function yamlScalar(v) {
  if (v === null || v === undefined) {
    return "null";
  }
  return typeof v === "string" ? yamlString(v) : String(v);
}

/**
 * A small YAML writer (maps, lists, scalars): enough for API responses, no dependencies.
 * Strings that could be read as another type are quoted.
 * @param {unknown} value
 * @param {number} [indent]
 * @returns {string}
 */
export function toYaml(value, indent = 0) {
  const pad = " ".repeat(indent);
  if (isScalar(value)) {
    return `${pad}${yamlScalar(value)}`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${pad}[]`;
    }
    return value
      .map((item) => {
        if (isScalar(item)) {
          return `${pad}- ${yamlScalar(item)}`;
        }
        const inner = toYaml(item, indent + 2);
        return inner === `${" ".repeat(indent + 2)}[]` ||
          inner === `${" ".repeat(indent + 2)}{}`
          ? `${pad}- ${inner.trim()}`
          : `${pad}- ${inner.slice(indent + 2)}`;
      })
      .join("\n");
  }
  const entries = Object.entries(/** @type {object} */ (value));
  if (entries.length === 0) {
    return `${pad}{}`;
  }
  return entries
    .map(([k, v]) => {
      const key = yamlString(k);
      if (isScalar(v)) {
        return `${pad}${key}: ${yamlScalar(v)}`;
      }
      const inner = toYaml(v, indent + 2);
      return inner.trim() === "[]" || inner.trim() === "{}"
        ? `${pad}${key}: ${inner.trim()}`
        : `${pad}${key}:\n${inner}`;
    })
    .join("\n");
}
