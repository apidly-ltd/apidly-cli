/*
 * Pre-flight check of a launch's inputs: the same rules and the same sentences as the API (`apps/web/src/lib/templates/
 * validate.ts`, `reference.ts`, `lib/deployments/validate.ts`), so a wrong value is refused here, before anything is
 * sent, in the words the API would use. `scripts/qa/launch-input-cases.json` is the catalogue every client is tested
 * with; `packages/mcp/src/launch-input.js` is an identical copy (a test fails when they differ).
 */

const COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const DOMAIN =
  "(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)+(?::\\d{1,5})?|[a-zA-Z0-9][a-zA-Z0-9.-]*:\\d{1,5}|localhost)";
const IMAGE_RE = new RegExp(`^(?:${DOMAIN}/)?${COMPONENT}(?:/${COMPONENT})*$`);
const TAG_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|sha256:[a-f0-9]{64})$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED_ENV = new Set(["PATH", "LD_PRELOAD", "LD_LIBRARY_PATH"]);

export const MAX_IMAGE_LENGTH = 255;
export const MAX_TAG_LENGTH = 128;
export const MAX_ENV_VARS = 50;
export const MAX_ENV_VALUE_LENGTH = 4096;
export const MAX_ARGS = 2000;
export const MAX_LABEL = 60;
export const MAX_DISK_GB = 2000;

const IMAGE_EXAMPLE = "for example nvcr.io/nvidia/pytorch or ubuntu";
const ENV_NAME_MESSAGE =
  "Use letters, digits and underscores only, starting with a letter or an underscore, at most 64 characters";

/** Control, bidirectional-override and zero-width characters, and unpaired surrogates (the API's single-line rule). */
const UNSAFE_SINGLE_LINE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Why an image name is refused, or null.
 * @param {string} image
 * @returns {string | null}
 */
export function imageProblem(image) {
  if (
    image !== "" &&
    image.length <= MAX_IMAGE_LENGTH &&
    IMAGE_RE.test(image)
  ) {
    return null;
  }
  if (image === "") {
    return `Enter an image name, ${IMAGE_EXAMPLE}`;
  }
  if (image.length > MAX_IMAGE_LENGTH) {
    return `Use at most ${MAX_IMAGE_LENGTH} characters`;
  }
  if (/\s/.test(image)) {
    return "Spaces are not allowed";
  }
  if (
    image.includes("@") ||
    /:[^/]*$/.test(image.replace(/^[^/]*:\d{1,5}\//, ""))
  ) {
    return "Leave the tag out of the name and put it in the Image tag field";
  }
  if (image.startsWith("-")) {
    return "A name cannot start with a dash";
  }
  if (/[A-Z]/.test(image.replace(/^[^/]*\.[^/]*\//, ""))) {
    return "Use lowercase letters only";
  }
  if (!IMAGE_RE.test(image)) {
    return `Use a registry path made of lowercase letters, digits and . _ - / only, ${IMAGE_EXAMPLE}`;
  }
  return null;
}

/**
 * Why an image tag is refused, or null.
 * @param {string} tag
 * @returns {string | null}
 */
export function tagProblem(tag) {
  if (tag === "") {
    return "Enter a tag such as latest, or a sha256: digest";
  }
  if (tag.length > MAX_TAG_LENGTH && !tag.startsWith("sha256:")) {
    return `Use at most ${MAX_TAG_LENGTH} characters`;
  }
  if (/\s/.test(tag)) {
    return "Spaces are not allowed";
  }
  if (tag.includes(":") && !tag.startsWith("sha256:")) {
    return "Do not include a colon: enter only the tag, for example 24.01-py3";
  }
  if (!TAG_RE.test(tag)) {
    return "Use letters, digits and . _ - only (at most 128 characters), or a sha256: digest with 64 hex digits";
  }
  return null;
}

/**
 * One environment variable, as a sentence naming it, or null.
 * @param {string} name @param {unknown} value
 * @returns {string | null}
 */
export function envProblem(name, value) {
  const what = `Environment variable ${name}`;
  if (!ENV_NAME_RE.test(name)) {
    return `${what}: ${ENV_NAME_MESSAGE}.`;
  }
  if (RESERVED_ENV.has(name.toUpperCase())) {
    return `${what}: This name is reserved by the platform. Choose another name.`;
  }
  if (typeof value !== "string") {
    return `${what} must be a string.`;
  }
  if (value.length > MAX_ENV_VALUE_LENGTH) {
    return `${what} must be at most ${MAX_ENV_VALUE_LENGTH} characters.`;
  }
  if (value.includes("\u0000")) {
    return `${what}: The value cannot contain a NUL character.`;
  }
  return null;
}

/**
 * @param {unknown} v @param {string} what
 * @returns {string | null}
 */
function wholeNumber(v, what) {
  if (typeof v !== "number" || Number.isNaN(v)) {
    return `${what} must be a number.`;
  }
  return Number.isInteger(v) ? null : `${what} must be an integer.`;
}

/**
 * Every problem of a launch's inputs, as the sentences the API would answer, first problem first. Only the fields
 * that are present are checked.
 * @param {{ args?: string, diskGb?: unknown, env?: Record<string, unknown>, image?: string, label?: string, ports?: { port?: unknown, protocol?: string }[], tag?: string }} input
 * @returns {string[]}
 */
export function launchInputProblems(input) {
  /** @type {string[]} */
  const out = [];
  if (input.image !== undefined) {
    const p = imageProblem(input.image.trim());
    if (p) {
      out.push(`Image name: ${p}.`);
    }
  }
  if (input.tag !== undefined) {
    const p = tagProblem(input.tag.trim());
    if (p) {
      out.push(`Image tag: ${p}.`);
    }
  }
  if (input.env !== undefined) {
    const entries = Object.entries(input.env);
    for (const [name, value] of entries) {
      const p = envProblem(name, value);
      if (p) {
        out.push(p);
      }
    }
    if (entries.length > MAX_ENV_VARS) {
      out.push(
        `Environment variables: At most ${MAX_ENV_VARS} variables (plain and secret together).`
      );
    }
  }
  if (input.ports !== undefined) {
    const seen = new Set();
    let repeated = false;
    for (const [i, p] of input.ports.entries()) {
      const what = `Port number in row ${i + 1}`;
      const bad = wholeNumber(p.port, what);
      if (bad) {
        out.push(bad);
        continue;
      }
      const n = /** @type {number} */ (p.port);
      if (n < 1) {
        out.push(`${what} must be at least 1.`);
      } else if (n > 65_535) {
        out.push(`${what} must be at most 65535.`);
      } else {
        const key = `${n}/${p.protocol ?? "tcp"}`;
        repeated = repeated || seen.has(key);
        seen.add(key);
      }
    }
    if (repeated) {
      out.push(
        "Ports: A port is listed twice with the same protocol. Remove the repeat."
      );
    }
  }
  if (input.args !== undefined) {
    const args = input.args.trim();
    if (args.length > MAX_ARGS) {
      out.push(`Launch arguments must be at most ${MAX_ARGS} characters.`);
    }
    if (CONTROL.test(args)) {
      out.push(
        "Launch arguments: Use one line: line breaks, tabs and NUL or other control characters are not allowed."
      );
    }
  }
  if (input.label !== undefined) {
    const label = input.label.trim();
    if (label === "") {
      out.push("Label must not be empty.");
    } else if (label.length > MAX_LABEL) {
      out.push(`Label must be at most ${MAX_LABEL} characters.`);
    }
    if (UNSAFE_SINGLE_LINE.test(label)) {
      out.push("Label: No control or invisible characters.");
    }
  }
  if (input.diskGb !== undefined) {
    const bad = wholeNumber(input.diskGb, "Disk size");
    if (bad) {
      out.push(bad);
    } else if (/** @type {number} */ (input.diskGb) < 1) {
      out.push("Disk size must be at least 1.");
    } else if (/** @type {number} */ (input.diskGb) > MAX_DISK_GB) {
      out.push(`Disk size must be at most ${MAX_DISK_GB}.`);
    }
  }
  return out;
}
