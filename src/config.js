import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_API_URL } from "./constants.js";

/** Directory holding config.json. APIDLY_CONFIG_DIR wins, then XDG_CONFIG_HOME, then ~/.config. */
export function configDir(env = process.env) {
  if (env.APIDLY_CONFIG_DIR) {
    return env.APIDLY_CONFIG_DIR;
  }
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "apidly");
}

export function configPath(env = process.env) {
  return join(configDir(env), "config.json");
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<SavedConfig>}
 */
export async function loadConfig(env = process.env) {
  try {
    const parsed = JSON.parse(await readFile(configPath(env), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Writes the config with mode 600 inside a mode 700 directory.
 * @param {SavedConfig} cfg
 */
export async function saveConfig(cfg, env = process.env) {
  const file = configPath(env);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  // An existing file keeps its mode on write: narrow it first, so the key is never written into a file others can read.
  await chmod(file, 0o600).catch(() => undefined);
  await writeFile(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
}

export async function clearConfig(env = process.env) {
  await rm(configPath(env), { force: true });
}

/** Strip trailing slashes and a trailing /api/v1 so users can paste either form.
 * @param {string} url */
export function normalizeApiUrl(url) {
  return String(url)
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/api\/v1$/, "");
}

/**
 * A warning when the saved config (it holds the API key) can be read or written by other users, or null. Not checked on
 * Windows, where file modes do not mean this.
 * @param {NodeJS.ProcessEnv} [env] @param {string} [platform]
 * @returns {Promise<string | null>}
 */
export async function looseConfigWarning(
  env = process.env,
  platform = process.platform
) {
  if (platform === "win32") {
    return null;
  }
  const file = configPath(env);
  try {
    const mode = (await stat(file)).mode & 0o777;
    if ((mode & 0o077) === 0) {
      return null;
    }
    return `Warning: ${file} holds your API key and other users can access it (mode ${mode.toString(8).padStart(3, "0")}). Fix it with: chmod 600 ${file}`;
  } catch {
    return null;
  }
}

/*
 * Profiles: one config file holds several accounts or API addresses. The top-level `apiKey` / `apiUrl` are the profile
 * named "default" (so a file written before profiles existed keeps working unchanged); other profiles live under
 * `profiles.NAME`, and `profile` names the one used when neither --profile nor APIDLY_PROFILE says otherwise.
 */

export const DEFAULT_PROFILE = "default";
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/** @typedef {{ apiKey?: string, apiUrl?: string }} ProfileEntry */
/** @typedef {ProfileEntry & { profile?: string, profiles?: Record<string, ProfileEntry> }} SavedConfig */

/** Throws a plain Error (the caller words it) unless `name` is a usable profile name. @param {string} name */
export function checkProfileName(name) {
  if (!PROFILE_NAME.test(name)) {
    throw new Error(
      `"${name}" is not a profile name: use 1 to 32 letters, digits, - or _, starting with a letter or digit.`
    );
  }
  return name;
}

/** The profile in use: --profile, then APIDLY_PROFILE, then the saved choice, then "default". @param {string | undefined} flag @param {NodeJS.ProcessEnv} env @param {SavedConfig} saved */
export function selectedProfile(flag, env, saved) {
  return (
    flag ||
    env.APIDLY_PROFILE ||
    (typeof saved.profile === "string" && saved.profile) ||
    DEFAULT_PROFILE
  );
}

/** A profile's saved key and address, or null when there is no such profile. @param {SavedConfig} saved @param {string} name @returns {ProfileEntry | null} */
export function profileEntry(saved, name) {
  if (name === DEFAULT_PROFILE) {
    return { apiKey: saved.apiKey, apiUrl: saved.apiUrl };
  }
  const p = saved.profiles?.[name];
  return p && typeof p === "object" ? p : null;
}

/** Every saved profile, "default" first when it holds anything. @param {SavedConfig} saved */
export function listProfiles(saved) {
  const named = Object.keys(saved.profiles ?? {}).sort();
  return [
    ...(saved.apiKey || saved.apiUrl || named.length === 0
      ? [DEFAULT_PROFILE]
      : []),
    ...named.filter((n) => n !== DEFAULT_PROFILE),
  ];
}

/**
 * The config with one profile's fields changed; a field set to undefined is removed. Creates the profile when needed.
 * @param {SavedConfig} saved @param {string} name @param {ProfileEntry} patch @returns {SavedConfig}
 */
export function withProfile(saved, name, patch) {
  if (name === DEFAULT_PROFILE) {
    return /** @type {SavedConfig} */ (patched(saved, patch));
  }
  return {
    ...saved,
    profiles: {
      ...saved.profiles,
      [name]: patched(saved.profiles?.[name] ?? {}, patch),
    },
  };
}

/** `base` with the fields of `patch`; a field set to undefined is removed. @param {object} base @param {ProfileEntry} patch */
function patched(base, patch) {
  /** @type {Record<string, unknown>} */
  const next = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) {
      delete next[k];
    } else {
      next[k] = v;
    }
  }
  return next;
}

/**
 * Resolve credentials. Precedence: flag, environment, the selected profile of the saved config, default URL.
 * `profileMissing` is true when a named profile was asked for and the file has none of that name.
 * @param {{ apiUrl?: string, apiKey?: string, profile?: string }} flags
 */
export async function resolveCredentials(flags = {}, env = process.env) {
  const saved = /** @type {SavedConfig} */ (await loadConfig(env));
  const profile = selectedProfile(flags.profile, env, saved);
  const entry = profileEntry(saved, profile) ?? {};
  const apiUrl = normalizeApiUrl(
    flags.apiUrl || env.APIDLY_API_URL || entry.apiUrl || DEFAULT_API_URL
  );
  const apiKey = flags.apiKey || env.APIDLY_API_KEY || entry.apiKey || "";
  /** @type {"flag" | "env" | "config" | "none"} */
  const keySource = flags.apiKey
    ? "flag"
    : env.APIDLY_API_KEY
      ? "env"
      : entry.apiKey
        ? "config"
        : "none";
  return {
    apiUrl,
    apiKey,
    keySource,
    profile,
    profileMissing: profileEntry(saved, profile) === null,
  };
}
