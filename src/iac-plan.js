import { rate } from "./format.js";
import { microsToUsd } from "./helpers.js";
import { listedPrice, needsOf } from "./price-guard.js";

/**
 * The plan engine of `apidly plan` / `apidly apply`, as pure functions: the validated spec (iac-validate.js) and the
 * account's current state (read by commands-iac.js through the public API) in, the list of actions out. Nothing here
 * talks to the network, so every rule (identity, prune safety, prices, the hourly ceiling) is tested without a server.
 *
 * Identity: a server belongs to the stack when it carries the stack tag (`apidly-stack:NAME`) and the label of the file.
 * A server with that label and no stack tag at all is adopted (the tag is added). Volumes, endpoints and SSH keys are
 * matched by name; they cannot carry the tag, so they are never deleted. Prices come only from what the API quotes: the
 * plan list (`GET /plans`: compute and disk per hour) and the volume offer (`GET /volumes/offers`).
 */

/** @typedef {import("./iac-validate.js").Spec} Spec */
/** @typedef {import("./iac-validate.js").ServerSpec} ServerSpec */
/** @typedef {import("./iac-validate.js").EndpointSpec} EndpointSpec */

/**
 * What the account holds now. `null` lists were not read (the file has nothing of that kind).
 * @typedef {object} State
 * @property {any[]} servers live servers (not destroyed)
 * @property {any[]} pending server requests that have no server yet (waiting for review, approved, provisioning)
 * @property {any[]} plans
 * @property {any[]} templates
 * @property {any[]} sshKeys
 * @property {string[] | null} secrets stored secret names; null when they could not be listed
 * @property {any[] | null} volumes
 * @property {any[] | null} endpoints
 * @property {Record<string, any>} automation rules per server id (servers whose auto_stop the file sets)
 * @property {Record<string, any | null>} volumeOffers offer per volume name, for volumes to create (null: none)
 * @property {Record<string, string>} publicKeys key text per SSH key name, for keys to add
 */

/**
 * @typedef {object} Action
 * @property {"ssh_key" | "volume" | "server" | "endpoint"} kind
 * @property {"create" | "change" | "leave" | "delete"} op
 * @property {string} name label or name
 * @property {string | null} id
 * @property {string} summary one line about the resource
 * @property {string[]} changes what a change does
 * @property {string[]} drift differences apply cannot make (it never recreates anything)
 * @property {bigint} hourlyMicros price per hour of what a create adds (servers: running, disk included)
 * @property {bigint} ceilingMicros what the action counts against --max-hourly-usd (endpoints: their most workers)
 * @property {any} call what to send (resolved by the executor)
 */

/** @typedef {{ path: string, message: string }} Problem */

const ZERO = 0n;

/** @param {any} v */
const micros = (v) => {
  try {
    return v === null || v === undefined || v === "" ? null : BigInt(v);
  } catch {
    return null;
  }
};

/** USD number (from the file) to micros. @param {number} usd */
export const usdMicros = (usd) => BigInt(Math.round(usd * 1_000_000));

/** "$0.94" from micros. @param {bigint} m */
export const showRate = (m) => rate(microsToUsd(String(m)));

/** @param {any[]} list @param {string} ref */
const byRef = (list, ref) =>
  list.find((x) => x.slug === ref || x.id === ref) ?? null;

/** @param {any} plan */
const planName = (plan) =>
  `${plan.gpuCount ?? 1}x ${plan.gpuModel ?? plan.name ?? "GPU"} (${plan.slug ?? plan.id})`;

/**
 * Compute and disk per running hour of a plan, from its listed prices: the price of the region and hosting asked for, as
 * the API locks it. Null when the plan lists no price for `pricing`.
 * @param {any} plan @param {number} diskGb @param {"on_demand" | "interruptible"} pricing
 * @param {{ region?: string, hosting?: string } | null} [needs]
 */
export const serverHourly = (
  plan,
  diskGb,
  pricing = "on_demand",
  needs = null
) => listedPrice(plan, diskGb, pricing, needs)?.total ?? null;

/** The disk a launch gets when the file names none. @param {any} plan @param {any} template */
export const defaultDisk = (plan, template) =>
  Math.min(
    2000,
    Math.max(Number(plan.diskGb) || 0, Number(template?.defaultDiskGb) || 0) ||
      1
  );

/**
 * The cheapest plan that meets a `gpu:` block, and its price. Plans listed as out of stock are skipped.
 * @param {any[]} plans @param {NonNullable<ServerSpec["gpu"]>} gpu @param {any} template
 * @param {number | null} diskGb @param {"on_demand" | "interruptible"} pricing
 * @param {{ region?: string, hosting?: string } | null} [needs]
 * @returns {{ plan: any, diskGb: number, hourly: bigint } | { plan: null, cheapest: { plan: any, hourly: bigint } | null }}
 */
export function choosePlan(
  plans,
  gpu,
  template,
  diskGb,
  pricing,
  needs = null
) {
  const limit = usdMicros(gpu.maxHourlyUsd);
  const model = gpu.model?.toLowerCase() ?? null;
  /** @type {{ plan: any, diskGb: number, hourly: bigint }[]} */
  const fits = [];
  for (const p of plans) {
    const count = Number(p.gpuCount) || 1;
    if (
      p.availability === "unavailable" ||
      count !== gpu.count ||
      Number(p.vramGb) / count < gpu.minMemoryGb ||
      (model &&
        !String(p.gpuModel ?? "")
          .toLowerCase()
          .includes(model)) ||
      (diskGb !== null && diskGb < Number(p.diskGb))
    ) {
      continue;
    }
    const disk = diskGb ?? defaultDisk(p, template);
    const hourly = serverHourly(p, disk, pricing, needs);
    if (hourly !== null) {
      fits.push({ plan: p, diskGb: disk, hourly });
    }
  }
  fits.sort((a, b) =>
    a.hourly === b.hourly
      ? String(a.plan.slug).localeCompare(String(b.plan.slug))
      : a.hourly < b.hourly
        ? -1
        : 1
  );
  const within = fits.find((f) => f.hourly <= limit);
  if (within) {
    return within;
  }
  const first = fits[0];
  return {
    plan: null,
    cheapest: first ? { plan: first.plan, hourly: first.hourly } : null,
  };
}

/** @param {any} p */
const label = (p) => p.slug ?? p.id;

/**
 * @param {Spec} spec @param {State} state @param {{ prune?: boolean }} [opts]
 * @returns {{ stack: string, tag: string, actions: Action[], problems: Problem[], warnings: string[], createMicros: bigint, ceilingMicros: bigint }}
 */
export function computePlan(spec, state, opts = {}) {
  /** @type {Action[]} */
  const actions = [];
  /** @type {Problem[]} */
  const problems = [];
  /** @type {string[]} */
  const warnings = [];
  const tag = spec.tag;

  /** @param {Partial<Action> & Pick<Action, "kind" | "op" | "name" | "summary">} a */
  const add = (a) => {
    actions.push({
      id: null,
      changes: [],
      drift: [],
      hourlyMicros: ZERO,
      ceilingMicros: ZERO,
      call: null,
      ...a,
    });
  };

  const tplName = (/** @type {string} */ id) => {
    const t = state.templates.find((x) => x.id === id);
    return t ? (t.slug ?? t.id) : id;
  };
  const planLabel = (/** @type {string} */ id) => {
    const p = state.plans.find((x) => x.id === id);
    return p ? label(p) : id;
  };

  /** @param {string} path @param {string} ref */
  const needPlan = (path, ref) => {
    const p = byRef(state.plans, ref);
    if (!p) {
      problems.push({
        path,
        message: `no plan "${ref}". Run \`apidly plans\` to see the slugs`,
      });
    }
    return p;
  };
  /** @param {string} path @param {string} ref */
  const needTemplate = (path, ref) => {
    const t = byRef(state.templates, ref);
    if (!t) {
      problems.push({
        path,
        message: `no template "${ref}". Run \`apidly templates\` to see the slugs`,
      });
    }
    return t;
  };
  /** @param {string} path @param {string[]} names */
  const needSecrets = (path, names) => {
    if (state.secrets === null) {
      return;
    }
    for (const n of names) {
      if (!state.secrets.includes(n)) {
        problems.push({
          path,
          message: `no stored secret named ${n}. Store it first: \`apidly secrets set ${n}\` (the value is read from a hidden prompt)`,
        });
      }
    }
  };

  // --- SSH keys --------------------------------------------------------------------------------------------------------
  /** @type {Map<string, { id: string } | { create: string }>} */
  const keyRef = new Map();
  for (const k of spec.sshKeys) {
    const have = state.sshKeys.filter((x) => x.name === k.name);
    if (have.length > 1) {
      problems.push({
        path: `${k.path}.name`,
        message: `${have.length} SSH keys in your account are named "${k.name}"; rename one (\`apidly ssh-keys rename ID NAME\`)`,
      });
      continue;
    }
    if (have.length === 1) {
      keyRef.set(k.name, { id: have[0].id });
      add({
        kind: "ssh_key",
        op: "leave",
        name: k.name,
        id: have[0].id,
        summary: have[0].fingerprint ?? "",
      });
      continue;
    }
    const text = state.publicKeys[k.name];
    // The same public key may already be in the account under another name (`apidly init` adds it as "laptop-ab12"): the
    // API refuses a second copy (key_duplicate), so use that key for the servers instead of planning a create that fails.
    const keyBody = (/** @type {string | undefined} */ v) =>
      String(v ?? "")
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .join(" ");
    const same =
      text === undefined
        ? undefined
        : state.sshKeys.find(
            (/** @type {any} */ x) =>
              x.publicKey && keyBody(x.publicKey) === keyBody(text)
          );
    if (same) {
      keyRef.set(k.name, { id: same.id });
      add({
        kind: "ssh_key",
        op: "leave",
        name: k.name,
        id: same.id,
        summary: `already in your account as "${same.name}"`,
      });
      continue;
    }
    if (!k.publicKeyFile || text === undefined) {
      problems.push({
        path: `${k.path}.name`,
        message: k.publicKeyFile
          ? `could not read ${k.publicKeyFile}`
          : `no SSH key named "${k.name}" in your account. Add public_key_file (your .pub file), or run \`apidly ssh-keys add FILE --name ${k.name}\``,
      });
      continue;
    }
    keyRef.set(k.name, { create: k.name });
    add({
      kind: "ssh_key",
      op: "create",
      name: k.name,
      summary: `from ${k.publicKeyFile}`,
      call: { body: { name: k.name, publicKey: text } },
    });
  }

  // --- volumes ---------------------------------------------------------------------------------------------------------
  /** @type {Map<string, { id: string } | { create: string }>} */
  const volRef = new Map();
  const liveVolumes = (state.volumes ?? []).filter(
    (v) => !["deleted", "deleting"].includes(v.status)
  );
  for (const v of spec.volumes) {
    const have = liveVolumes.filter((x) => x.name === v.name);
    if (have.length > 1) {
      problems.push({
        path: `${v.path}.name`,
        message: `${have.length} volumes are named "${v.name}"; rename one (\`apidly volumes rename ID NAME\`)`,
      });
      continue;
    }
    if (have.length === 1) {
      const x = have[0];
      volRef.set(v.name, { id: x.id });
      add({
        kind: "volume",
        op: "leave",
        name: v.name,
        id: x.id,
        summary: `${x.sizeGb} GB in ${x.region ?? "-"}, ${rate(x.hourlyPriceUsd ?? microsToUsd(String(x.hourlyPriceMicros ?? "0")))}/h`,
        drift:
          x.sizeGb === v.sizeGb
            ? []
            : [
                `size is ${x.sizeGb} GB, the file says ${v.sizeGb} GB (a volume cannot be resized)`,
              ],
      });
      continue;
    }
    const plan = needPlan(`${v.path}.plan`, v.plan);
    if (!plan) {
      continue;
    }
    const offer = state.volumeOffers[v.name];
    const hourly = micros(offer?.hourlyMicros);
    if (!offer || hourly === null) {
      problems.push({
        path: v.path,
        message: `no machine that offers plan ${v.plan} can hold a ${v.sizeGb} GB volume right now (\`apidly volumes options ${v.sizeGb} --plan ${v.plan}\`)`,
      });
      continue;
    }
    volRef.set(v.name, { create: v.name });
    add({
      kind: "volume",
      op: "create",
      name: v.name,
      summary: `${v.sizeGb} GB for ${label(plan)} in ${offer.region ?? "-"}`,
      hourlyMicros: hourly,
      ceilingMicros: hourly,
      call: {
        body: {
          name: v.name,
          sizeGb: v.sizeGb,
          planId: plan.id,
          shownHourlyMicros: String(offer.hourlyMicros),
        },
      },
    });
  }

  // --- servers ---------------------------------------------------------------------------------------------------------
  const live = state.servers.filter((s) => s.status !== "destroyed");
  const isStacked = (/** @type {any} */ s) =>
    (s.tags ?? []).some((/** @type {string} */ t) =>
      t.startsWith("apidly-stack:")
    );
  const labels = new Set(spec.servers.map((s) => s.label));
  for (const s of spec.servers) {
    const template = byRef(state.templates, s.template);
    const named = s.plan ? byRef(state.plans, s.plan) : null;
    needSecrets(`${s.path}.secrets`, s.secretNames);
    /** @type {({ id: string } | { create: string })[]} */
    const keys = [];
    for (const n of s.sshKeys ?? []) {
      const declared = keyRef.get(n);
      const have = state.sshKeys.filter((x) => x.name === n);
      if (declared) {
        keys.push(declared);
      } else if (have.length === 1) {
        keys.push({ id: have[0].id });
      } else {
        problems.push({
          path: `${s.path}.ssh_keys`,
          message:
            have.length > 1
              ? `${have.length} SSH keys are named "${n}"; rename one`
              : `no SSH key named "${n}" in your account or under ssh_keys`,
        });
      }
    }
    /** @type {{ id: string } | { create: string } | null} */
    let volume = null;
    if (s.volume) {
      const declared = volRef.get(s.volume.name);
      const have = (state.volumes ?? []).filter(
        (x) => x.name === s.volume?.name
      );
      if (declared) {
        volume = declared;
      } else if (have.length === 1) {
        volume = { id: have[0].id };
      } else {
        problems.push({
          path: `${s.path}.volume.name`,
          message: `no volume named "${s.volume.name}" in your account or under volumes`,
        });
      }
    }

    const mine = live.filter(
      (x) => x.label === s.label && (x.tags ?? []).includes(tag)
    );
    const loose = live.filter((x) => x.label === s.label && !isStacked(x));
    if (mine.length > 1) {
      problems.push({
        path: `${s.path}.label`,
        message: `${mine.length} servers carry the label "${s.label}" and the tag ${tag} (${mine.map((x) => x.id).join(", ")}); destroy or relabel the extra one`,
      });
      continue;
    }
    if (mine.length === 0 && loose.length > 1) {
      problems.push({
        path: `${s.path}.label`,
        message: `${loose.length} servers are labelled "${s.label}" (${loose.map((x) => x.id).join(", ")}); give the one you mean the tag ${tag}, or use another label here`,
      });
      continue;
    }
    const existing = mine[0] ?? loose[0] ?? null;
    if (existing) {
      const x = existing;
      /** @type {string[]} */
      const changes = [];
      /** @type {string[]} */
      const drift = [];
      /** @type {any} */
      const call = { id: x.id };
      if (x.templateId !== (template?.id ?? s.template)) {
        drift.push(
          `template is ${tplName(x.templateId)}, the file says ${s.template}`
        );
      }
      if (s.plan && x.planId !== (named?.id ?? s.plan)) {
        drift.push(`plan is ${planLabel(x.planId)}, the file says ${s.plan}`);
      }
      if (s.gpu) {
        const count = Number(x.gpuCount) || 1;
        if (
          count !== s.gpu.count ||
          Number(x.vramGb) / count < s.gpu.minMemoryGb
        ) {
          drift.push(
            `has ${count}x ${x.gpuModel ?? "GPU"} with ${Math.floor(Number(x.vramGb) / count)} GB each, the file asks for ${s.gpu.count} with at least ${s.gpu.minMemoryGb} GB`
          );
        }
      }
      if (s.diskGb !== null && Number(x.diskGb) !== s.diskGb) {
        drift.push(`disk is ${x.diskGb} GB, the file says ${s.diskGb} GB`);
      }
      if (x.pricing && x.pricing !== s.pricing) {
        drift.push(`pricing is ${x.pricing}, the file says ${s.pricing}`);
      }
      const want = [...s.tags, tag];
      const have = /** @type {string[]} */ (x.tags ?? []);
      const addTags = want.filter((t) => !have.includes(t));
      const removeTags = have.filter((t) => !want.includes(t));
      if (addTags.length || removeTags.length) {
        call.tags = {
          ...(addTags.length ? { addTags } : {}),
          ...(removeTags.length ? { removeTags } : {}),
        };
        if (!have.includes(tag)) {
          changes.push(`take into this stack (add the tag ${tag})`);
        }
        const own = addTags.filter((t) => t !== tag);
        if (own.length || removeTags.length) {
          changes.push(
            `tags ${[...own.map((t) => `+${t}`), ...removeTags.map((t) => `-${t}`)].join(" ")}`
          );
        }
      }
      if (s.autoStop) {
        const rules = state.automation[x.id];
        if (rules === undefined) {
          warnings.push(
            `${s.label}: the automatic stop rules could not be read; auto_stop is left as it is`
          );
        } else {
          /** @type {any} */
          const body = {};
          const wantHours = s.autoStop.maxRuntimeHours;
          if ((rules.maxRuntimeHours ?? null) !== wantHours) {
            body.maxRuntimeHours = wantHours;
          }
          const wantIdle = s.autoStop.idle;
          const haveIdle = rules.idle ?? null;
          if (
            (wantIdle === null) !== (haveIdle === null) ||
            (wantIdle &&
              haveIdle &&
              (wantIdle.minutes !== haveIdle.minutes ||
                wantIdle.thresholdPct !== haveIdle.thresholdPct))
          ) {
            body.idle = wantIdle;
          }
          if (Object.keys(body).length) {
            call.automation = body;
            changes.push(
              `automatic stop: ${autoStopText(wantHours, wantIdle)}`
            );
          }
        }
      }
      const where = mine[0] ? "" : " (not in a stack yet)";
      add({
        kind: "server",
        op: changes.length ? "change" : "leave",
        name: s.label,
        id: x.id,
        summary: `${x.status}${where}, ${x.gpuCount ?? 1}x ${x.gpuModel ?? "GPU"}, ${rate(x.hourlyPriceUsd)}/h running`,
        changes,
        drift,
        call: changes.length ? call : null,
      });
      continue;
    }
    const waiting = state.pending.find(
      (d) => d.label === s.label && (d.tags ?? []).includes(tag)
    );
    if (waiting) {
      add({
        kind: "server",
        op: "leave",
        name: s.label,
        id: waiting.id,
        summary: `request ${waiting.id} is ${String(waiting.status).replace(/_/g, " ")}; no server yet`,
      });
      continue;
    }
    if (!template) {
      needTemplate(`${s.path}.template`, s.template);
    }
    if (s.plan && !named) {
      needPlan(`${s.path}.plan`, s.plan);
    }
    if (!template || (s.plan && !named)) {
      continue;
    }
    /** @type {any} */
    let plan = named;
    let diskGb = s.diskGb;
    /** @type {bigint | null} */
    let hourly = null;
    if (s.gpu) {
      const pick = choosePlan(
        state.plans,
        s.gpu,
        template,
        s.diskGb,
        s.pricing,
        needsOf(template, s.constraints)
      );
      if (!("diskGb" in pick)) {
        const c = pick.cheapest;
        problems.push({
          path: `${s.path}.gpu`,
          message: c
            ? `no plan in stock fits for ${showRate(usdMicros(s.gpu.maxHourlyUsd))}/h or less; the cheapest that fits is ${planName(c.plan)} at ${showRate(c.hourly)}/h (raise max_hourly_usd, or lower min_memory_gb)`
            : `no plan in stock has ${s.gpu.count} GPU(s) with at least ${s.gpu.minMemoryGb} GB each${s.gpu.model ? ` named like "${s.gpu.model}"` : ""} (\`apidly plans --available\`)`,
        });
        continue;
      }
      plan = pick.plan;
      diskGb = pick.diskGb;
      hourly = pick.hourly;
    } else {
      if (diskGb !== null && diskGb < Number(plan.diskGb)) {
        problems.push({
          path: `${s.path}.disk_gb`,
          message: `is smaller than the plan's minimum of ${plan.diskGb} GB`,
        });
        continue;
      }
      diskGb = diskGb ?? defaultDisk(plan, template);
      hourly = serverHourly(
        plan,
        diskGb,
        s.pricing,
        needsOf(template, s.constraints)
      );
      if (plan.availability === "unavailable") {
        warnings.push(
          `${s.label}: plan ${label(plan)} is listed as out of stock; the request is likely to be refused`
        );
      }
    }
    if (hourly === null) {
      problems.push({
        path: `${s.path}.pricing`,
        message: `plan ${label(plan)} has no ${s.pricing === "interruptible" ? "interruptible " : ""}price; choose another plan${s.pricing === "interruptible" ? " or on_demand" : ""}`,
      });
      continue;
    }
    const resolvedDisk = /** @type {number} */ (diskGb);
    add({
      kind: "server",
      op: "create",
      name: s.label,
      summary: `${planName(plan)}, ${template.slug ?? template.id}, ${resolvedDisk} GB disk${s.pricing === "interruptible" ? ", interruptible" : ""}${s.autoStop ? `, stops ${autoStopText(s.autoStop.maxRuntimeHours, s.autoStop.idle)}` : ""}`,
      hourlyMicros: hourly,
      ceilingMicros: hourly,
      call: {
        body: {
          planId: plan.id,
          templateId: template.id,
          label: s.label,
          shownHourlyMicros: String(hourly),
          diskGb: resolvedDisk,
          env: s.env,
          pricing: s.pricing,
          ...(s.constraints ? { constraints: s.constraints } : {}),
          tags: [...s.tags, tag],
          ...(s.volume ? { volumeMountPath: s.volume.mountPath } : {}),
          ...(s.autoStop
            ? {
                automation: {
                  ...(s.autoStop.maxRuntimeHours === null
                    ? {}
                    : { maxRuntimeHours: s.autoStop.maxRuntimeHours }),
                  ...(s.autoStop.idle ? { idle: s.autoStop.idle } : {}),
                },
              }
            : {}),
        },
        keys: s.sshKeys === null ? null : keys,
        volume,
      },
    });
  }
  for (const x of live) {
    if ((x.tags ?? []).includes(tag) && !labels.has(x.label)) {
      add({
        kind: "server",
        op: "delete",
        name: x.label,
        id: x.id,
        summary: `${x.status}, ${x.gpuCount ?? 1}x ${x.gpuModel ?? "GPU"}; no longer in the file${opts.prune ? "" : " (deleted only with --prune)"}`,
        call: { id: x.id },
      });
    }
  }
  for (const d of state.pending) {
    if ((d.tags ?? []).includes(tag) && !labels.has(d.label)) {
      warnings.push(
        `request ${d.id} ("${d.label}") is ${String(d.status).replace(/_/g, " ")} and no longer in the file; cancel it with \`apidly deployments cancel ${d.id}\` if you do not want it`
      );
    }
  }

  // --- endpoints -------------------------------------------------------------------------------------------------------
  for (const e of spec.endpoints) {
    const plan = byRef(state.plans, e.plan);
    const template = byRef(state.templates, e.template);
    needSecrets(`${e.path}.secrets`, e.secretNames);
    const have = (state.endpoints ?? []).filter((x) => x.name === e.name);
    if (have.length > 1) {
      problems.push({
        path: `${e.path}.name`,
        message: `${have.length} endpoints are named "${e.name}"; rename one`,
      });
      continue;
    }
    /** @param {any} p @param {number} disk */
    const worker = (p, disk) => serverHourly(p, disk) ?? ZERO;
    /** @param {bigint} w @param {number} n @param {bigint | null} cap */
    const worst = (w, n, cap) => {
      const all = w * BigInt(n);
      return cap !== null && cap < all ? cap : all;
    };
    const capOf = (/** @type {number | null} */ usd) =>
      usd === null ? null : usdMicros(usd);
    if (have.length === 1) {
      const x = have[0];
      /** @type {string[]} */
      const changes = [];
      /** @type {string[]} */
      const drift = [];
      /** @type {any} */
      const body = {};
      if (x.planId !== (plan?.id ?? e.plan)) {
        drift.push(
          `plan is ${planLabel(x.planId)}, the file says ${e.plan} (the plan of an endpoint cannot be changed)`
        );
      }
      if (!template && x.templateId !== e.template) {
        needTemplate(`${e.path}.template`, e.template);
        continue;
      }
      if (template && x.templateId !== template.id) {
        body.templateId = template.id;
        changes.push(
          `template ${tplName(x.templateId)} -> ${e.template} (workers are replaced one by one)`
        );
      }
      if (e.diskGb !== null && Number(x.diskGb) !== e.diskGb) {
        body.diskGb = e.diskGb;
        changes.push(
          `disk ${x.diskGb} -> ${e.diskGb} GB (workers are replaced one by one)`
        );
      }
      if (e.env !== null) {
        const want = Object.keys(e.env).sort();
        const had = [...(x.envKeys ?? [])].sort();
        if (want.join(",") !== had.join(",")) {
          body.env = e.env;
          changes.push(
            `variables ${had.join(", ") || "(none)"} -> ${want.join(", ") || "(none)"}`
          );
        }
      }
      /** @type {[keyof EndpointSpec, string, string][]} */
      const scalars = [
        ["minWorkers", "minWorkers", "min workers"],
        ["maxWorkers", "maxWorkers", "max workers"],
        ["idleSeconds", "idleSeconds", "idle seconds"],
        ["healthPath", "healthPath", "health path"],
      ];
      for (const [k, apiKey, text] of scalars) {
        const v = e[k];
        if (v !== null && x[apiKey] !== v) {
          body[apiKey] = v;
          changes.push(`${text} ${x[apiKey] ?? "-"} -> ${v}`);
        }
      }
      if (e.maxHourlySpendUsd !== null) {
        const want = usdMicros(e.maxHourlySpendUsd);
        if (micros(x.maxHourlySpendMicros) !== want) {
          body.maxHourlySpendUsd = e.maxHourlySpendUsd;
          changes.push(
            `spend limit ${x.maxHourlySpendUsd ? rate(x.maxHourlySpendUsd) : "none"} -> ${showRate(want)}/h`
          );
        }
      }
      if (e.httpPort !== null && x.httpPort !== e.httpPort) {
        drift.push(
          `port is ${x.httpPort}, the file says ${e.httpPort} (the port cannot be changed)`
        );
      }
      const nowPlan = state.plans.find((p) => p.id === x.planId) ?? plan ?? {};
      const before = worst(
        worker(nowPlan, Number(x.diskGb)),
        Number(x.maxWorkers) || 1,
        micros(x.maxHourlySpendMicros)
      );
      const after = worst(
        worker(nowPlan, body.diskGb ?? Number(x.diskGb)),
        body.maxWorkers ?? (Number(x.maxWorkers) || 1),
        e.maxHourlySpendUsd === null
          ? micros(x.maxHourlySpendMicros)
          : capOf(e.maxHourlySpendUsd)
      );
      add({
        kind: "endpoint",
        op: changes.length ? "change" : "leave",
        name: e.name,
        id: x.id,
        summary: `${x.status}, ${planLabel(x.planId)}, ${x.minWorkers}-${x.maxWorkers} workers`,
        changes,
        drift,
        ceilingMicros: changes.length && after > before ? after - before : ZERO,
        call: changes.length ? { id: x.id, body } : null,
      });
      continue;
    }
    if (!plan) {
      needPlan(`${e.path}.plan`, e.plan);
    }
    if (!template) {
      needTemplate(`${e.path}.template`, e.template);
    }
    if (!(plan && template)) {
      continue;
    }
    const disk = e.diskGb ?? defaultDisk(plan, template);
    if (disk < Number(plan.diskGb)) {
      problems.push({
        path: `${e.path}.disk_gb`,
        message: `is smaller than the plan's minimum of ${plan.diskGb} GB`,
      });
      continue;
    }
    const w =
      serverHourly(plan, disk, "on_demand", needsOf(template, null)) ?? ZERO;
    const min = e.minWorkers ?? 0;
    const max = e.maxWorkers ?? 1;
    add({
      kind: "endpoint",
      op: "create",
      name: e.name,
      summary: `${planName(plan)} per worker at ${showRate(w)}/h, ${min}-${max} workers, ${template.slug ?? template.id}`,
      hourlyMicros: w * BigInt(min),
      ceilingMicros: worst(w, max, capOf(e.maxHourlySpendUsd)),
      call: {
        body: {
          name: e.name,
          ...(w > ZERO ? { shownHourlyMicros: String(w) } : {}),
          planId: plan.id,
          templateId: template.id,
          diskGb: disk,
          ...(e.env === null ? {} : { env: e.env }),
          ...(e.minWorkers === null ? {} : { minWorkers: e.minWorkers }),
          ...(e.maxWorkers === null ? {} : { maxWorkers: e.maxWorkers }),
          ...(e.idleSeconds === null ? {} : { idleSeconds: e.idleSeconds }),
          ...(e.maxHourlySpendUsd === null
            ? {}
            : { maxHourlySpendUsd: e.maxHourlySpendUsd }),
          ...(e.httpPort === null ? {} : { httpPort: e.httpPort }),
          ...(e.healthPath === null ? {} : { healthPath: e.healthPath }),
        },
      },
    });
  }

  const sum = (/** @type {(a: Action) => bigint} */ f) =>
    actions.reduce((t, a) => t + f(a), ZERO);
  return {
    stack: spec.stack,
    tag,
    actions,
    problems,
    warnings,
    createMicros: sum((a) => (a.op === "create" ? a.hourlyMicros : ZERO)),
    ceilingMicros: sum((a) => a.ceilingMicros),
  };
}

/** "after 4 h" / "after 30 idle minutes" / "after 4 h or 30 idle minutes" / "never". @param {number | null} hours @param {{ minutes: number, thresholdPct: number } | null} idle */
export function autoStopText(hours, idle) {
  const parts = [
    ...(hours === null ? [] : [`after ${hours} h running`]),
    ...(idle
      ? [`after ${idle.minutes} idle minutes (GPU under ${idle.thresholdPct}%)`]
      : []),
  ];
  return parts.length ? parts.join(" or ") : "off";
}

/** The actions apply runs: creates, changes, and deletes only with --prune. @param {Action[]} actions @param {boolean} prune */
export const runnable = (actions, prune) =>
  actions.filter(
    (a) =>
      a.op === "create" || a.op === "change" || (a.op === "delete" && prune)
  );

const SIGN = /** @type {Record<Action["op"], string>} */ ({
  create: "+ create",
  change: "~ change",
  leave: "= leave ",
  delete: "- delete",
});

const KIND = /** @type {Record<Action["kind"], string>} */ ({
  ssh_key: "ssh key ",
  volume: "volume  ",
  server: "server  ",
  endpoint: "endpoint",
});

/**
 * The human diff.
 * @param {ReturnType<typeof computePlan>} plan @param {{ file: string, prune: boolean, maxHourlyMicros: bigint | null }} o
 */
export function renderPlan(plan, o) {
  const w = Math.max(4, ...plan.actions.map((a) => a.name.length));
  const lines = [
    `Stack ${plan.stack} (${o.file}), servers tagged ${plan.tag}`,
    "",
  ];
  if (plan.actions.length === 0) {
    lines.push("  The file describes nothing yet.");
  }
  for (const a of plan.actions) {
    const op = a.op === "delete" && !o.prune ? "- would delete" : SIGN[a.op];
    const price = a.op === "create" ? `  ${showRate(a.hourlyMicros)}/h` : "";
    lines.push(
      `  ${op.padEnd(14)} ${KIND[a.kind]}  ${a.name.padEnd(w)}  ${a.id ? `${a.id}  ` : ""}${a.summary}${price}`
    );
    for (const c of a.changes) {
      lines.push(`${" ".repeat(18)}${c}`);
    }
    for (const d of a.drift) {
      lines.push(`${" ".repeat(18)}not changed: ${d}`);
    }
  }
  const count = (/** @type {Action["op"]} */ op) =>
    plan.actions.filter((a) => a.op === op).length;
  const deletes = count("delete");
  const drifted = plan.actions.filter((a) => a.drift.length).length;
  lines.push(
    "",
    `Plan: ${count("create")} to create, ${count("change")} to change, ${count("leave")} to leave, ${deletes} ${o.prune ? "to delete" : "would be deleted with --prune"}.`
  );
  const created = new Set(
    plan.actions.filter((a) => a.op === "create").map((a) => a.kind)
  );
  const basis = [
    ...(created.has("server") ? ["servers while running, disk included"] : []),
    ...(created.has("volume") ? ["volumes while they exist"] : []),
    ...(created.has("endpoint") ? ["endpoints at their minimum workers"] : []),
  ];
  lines.push(
    `Price of what would be created: ${showRate(plan.createMicros)} per hour${basis.length ? ` (${basis.join("; ")})` : ""}, from the prices the API lists now.`
  );
  if (plan.ceilingMicros !== plan.createMicros || o.maxHourlyMicros !== null) {
    lines.push(
      `Counted against --max-hourly-usd: ${showRate(plan.ceilingMicros)} per hour (endpoints at their most workers)${o.maxHourlyMicros === null ? "." : `, limit ${showRate(o.maxHourlyMicros)}${plan.ceilingMicros > o.maxHourlyMicros ? ": OVER THE LIMIT, apply would refuse" : ""}.`}`
    );
  }
  if (deletes && !o.prune) {
    lines.push(
      `${deletes === 1 ? "A server" : `${deletes} servers`} of this stack ${deletes === 1 ? "is" : "are"} no longer in the file. apply keeps ${deletes === 1 ? "it" : "them"}; \`apply --prune\` destroys ${deletes === 1 ? "it" : "them"} (disk erased).`
    );
  }
  if (drifted) {
    lines.push(
      'Differences marked "not changed" are never made by apply (it does not recreate anything): destroy the server and apply again, or change the file.'
    );
  }
  for (const wl of plan.warnings) {
    lines.push(`Note: ${wl}`);
  }
  return lines.join("\n");
}

/** The plan as JSON-safe data (money as decimal USD strings). @param {ReturnType<typeof computePlan>} plan @param {boolean} prune */
export function planData(plan, prune) {
  return {
    stack: plan.stack,
    tag: plan.tag,
    actions: plan.actions.map((a) => ({
      kind: a.kind,
      op: a.op === "delete" && !prune ? "would_delete" : a.op,
      name: a.name,
      id: a.id,
      summary: a.summary,
      changes: a.changes,
      drift: a.drift,
      ...(a.op === "create"
        ? { hourlyUsd: microsToUsd(String(a.hourlyMicros)) }
        : {}),
    })),
    createHourlyUsd: microsToUsd(String(plan.createMicros)),
    ceilingHourlyUsd: microsToUsd(String(plan.ceilingMicros)),
    warnings: plan.warnings,
  };
}
