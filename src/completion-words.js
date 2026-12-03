import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { configDir, DEFAULT_PROFILE, loadConfig } from "./config.js";

/*
 * Words for dynamic shell completion (`apidly __complete profiles|servers|plans`), read by the scripts that
 * `apidly completion SHELL` prints.
 *
 *  - profiles: from the config file only, never the network.
 *  - servers, plans: from a small local cache (`completion-cache.json` next to config.json, mode 600). It holds ids,
 *    names and plan slugs only, never a key or any other value of the account. When the cache is older than its time
 *    to live it is refreshed with ONE bounded request (2 s timeout, one page) and only when a key is in use; any failure
 *    keeps the old words (up to a day old) and prints nothing on stderr, so a Tab never hangs or prints noise.
 *    APIDLY_COMPLETE_OFFLINE=1 turns the refresh off.
 */

export const COMPLETION_KINDS = ["profiles", "servers", "plans"];
/** Time to live of the cached words, ms. */
export const CACHE_TTL_MS = { servers: 60_000, plans: 3_600_000 };
/** Words older than this are not offered at all. */
const MAX_STALE_MS = 86_400_000;
const REFRESH_TIMEOUT_MS = 2000;
const MAX_WORDS = 200;

/** @param {NodeJS.ProcessEnv} env */
export const completionCachePath = (env) =>
  join(configDir(env), "completion-cache.json");

/** Text safe for one completion line: no tabs, newlines or control characters, at most 60 characters. @param {unknown} s */
const clean = (s) =>
  String(s ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 60);

/** @typedef {{ at: number, words: string[] }} CacheEntry */
/** @typedef {{ v: 1, entries: Record<string, Partial<Record<"servers" | "plans", CacheEntry>>> }} Cache */

/** @param {NodeJS.ProcessEnv} env @returns {Promise<Cache>} */
async function readCache(env) {
  try {
    const c = JSON.parse(await readFile(completionCachePath(env), "utf8"));
    if (c && c.v === 1 && c.entries && typeof c.entries === "object") {
      return c;
    }
  } catch {
    // no cache yet, or unreadable: start empty
  }
  return { v: 1, entries: {} };
}

/** Written to a temp file then renamed, mode 600 in a mode 700 directory. @param {NodeJS.ProcessEnv} env @param {Cache} cache */
async function writeCache(env, cache) {
  const file = completionCachePath(env);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(cache), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

/**
 * The words of one kind, one per line, `word<TAB>description` (the description is optional).
 * @param {"profiles" | "servers" | "plans"} kind
 * @param {{ env: NodeJS.ProcessEnv, profile: string, apiUrl: string, apiKey: string, fetch: typeof fetch, now?: () => number }} o
 * @returns {Promise<string[]>}
 */
export async function completionWords(kind, o) {
  if (kind === "profiles") {
    const saved = await loadConfig(o.env);
    const names = new Set(Object.keys(saved.profiles ?? {}));
    if (saved.apiKey || saved.apiUrl || names.size === 0) {
      names.add(DEFAULT_PROFILE);
    }
    return [...names].sort();
  }
  const now = (o.now ?? Date.now)();
  // The cache is per profile and API address; the key itself is never stored.
  const slot = `${o.profile}|${o.apiUrl}`;
  const cache = await readCache(o.env);
  const have = cache.entries[slot]?.[kind];
  if (have && now - have.at < CACHE_TTL_MS[kind]) {
    return have.words;
  }
  if (o.apiKey && o.env.APIDLY_COMPLETE_OFFLINE !== "1") {
    const words = await fetchWords(kind, o).catch(() => null);
    if (words) {
      cache.entries[slot] = {
        ...cache.entries[slot],
        [kind]: { at: now, words },
      };
      await writeCache(o.env, cache).catch(() => undefined);
      return words;
    }
  }
  return have && now - have.at < MAX_STALE_MS ? have.words : [];
}

/** One page, one request, 2 s at most. @param {"servers" | "plans"} kind @param {{ apiUrl: string, apiKey: string, fetch: typeof fetch }} o */
async function fetchWords(kind, o) {
  const url = new URL(`${o.apiUrl}/api/v1/${kind}`);
  url.searchParams.set("limit", "100");
  const res = await o.fetch(url, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${o.apiKey}`,
    },
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  });
  if (!res.ok) {
    return null;
  }
  const body = /** @type {any} */ (await res.json());
  const rows = Array.isArray(body?.[kind]) ? body[kind] : [];
  /** @type {string[]} */
  const words = [];
  for (const r of rows.slice(0, MAX_WORDS)) {
    if (kind === "servers") {
      const id = clean(r?.id);
      if (id && r?.status !== "destroyed") {
        const desc = clean([r?.label, r?.status].filter(Boolean).join(", "));
        words.push(desc ? `${id}\t${desc}` : id);
      }
    } else {
      const slug = clean(r?.slug || r?.id);
      if (slug) {
        words.push(r?.name ? `${slug}\t${clean(r.name)}` : slug);
      }
    }
  }
  return words;
}
