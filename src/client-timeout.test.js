import { describe, expect, it } from "vitest";
import { createClient } from "./client.js";
import { describeError } from "./errors.js";

/** A fetch that never answers unless its signal fires. */
function hangingFetch(/** @type {{ n: number }} */ count) {
  return /** @type {typeof fetch} */ (
    /** @type {unknown} */ (
      (/** @type {any} */ _url, /** @type {any} */ init) => {
        count.n++;
        return new Promise((_res, rej) => {
          init?.signal?.addEventListener("abort", () =>
            rej(init.signal.reason)
          );
        });
      }
    )
  );
}

describe("request timeout", () => {
  it("gives up on a server that never answers, says so and what to do", async () => {
    const count = { n: 0 };
    const c = createClient({
      apiUrl: "http://x.test",
      apiKey: "k",
      fetch: hangingFetch(count),
      sleep: async () => {},
      timeoutMs: 20,
    });
    const err = await c.me().catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    // A read is retried like a dropped connection.
    expect(count.n).toBe(3);
    const text = describeError(err, { apiUrl: "http://x.test" });
    expect(text).toContain("http://x.test");
    expect(text).toMatch(/did not answer/i);
    expect(text).toMatch(/try again/i);
  });

  it("does not repeat a write that has no idempotency key", async () => {
    const count = { n: 0 };
    const c = createClient({
      apiUrl: "http://x.test",
      apiKey: "k",
      fetch: hangingFetch(count),
      sleep: async () => {},
      timeoutMs: 20,
    });
    await c.request("POST", "/servers", { body: {} }).catch(() => {});
    expect(count.n).toBe(1);
  });
});

describe("answers that are not the API's", () => {
  /** @param {number} status @param {string} body @param {string} type */
  const answering = (status, body, type) =>
    /** @type {typeof fetch} */ (
      /** @type {unknown} */ (
        async () =>
          new Response(body, {
            status,
            headers: { "content-type": type },
          })
      )
    );
  const make = (/** @type {typeof globalThis.fetch} */ fetchImpl) =>
    createClient({
      apiUrl: "http://x.test",
      apiKey: "k",
      fetch: fetchImpl,
      sleep: async () => {},
    });

  it("a 2xx that is not JSON names the address instead of failing on a missing field", async () => {
    const err = await make(answering(200, "<html>Sign in</html>", "text/html"))
      .me()
      .catch((e) => e);
    const text = describeError(err, { apiUrl: "http://x.test" });
    expect(text).toContain("not JSON");
    expect(text).toContain("http://x.test");
    expect(text).not.toContain("destructure");
  });

  it("a bare 401 does not say to retry; a bare 400 asks for a check; a 503 says retry", async () => {
    const say = async (/** @type {number} */ status) =>
      (
        await make(answering(status, "", "text/plain"))
          .request("POST", "/x", { body: {} })
          .catch((e) => e)
      ).message;
    expect(await say(401)).not.toContain("Retry in a moment");
    expect(await say(401)).toContain("API key");
    expect(await say(400)).toContain("Check the request");
    expect(await say(503)).toContain("Retry in a moment");
  });
});
