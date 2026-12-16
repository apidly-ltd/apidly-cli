import { readFileSync } from "node:fs";
import { CliError } from "./errors.js";
import { hostingTier } from "./helpers.js";
import { DocumentError, parseDocument } from "./iac-yaml.js";

/**
 * Checks an `apidly.yaml` document against the published JSON schema (schema/apidly.schema.json in this package, the one
 * source of truth for the shape, shared with editors) plus the rules a schema cannot say, and turns it into the spec the
 * plan engine reads. Every problem names its line: `apidly.yaml:12: servers[0].disk_gb: must be a whole number ...`.
 */

/** @type {any} */
export const SCHEMA = JSON.parse(
  readFileSync(new URL("../schema/apidly.schema.json", import.meta.url), "utf8")
);

/** The tag that marks a server as managed by stack `name`. */
export const stackTag = (/** @type {string} */ name) => `apidly-stack:${name}`;

/**
 * Environment names that hold credentials. A literal value for one of them is refused: it belongs in a stored secret.
 */
const SECRET_LIKE =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASS|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?|AUTH)$/i;

/** @typedef {{ path: string, message: string }} Problem */

/** @param {unknown} v */
const typeOf = (v) =>
  v === null
    ? "null"
    : Array.isArray(v)
      ? "array"
      : Number.isInteger(v)
        ? "integer"
        : typeof v;

const TYPE_TEXT = /** @type {Record<string, string>} */ ({
  string: "text (put it in quotes if it looks like a number or true/false)",
  integer: "a whole number",
  number: "a number",
  boolean: "true or false",
  object: "a block of keys",
  array: "a list",
});

/** @param {string} a @param {string} b */
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) {
    /** @type {number[]} */ (d[0])[j] = j;
  }
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const row = /** @type {number[]} */ (d[i]);
      const up = /** @type {number[]} */ (d[i - 1]);
      row[j] = Math.min(
        /** @type {number} */ (up[j]) + 1,
        /** @type {number} */ (row[j - 1]) + 1,
        /** @type {number} */ (up[j - 1]) + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return /** @type {number} */ (
    /** @type {number[]} */ (d[a.length])[b.length]
  );
}

/** @param {string} typed @param {string[]} known */
function closest(typed, known) {
  let best = null;
  let bestD = 3;
  for (const k of known) {
    const dist = editDistance(typed.toLowerCase(), k);
    if (dist < bestD) {
      best = k;
      bestD = dist;
    }
  }
  return best;
}

/** @param {any} schema */
function resolve(schema) {
  let s = schema;
  /** @type {any} */
  let merged = {};
  while (s?.$ref) {
    const name = String(s.$ref).replace("#/$defs/", "");
    const { $ref: _ref, ...own } = s;
    merged = { ...own, ...merged };
    s = SCHEMA.$defs[name];
  }
  return { ...s, ...merged };
}

/** @param {number} min @param {number} max @param {string} unit */
const range = (min, max, unit) =>
  min !== undefined && max !== undefined
    ? `from ${min} to ${max}${unit}`
    : min === undefined
      ? `at most ${max}${unit}`
      : `at least ${min}${unit}`;

/**
 * Check `value` against a (sub)schema. Only the keywords the published schema uses are understood.
 * @param {any} schemaIn @param {unknown} value @param {string} path @param {Problem[]} out
 */
function check(schemaIn, value, path, out) {
  const s = resolve(schemaIn);
  const t = typeOf(value);
  const types = s.type === undefined ? [] : [s.type].flat();
  if (
    types.length &&
    !types.some((x) => x === t || (x === "number" && t === "integer"))
  ) {
    out.push({
      path,
      message:
        value === null
          ? `has no value; it must be ${types.map((x) => TYPE_TEXT[x] ?? x).join(" or ")}`
          : `must be ${types.map((x) => TYPE_TEXT[x] ?? x).join(" or ")}`,
    });
    return;
  }
  if (s.enum && !s.enum.includes(value)) {
    out.push({
      path,
      message: `must be ${s.enum.length === 1 ? s.enum[0] : `one of: ${s.enum.join(", ")}`}`,
    });
    return;
  }
  if (t === "integer" || t === "number") {
    const n = /** @type {number} */ (value);
    if (
      (s.minimum !== undefined && n < s.minimum) ||
      (s.maximum !== undefined && n > s.maximum)
    ) {
      out.push({
        path,
        message: `must be ${t === "integer" || types.includes("integer") ? "a whole number " : ""}${range(s.minimum, s.maximum, "")}`,
      });
    }
  }
  if (t === "string") {
    const str = /** @type {string} */ (value);
    if (
      (s.minLength !== undefined && str.length < s.minLength) ||
      (s.maxLength !== undefined && str.length > s.maxLength)
    ) {
      out.push({
        path,
        message:
          s.minLength === 1 && str.length === 0
            ? "must not be empty"
            : `must be ${range(s.minLength, s.maxLength, " characters")} long`,
      });
    } else if (s.pattern && !new RegExp(s.pattern).test(str)) {
      out.push({
        path,
        message:
          s["x-message"] ?? `does not match the expected form ${s.pattern}`,
      });
    }
  }
  if (t === "array") {
    const arr = /** @type {unknown[]} */ (value);
    if (s.maxItems !== undefined && arr.length > s.maxItems) {
      out.push({
        path,
        message: `has ${arr.length} items; at most ${s.maxItems}`,
      });
    }
    if (s.uniqueItems) {
      const seen = new Set();
      for (const x of arr) {
        const k = JSON.stringify(x);
        if (seen.has(k)) {
          out.push({ path, message: `lists ${k} twice` });
        }
        seen.add(k);
      }
    }
    if (s.items) {
      arr.forEach((x, i) => {
        check(s.items, x, `${path}[${i}]`, out);
      });
    }
  }
  if (t === "object") {
    const obj = /** @type {Record<string, unknown>} */ (value);
    const keys = Object.keys(obj);
    for (const r of s.required ?? []) {
      if (!Object.hasOwn(obj, r)) {
        out.push({ path, message: `"${r}" is missing` });
      }
    }
    if (s.maxProperties !== undefined && keys.length > s.maxProperties) {
      out.push({
        path,
        message: `has ${keys.length} entries; at most ${s.maxProperties}`,
      });
    }
    const props = s.properties ?? {};
    for (const k of keys) {
      const p = path === "" ? k : `${path}.${k}`;
      if (Object.hasOwn(props, k)) {
        check(props[k], obj[k], p, out);
        continue;
      }
      if (s.additionalProperties === false) {
        const near = closest(
          k,
          Object.keys(props).filter((x) => x !== "$schema")
        );
        out.push({
          path: p,
          message: `is not a key this file understands${near ? `; did you mean "${near}"?` : ""}`,
        });
        continue;
      }
      if (
        s.propertyNames?.pattern &&
        !new RegExp(s.propertyNames.pattern).test(k)
      ) {
        out.push({
          path: p,
          message: `"${k}" ${s.propertyNames["x-message"] ?? "is not an allowed name"}`,
        });
        continue;
      }
      if (
        s.additionalProperties &&
        typeof s.additionalProperties === "object"
      ) {
        check(s.additionalProperties, obj[k], p, out);
      }
    }
  }
}

const CONSTRAINT_KEYS = {
  region: "region",
  hosting: "hosting",
  reliability: "reliability",
  min_cpu_cores: "minCpuCores",
  min_ram_gb: "minRamGb",
  min_down_mbps: "minDownMbps",
  min_up_mbps: "minUpMbps",
  min_cuda_major: "minCudaMajor",
  direct_ports: "directPorts",
  cpu_family: "cpuFamily",
  min_disk_bandwidth_mbps: "minDiskBandwidthMBps",
  min_pcie_bandwidth_gbps: "minPcieBandwidthGBps",
  static_ip: "staticIp",
};

/** The file's snake_case `constraints` as the API's object; null when empty. @param {Record<string, any> | undefined} c */
export function constraintsOf(c) {
  const out = /** @type {Record<string, any>} */ ({});
  for (const [k, v] of Object.entries(c ?? {})) {
    if (v !== undefined && v !== false && k in CONSTRAINT_KEYS) {
      out[/** @type {Record<string,string>} */ (CONSTRAINT_KEYS)[k]] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}

/** The API's `constraints` as the file's snake_case block; null when empty. @param {Record<string, any> | null | undefined} c */
export function constraintsToFile(c) {
  const back = Object.fromEntries(
    Object.entries(CONSTRAINT_KEYS).map(([k, v]) => [v, k])
  );
  const out = /** @type {Record<string, any>} */ ({});
  for (const [k, v] of Object.entries(c ?? {})) {
    if (k in back && v !== false && v !== undefined && v !== null) {
      out[back[k]] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}

/**
 * @typedef {object} ServerSpec
 * @property {string} path `servers[0]`
 * @property {string} label
 * @property {string} template
 * @property {string | null} plan
 * @property {{ minMemoryGb: number, maxHourlyUsd: number, count: number, model: string | null } | null} gpu
 * @property {number | null} diskGb
 * @property {"on_demand" | "interruptible"} pricing
 * @property {Record<string, any> | null} constraints the API's launch `constraints` (camelCase), null = none
 * @property {string[] | null} sshKeys names; null = the organization's default keys
 * @property {Record<string, string>} env plain values and `secret:NAME` references
 * @property {string[]} secretNames
 * @property {{ name: string, mountPath: string } | null} volume
 * @property {{ maxRuntimeHours: number | null, idle: { thresholdPct: number, minutes: number } | null } | null} autoStop
 * @property {string[]} tags the user's own tags (the stack tag is added by the engine)
 *
 * @typedef {object} EndpointSpec
 * @property {string} path
 * @property {string} name
 * @property {string} plan
 * @property {string} template
 * @property {number | null} diskGb
 * @property {Record<string, string> | null} env null when the file has neither env nor secrets (left as it is)
 * @property {string[]} secretNames
 * @property {number | null} minWorkers
 * @property {number | null} maxWorkers
 * @property {number | null} idleSeconds
 * @property {number | null} maxHourlySpendUsd
 * @property {number | null} httpPort
 * @property {string | null} healthPath
 *
 * @typedef {object} Spec
 * @property {string} file the name used in messages
 * @property {string} stack
 * @property {string} tag `apidly-stack:NAME`
 * @property {{ path: string, name: string, publicKeyFile: string | null }[]} sshKeys
 * @property {{ path: string, name: string, sizeGb: number, plan: string }[]} volumes
 * @property {ServerSpec[]} servers
 * @property {EndpointSpec[]} endpoints
 * @property {Map<string, number>} lines
 */

/** The line of `path`, or of its nearest parent that has one. @param {Map<string, number>} lines @param {string} path */
export function lineOf(lines, path) {
  let p = path;
  while (true) {
    const n = lines.get(p);
    if (n !== undefined) {
      return n;
    }
    if (p === "") {
      return 0;
    }
    const cut = Math.max(p.lastIndexOf("."), p.lastIndexOf("["));
    p = cut <= 0 ? "" : p.slice(0, cut);
  }
}

/**
 * One error for a list of problems, each on its own line with the file and line number.
 * @param {string} file @param {Map<string, number>} lines @param {Problem[]} problems @param {string} [tail]
 */
export function problemsError(
  file,
  lines,
  problems,
  tail = "Nothing was changed."
) {
  const shown = problems.slice(0, 20).map((p) => {
    const n = lineOf(lines, p.path);
    return `  ${file}${n ? `:${n}` : ""}: ${p.path ? `${p.path}: ` : ""}${p.message}`;
  });
  const more =
    problems.length > 20 ? [`  ... and ${problems.length - 20} more`] : [];
  return new CliError(
    [
      `${file} has ${problems.length === 1 ? "a problem" : `${problems.length} problems`}:`,
      ...shown,
      ...more,
      tail,
    ].join("\n")
  );
}

/** @param {Record<string, unknown> | undefined} env @param {Record<string, unknown> | undefined} secrets @param {string} path @param {Problem[]} out */
function envOf(env, secrets, path, out) {
  /** @type {Record<string, string>} */
  const merged = {};
  for (const [k, raw] of Object.entries(env ?? {})) {
    const v = String(raw);
    if (/^\s*(?:\{\{\s*)?secret:/.test(v)) {
      out.push({
        path: `${path}.env.${k}`,
        message: `list it under secrets instead: "secrets:" then "${k}: ${v.replace(/^\s*(?:\{\{\s*)?secret:([A-Za-z0-9_]*).*$/, "$1")}"`,
      });
    } else if (SECRET_LIKE.test(k) && v !== "") {
      out.push({
        path: `${path}.env.${k}`,
        message: `looks like a password or token. Never write its value in this file: store it with \`apidly secrets set ${k.toUpperCase()}\` and list it under secrets ("${k}: ${k.toUpperCase()}")`,
      });
    }
    merged[k] = v;
  }
  for (const [k, name] of Object.entries(secrets ?? {})) {
    if (Object.hasOwn(merged, k)) {
      out.push({
        path: `${path}.secrets.${k}`,
        message: `"${k}" is also under env; keep it in one place`,
      });
    }
    merged[k] = `secret:${name}`;
  }
  return merged;
}

/** @param {any} v */
const opt = (v) => (v === undefined ? null : v);

/**
 * Every `constraints.hosting` of the document with the old names (`datacenter`, `independent`) read as their tier, so a
 * file written before the rename still validates. Changes the parsed value in place.
 * @param {unknown} node
 */
function readHostingAliases(node) {
  if (Array.isArray(node)) {
    for (const x of node) {
      readHostingAliases(x);
    }
    return;
  }
  if (node === null || typeof node !== "object") {
    return;
  }
  const obj = /** @type {Record<string, any>} */ (node);
  const c = obj.constraints;
  if (c && typeof c === "object" && typeof c.hosting === "string") {
    c.hosting = hostingTier(c.hosting);
  }
  for (const v of Object.values(obj)) {
    readHostingAliases(v);
  }
}

/**
 * Parse and validate a document. Throws a CliError listing every problem (with lines); returns the spec.
 * @param {string} text @param {string} file name for messages
 * @returns {Spec}
 */
export function loadSpec(text, file) {
  let parsed;
  try {
    parsed = parseDocument(text);
  } catch (e) {
    if (e instanceof DocumentError) {
      throw new CliError(
        `${file}${e.line ? `:${e.line}` : ""}: ${e.message}.\nNothing was changed.`
      );
    }
    throw e;
  }
  const { value, lines } = parsed;
  /** @type {Problem[]} */
  const problems = [];
  if (value === null || typeOf(value) !== "object") {
    throw problemsError(file, lines, [
      {
        path: "",
        message:
          'the file must be a block of keys that starts with "version: 1" and "stack: NAME"',
      },
    ]);
  }
  readHostingAliases(value);
  check(SCHEMA, value, "", problems);
  if (problems.length) {
    throw problemsError(file, lines, problems);
  }
  const doc = /** @type {any} */ (value);

  /** @param {any[]} items @param {string} list @param {string} key @param {string} what */
  const unique = (items, list, key, what) => {
    /** @type {Map<string, number>} */
    const seen = new Map();
    items.forEach((x, i) => {
      const k = String(x[key]).trim().toLowerCase();
      if (seen.has(k)) {
        problems.push({
          path: `${list}[${i}].${key}`,
          message: `${what} "${x[key]}" is used twice (also ${list}[${seen.get(k)}])`,
        });
      } else {
        seen.set(k, i);
      }
    });
  };

  const sshKeys = (doc.ssh_keys ?? []).map(
    (/** @type {any} */ k, /** @type {number} */ i) => ({
      path: `ssh_keys[${i}]`,
      name: String(k.name).trim(),
      publicKeyFile: opt(k.public_key_file),
    })
  );
  unique(doc.ssh_keys ?? [], "ssh_keys", "the name", "SSH key");

  const volumes = (doc.volumes ?? []).map(
    (/** @type {any} */ v, /** @type {number} */ i) => ({
      path: `volumes[${i}]`,
      name: String(v.name).trim(),
      sizeGb: v.size_gb,
      plan: v.plan,
    })
  );
  unique(doc.volumes ?? [], "volumes", "name", "the volume name");

  /** @type {ServerSpec[]} */
  const servers = (doc.servers ?? []).map(
    (/** @type {any} */ s, /** @type {number} */ i) => {
      const path = `servers[${i}]`;
      if ((s.plan === undefined) === (s.gpu === undefined)) {
        problems.push({
          path,
          message:
            s.plan === undefined
              ? 'give either "plan" (a slug from `apidly plans`) or "gpu" (min_memory_gb and max_hourly_usd)'
              : 'give "plan" or "gpu", not both',
        });
      }
      const a = s.auto_stop;
      if (a && a.idle_below_pct !== undefined && a.idle_minutes === undefined) {
        problems.push({
          path: `${path}.auto_stop.idle_below_pct`,
          message: "needs idle_minutes too",
        });
      }
      if (a && a.after_hours === undefined && a.idle_minutes === undefined) {
        problems.push({
          path: `${path}.auto_stop`,
          message:
            "give after_hours, idle_minutes or both (leave auto_stop out for none)",
        });
      }
      const env = envOf(s.env, s.secrets, path, problems);
      return {
        path,
        label: String(s.label).trim(),
        template: s.template,
        plan: opt(s.plan),
        gpu: s.gpu
          ? {
              minMemoryGb: s.gpu.min_memory_gb,
              maxHourlyUsd: s.gpu.max_hourly_usd,
              count: s.gpu.count ?? 1,
              model: opt(s.gpu.model),
            }
          : null,
        diskGb: opt(s.disk_gb),
        pricing: s.pricing ?? "on_demand",
        constraints: constraintsOf(s.constraints),
        sshKeys: s.ssh_keys
          ? s.ssh_keys.map((/** @type {string} */ n) => n.trim())
          : null,
        env,
        secretNames: Object.values(s.secrets ?? {}).map(String),
        volume: s.volume
          ? { name: s.volume.name.trim(), mountPath: s.volume.mount_path }
          : null,
        autoStop: a
          ? {
              maxRuntimeHours: opt(a.after_hours),
              idle:
                a.idle_minutes === undefined
                  ? null
                  : {
                      thresholdPct: a.idle_below_pct ?? 5,
                      minutes: a.idle_minutes,
                    },
            }
          : null,
        tags: [
          ...new Set(
            (s.tags ?? []).map((/** @type {string} */ t) => t.toLowerCase())
          ),
        ],
      };
    }
  );
  unique(doc.servers ?? [], "servers", "label", "the label");

  /** @type {EndpointSpec[]} */
  const endpoints = (doc.endpoints ?? []).map(
    (/** @type {any} */ e, /** @type {number} */ i) => {
      const path = `endpoints[${i}]`;
      const minWorkers = opt(e.min_workers);
      const maxWorkers = opt(e.max_workers);
      if (minWorkers !== null && minWorkers > (maxWorkers ?? 1)) {
        problems.push({
          path: `${path}.min_workers`,
          message: `is more than max_workers (${maxWorkers ?? "1, the default"})`,
        });
      }
      return {
        path,
        name: String(e.name).trim(),
        plan: e.plan,
        template: e.template,
        diskGb: opt(e.disk_gb),
        env:
          e.env === undefined && e.secrets === undefined
            ? null
            : envOf(e.env, e.secrets, path, problems),
        secretNames: Object.values(e.secrets ?? {}).map(String),
        minWorkers,
        maxWorkers,
        idleSeconds: opt(e.idle_seconds),
        maxHourlySpendUsd: opt(e.max_hourly_spend_usd),
        httpPort: opt(e.http_port),
        healthPath: opt(e.health_path),
      };
    }
  );
  unique(doc.endpoints ?? [], "endpoints", "name", "the endpoint name");

  if (problems.length) {
    throw problemsError(file, lines, problems);
  }
  return {
    file,
    stack: doc.stack,
    tag: stackTag(doc.stack),
    sshKeys,
    volumes,
    servers,
    endpoints,
    lines,
  };
}
