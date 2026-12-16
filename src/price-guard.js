import { ApiError } from "./errors.js";
import { rate } from "./format.js";
import {
  hostingTier,
  microsToUsd,
  usdToMicros,
  variantHostingTier,
} from "./helpers.js";

/*
 * Nobody pays more than the price they were shown. Every command that starts something at a price sends the price it
 * printed (or the price of what it repeats, or --expected-price); the API compares it with today's and refuses a higher
 * one (409 `price_changed`, both prices, nothing created or charged). In a terminal the command then shows the new price
 * and asks again; a script stops with the new price in the message.
 */

/** @typedef {{ compute: bigint, storage: bigint, total: bigint, transfer: string | null }} Listed */
/**
 * @typedef {{ shownHourlyMicros?: string, shownMaxHourlyMicros?: string, shownStorageHourlyMicros?: string, shownTransferMicrosPerGb?: string }} ShownPrice
 */

export const EXPECTED_PRICE = /** @type {const} */ ({
  type: "string",
  description:
    "The most it may cost per running hour, disk included, in USD: refused when today's price is higher (default: the price shown, or the price of what it repeats)",
});

const REGIONS = ["na", "eu", "ap", "other"];

/** @param {unknown} v */
const micros = (v) =>
  v === null || v === undefined || v === "" || !/^\d+$/.test(String(v))
    ? null
    : BigInt(String(v));

/** An amount in micros, or from its USD twin ("0.940000"). @param {any} o @param {string} name @param {string} [tail] */
const amount = (o, name, tail = "") => {
  const usd = o?.[`${name}Usd${tail}`];
  return (
    micros(o?.[`${name}Micros${tail}`]) ??
    (usd === null || usd === undefined ? null : BigInt(usdToMicros(usd, name)))
  );
};

/**
 * What one server costs per hour from the plan list: compute (the price of the region and hosting it needs, as the API
 * locks it) and disk. Null when the plan lists no price for `pricing`.
 * @param {any} plan @param {number} diskGb @param {string} [pricing] "on_demand" or "interruptible"
 * @param {{ region?: string, hosting?: string } | null} [needs] see `needsOf`
 * @returns {Listed | null}
 */
export function listedPrice(plan, diskGb, pricing = "on_demand", needs = null) {
  let compute = amount(
    plan,
    pricing === "interruptible" ? "interruptibleHourlyPrice" : "hourlyPrice"
  );
  if (pricing !== "interruptible" && (needs?.region || needs?.hosting)) {
    for (const [i, v] of (plan.variants ?? [])
      .filter(
        (/** @type {any[]} */ x) =>
          (!needs.region || REGIONS[Number(x[0])] === needs.region) &&
          (!needs.hosting ||
            variantHostingTier(x[1]) === hostingTier(needs.hosting))
      )
      .entries()) {
      const p = micros(v[2]);
      if (p !== null && (i === 0 || compute === null || p < compute)) {
        compute = p;
      }
    }
  }
  if (compute === null) {
    return null;
  }
  const storage =
    (amount(plan, "storageHourly", "PerGb") ?? 0n) * BigInt(diskGb);
  return {
    compute,
    storage,
    total: compute + storage,
    transfer: plan.transferPriceMicrosPerGb ?? null,
  };
}

/** The region and hosting a launch is priced with: the template's, unless the request names its own. @param {any} template @param {any} own */
export const needsOf = (template, own) => ({
  region: own?.region ?? template?.constraints?.region,
  hosting: own?.hosting ?? template?.constraints?.hosting,
});

/** A listed price as the request's fields. @param {Omit<Listed, "compute"> | null} p @param {bigint} [max] highest total with fallback plans @returns {ShownPrice} */
export const shownOf = (p, max = p?.total ?? 0n) =>
  p
    ? {
        shownHourlyMicros: String(p.total),
        shownMaxHourlyMicros: String(max > p.total ? max : p.total),
        shownStorageHourlyMicros: String(p.storage),
        ...(p.transfer ? { shownTransferMicrosPerGb: String(p.transfer) } : {}),
      }
    : {};

/** The hourly price of a server or a launch request, disk included: what a copy of it is agreed at. @param {any} s @returns {ShownPrice} */
export function priceOf(s) {
  const compute = amount(s, "hourlyPrice");
  const storage = amount(s, "storageHourly") ?? 0n;
  return compute === null
    ? {}
    : shownOf({
        total: compute + storage,
        storage,
        transfer: s.transferPriceMicrosPerGb ?? null,
      });
}

/** @param {unknown} m */
const perHour = (m) => `${rate(microsToUsd(String(m)))} per hour`;

/** @type {[keyof ShownPrice, string, string, (m: unknown) => string][]} */
const PARTS = [
  ["shownHourlyMicros", "hourlyMicros", "Running, disk included", perHour],
  [
    "shownMaxHourlyMicros",
    "maxHourlyMicros",
    "At most, with the fallback plans",
    perHour,
  ],
  ["shownStorageHourlyMicros", "storageHourlyMicros", "Disk", perHour],
  [
    "shownTransferMicrosPerGb",
    "transferPriceMicrosPerGb",
    "Data transfer beyond the included amount",
    (m) => `${rate(microsToUsd(String(m)))} per GB`,
  ],
];

/**
 * What rose, as lines, and what to send once the person agreed; null when `e` is not a usable `price_changed`.
 * @param {unknown} e @param {ShownPrice} sent
 * @returns {{ lines: string[], next: ShownPrice } | null}
 */
export function priceChange(e, sent) {
  if (!(e instanceof ApiError && e.code === "price_changed")) {
    return null;
  }
  const now = /** @type {any} */ (e.details?.currentPrice);
  /** @type {ShownPrice} */
  const next = { ...sent };
  /** @type {string[]} */
  const lines = [];
  for (const [field, part, label, show] of PARTS) {
    const was = micros(sent[field]);
    const to = micros(now?.[part]);
    if (was === null || to === null) {
      continue;
    }
    next[field] = String(to);
    const line = `${label}: ${show(was)} expected, ${show(to)} now.`;
    if (
      to > was &&
      !(
        field === "shownMaxHourlyMicros" &&
        next.shownHourlyMicros === String(to)
      )
    ) {
      lines.push(line);
    }
  }
  return lines.length > 0 ? { lines, next } : null;
}

/**
 * Run `call` with the price it was shown at. --expected-price replaces it. When the API refuses because the price is
 * higher now, a person at a terminal is shown the new price and asked; with --yes, or without a terminal, the command
 * stops. `call` may run more than once: give it ONE idempotency key.
 * @template T
 * @param {import("./helpers.js").Ctx} ctx @param {Record<string, any>} values @param {ShownPrice} shown
 * @param {(price: ShownPrice) => Promise<T>} call
 * @param {(usd: string) => string} [how] how to agree to the new price
 * @returns {Promise<T>}
 */
export async function atShownPrice(
  ctx,
  values,
  shown,
  call,
  how = (usd) =>
    `To agree to the new price, repeat the command with --expected-price ${usd}.`
) {
  let sent = shown;
  if (values["expected-price"] !== undefined) {
    const limit = usdToMicros(values["expected-price"], "--expected-price");
    sent = { shownHourlyMicros: limit, shownMaxHourlyMicros: limit };
  }
  while (true) {
    try {
      return await call(sent);
    } catch (e) {
      const change = priceChange(e, sent);
      if (!change) {
        throw e;
      }
      const err = /** @type {ApiError} */ (e);
      if (values.yes || !ctx.interactive) {
        err.hints.push(
          ...change.lines,
          `Nothing was created or charged. ${how(microsToUsd(String(change.next.shownMaxHourlyMicros ?? change.next.shownHourlyMicros)))}`
        );
        throw err;
      }
      ctx.err("The price went up. Nothing was created or charged.");
      for (const line of change.lines) {
        ctx.err(line);
      }
      const a = (
        await ctx.ask("Continue at the new price? [y/N] ")
      ).toLowerCase();
      if (a !== "y" && a !== "yes") {
        throw err;
      }
      sent = change.next;
    }
  }
}
