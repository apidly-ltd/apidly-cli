import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";
import { parseSse } from "./client.js";

const frame = (
  /** @type {string} */ event,
  /** @type {unknown} */ data,
  /** @type {string} */ /*optional*/ id = ""
) =>
  `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const w = (/** @type {Record<string, unknown>} */ over = {}) => ({
  id: "ins_w1",
  status: "running",
  ready: true,
  warm: false,
  draining: false,
  inFlight: 0,
  requests: 1,
  hourlyPriceUsd: "0.9400",
  ...over,
});

/** @param {string[]} argv @param {(string | Response)[]} answers one per connection; the last repeats */
async function run(argv, answers) {
  let n = 0;
  /** @type {{ url: string, headers: Record<string, string> }[]} */
  const calls = [];
  const fetch = /** @type {typeof globalThis.fetch} */ (
    /** @type {unknown} */ (
      vi.fn(async (/** @type {any} */ url, /** @type {any} */ init) => {
        calls.push({ url: String(url), headers: init?.headers ?? {} });
        const a = answers[Math.min(n++, answers.length - 1)];
        return typeof a === "string"
          ? new Response(a, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            })
          : /** @type {Response} */ (a);
      })
    )
  );
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  /** @type {number[]} */ const sleeps = [];
  const dir = await mkdtemp(join(tmpdir(), "apidly-ww-"));
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    fetch,
    readStdin: async () => "",
    runProcess: async () => 0,
    sleep: async (/** @type {number} */ ms) => {
      sleeps.push(ms);
    },
    env: { APIDLY_CONFIG_DIR: dir, APIDLY_API_KEY: "apc_live_test" },
  });
  return { code, out, err: err.join("\n"), calls, sleeps };
}

describe("parseSse", () => {
  it("reads frames split across chunks, skips comments, joins data lines", async () => {
    const enc = new TextEncoder();
    const body = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(": heartbeat\n\nid: 1\nevent: sna"));
        c.enqueue(enc.encode('pshot\ndata: {"a":\ndata: 1}\r\n\r\n'));
        c.close();
      },
    });
    const got = [];
    for await (const ev of parseSse(body)) {
      got.push(ev);
    }
    expect(got).toEqual([{ event: "snapshot", data: '{"a":\n1}', id: "1" }]);
  });
});

describe("apidly endpoints workers --watch", () => {
  it("prints the first list, then every change, and stops at --max-events", async () => {
    const r = await run(
      ["endpoints", "workers", "ep_1", "--watch", "--max-events", "3"],
      [
        frame("snapshot", { workers: [w()] }, "a-1") +
          frame("worker", { change: "updated", worker: w({ inFlight: 2 }) }) +
          frame("worker", { change: "removed", worker: { id: "ins_w1" } }),
      ]
    );
    expect(r.code).toBe(0);
    const text = r.out.join("\n");
    expect(text).toContain("ins_w1");
    expect(text).toContain("updated");
    expect(text).toContain("2 in flight");
    expect(text).toContain("removed");
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.url).toContain("/endpoints/ep_1/workers/stream");
    expect(r.calls[0]?.headers).toMatchObject({ accept: "text/event-stream" });
  });

  it("opens the stream again when the server ends it, and asks again with the last event id", async () => {
    const r = await run(
      ["endpoints", "workers", "ep_1", "--watch", "--max-events", "2"],
      [
        frame("snapshot", { workers: [w()] }, "a-1") +
          frame("end", { reason: "max_duration" }),
        frame("snapshot", { workers: [w({ inFlight: 1 })] }, "b-1"),
      ]
    );
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(2);
    expect(r.calls[1]?.headers).toMatchObject({ "last-event-id": "a-1" });
  });

  it("prints one JSON document per event with --json", async () => {
    const r = await run(
      [
        "--json",
        "endpoints",
        "workers",
        "ep_1",
        "--watch",
        "--max-events",
        "2",
      ],
      [
        frame("snapshot", { workers: [w()] }) +
          frame("worker", { change: "added", worker: w({ id: "ins_w2" }) }),
      ]
    );
    expect(r.code).toBe(0);
    const docs = r.out
      .join("\n")
      .split(/\n(?=\{)/)
      .map((x) => JSON.parse(x));
    expect(docs.map((d) => d.event)).toEqual(["snapshot", "worker"]);
    expect(docs[1]).toMatchObject({
      change: "added",
      worker: { id: "ins_w2" },
    });
  });

  it("stops with the API's answer when the endpoint does not exist", async () => {
    const r = await run(
      ["endpoints", "workers", "ep_x", "--watch"],
      [
        new Response(
          JSON.stringify({
            error: { code: "not_found", message: "Endpoint not found." },
          }),
          { status: 404 }
        ),
      ]
    );
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("Endpoint not found");
    expect(r.calls).toHaveLength(1);
  });

  it("backs off on a busy server, waits as long as Retry-After asks, and gives up after five tries", async () => {
    const busy = () =>
      new Response(
        JSON.stringify({ error: { code: "rate_limited", message: "Later." } }),
        { status: 429, headers: { "retry-after": "7" } }
      );
    const r = await run(
      ["endpoints", "workers", "ep_1", "--watch"],
      [busy(), busy(), busy(), busy(), busy()]
    );
    expect(r.code).not.toBe(0);
    expect(r.calls).toHaveLength(5);
    // Retry-After is the floor; jitter only adds up to 250 ms per failure.
    expect(r.sleeps).toHaveLength(4);
    expect(
      r.sleeps.every(
        (/** @type {number} */ ms, /** @type {number} */ i) =>
          ms >= 7000 && ms <= 7000 + 250 * (i + 1)
      )
    ).toBe(true);
    expect(r.err).toContain("Retry in 7 seconds");
  });

  it("stops at once on a Retry-After over a minute instead of reconnecting early", async () => {
    const r = await run(
      ["endpoints", "workers", "ep_1", "--watch"],
      [
        new Response(
          JSON.stringify({
            error: { code: "rate_limited", message: "Later." },
          }),
          { status: 429, headers: { "retry-after": "120" } }
        ),
        frame("snapshot", { workers: [w()] }, "a-1"),
      ]
    );
    expect(r.code).not.toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.sleeps).toEqual([]);
    expect(r.err).toContain("Retry in 120 seconds");
  });

  it("pauses longer after each connection that ends before the first list", async () => {
    const r = await run(
      ["endpoints", "workers", "ep_1", "--watch", "--max-events", "1"],
      ["", "", "", frame("snapshot", { workers: [w()] }, "a-1")]
    );
    expect(r.code).toBe(0);
    expect(r.sleeps).toEqual([6000, 12_000, 24_000]);
  });

  it("refuses --max-events without --watch", async () => {
    const r = await run(
      ["endpoints", "workers", "ep_1", "--max-events", "2"],
      ["{}"]
    );
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--max-events needs --watch");
  });
});
