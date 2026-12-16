import { describe, expect, it } from "vitest";
import { createClient } from "./client.js";
import { ApiError, describeError } from "./errors.js";

/** @returns {{ c: ReturnType<typeof createClient>, seen: { method: string, path: string, key: string | null }[] }} */
function make() {
  /** @type {{ method: string, path: string, key: string | null }[]} */
  const seen = [];
  const fetch = /** @type {typeof globalThis.fetch} */ (
    /** @type {unknown} */ (
      async (/** @type {any} */ url, /** @type {any} */ init) => {
        seen.push({
          method: init?.method ?? "GET",
          path: new URL(String(url)).pathname,
          key: new Headers(init?.headers).get("idempotency-key"),
        });
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    )
  );
  const c = createClient({
    apiUrl: "http://x.test",
    apiKey: "k",
    fetch,
    sleep: async () => {},
  });
  return { c, seen };
}

/** A key the caller chose (any UUID; the client passes it through unchanged). */
const MINE = "00000000-0000-4000-8000-00000000c11e";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("Idempotency-Key on creates the API documents it for", () => {
  /** @type {[string, (c: ReturnType<typeof createClient>, key?: import("node:crypto").UUID) => Promise<unknown>][]} */
  const cases = [
    ["POST /api/v1/ssh-keys", (c, k) => c.addSshKey({}, k)],
    ["POST /api/v1/webhooks", (c, k) => c.createWebhook({}, k)],
    ["POST /api/v1/api-keys", (c, k) => c.createApiKey({}, k)],
    [
      "POST /api/v1/api-keys/key_1/rotate",
      (c, k) => c.rotateApiKey("key_1", {}, k),
    ],
    ["POST /api/v1/variable-sets", (c, k) => c.createVariableSet({}, k)],
    ["POST /api/v1/registries", (c, k) => c.addRegistry({}, k)],
    ["POST /api/v1/cloud-connections", (c, k) => c.addCloudConnection({}, k)],
    [
      "POST /api/v1/transfers/tr_1/restore",
      (c, k) => c.restoreBackup("tr_1", {}, k),
    ],
  ];
  for (const [route, call] of cases) {
    it(`${route}: a random key, or the one given`, async () => {
      const { c, seen } = make();
      await call(c);
      await call(c, MINE);
      expect(`${seen[0]?.method} ${seen[0]?.path}`).toBe(route);
      expect(seen[0]?.key).toMatch(UUID);
      expect(seen[1]?.key).toBe(MINE);
    });
  }
});

describe("repeats the API refuses or holds", () => {
  /** @param {{ status: number, body: unknown, headers?: Record<string, string> }[]} answers */
  function scripted(answers) {
    /** @type {{ key: string | null }[]} */
    const seen = [];
    /** @type {number[]} */
    const waits = [];
    const fetch = /** @type {typeof globalThis.fetch} */ (
      /** @type {unknown} */ (
        async (/** @type {any} */ _url, /** @type {any} */ init) => {
          seen.push({ key: new Headers(init?.headers).get("idempotency-key") });
          const a = answers[Math.min(seen.length - 1, answers.length - 1)];
          return new Response(JSON.stringify(a?.body), {
            status: a?.status,
            headers: { "content-type": "application/json", ...a?.headers },
          });
        }
      )
    );
    const c = createClient({
      apiUrl: "http://x.test",
      apiKey: "k",
      fetch,
      sleep: async (/** @type {number} */ ms) => {
        waits.push(ms);
      },
    });
    return { c, seen, waits };
  }

  it("waits out 409 idempotency_in_progress for its Retry-After and repeats with the same key", async () => {
    const { c, seen, waits } = scripted([
      {
        status: 409,
        body: { error: { code: "idempotency_in_progress", message: "Busy." } },
        headers: { "retry-after": "2" },
      },
      { status: 201, body: { key: { id: "key_1" } } },
    ]);
    await c.createApiKey({ name: "ci" });
    expect(seen).toHaveLength(2);
    expect(seen[1]?.key).toBe(seen[0]?.key);
    expect(waits[0]).toBeGreaterThanOrEqual(2000);
    expect(waits[0]).toBeLessThan(2600);
  });

  it("does not repeat 409 already_done, and the message names where to find the key and the request id", async () => {
    const { c, seen, waits } = scripted([
      {
        status: 409,
        body: {
          error: {
            code: "already_done",
            message: "This request already went through.",
            requestId: "req_ad",
          },
        },
        headers: { "x-request-id": "req_ad" },
      },
    ]);
    const err = await c.createApiKey({ name: "ci" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(seen).toHaveLength(1);
    expect(waits).toEqual([]);
    const text = describeError(err);
    expect(text).toContain("(already_done)");
    expect(text).toContain("apidly api-keys revoke ID");
    expect(text).toContain("request id req_ad");
  });
});
