import { describe, expect, it, vi } from "vitest";
import { createClient, pathSegment, subPath } from "./client.js";
import { exitCodeFor, UsageError } from "./errors.js";

// An id placed in the URL path must never move the path: `apidly ssh-keys get ..` used to request /api/v1/.
const make = () => {
  const fetch = vi.fn(
    async (/** @type {unknown} */ _url, /** @type {unknown} */ _init) =>
      new Response("{}", { status: 200 })
  );
  const c = createClient({
    apiUrl: "https://t.test",
    apiKey: "apc_live_x",
    fetch: /** @type {any} */ (fetch),
    sleep: async () => undefined,
  });
  return { c, fetch };
};

describe("path segments", () => {
  it.each([".", "..", "", "a/b", "a\\b", "%2e%2e", "%2E", "a%2Fb", "%5C"])(
    "refuses the id %j before any request, as a usage error",
    async (bad) => {
      const { c, fetch } = make();
      const err = await (async () => c.sshKey(bad))().catch((e) => e);
      expect(err).toBeInstanceOf(UsageError);
      expect(err.message).toMatch(
        /cannot be empty, "\." or "\.\.", or contain a slash/
      );
      expect(exitCodeFor(err)).toBe(2);
      await expect((async () => c.deleteSshKey(bad))()).rejects.toThrow(
        UsageError
      );
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("still encodes an ordinary id", async () => {
    const { c, fetch } = make();
    await c.sshKey("ssh 1?x");
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "https://t.test/api/v1/ssh-keys/ssh%201%3Fx"
    );
    expect(pathSegment("...")).toBe("...");
    expect(pathSegment("a.b")).toBe("a.b");
  });

  it("refuses a dot part in a forwarded endpoint path, keeps the rest", async () => {
    expect(subPath("v1/chat/completions")).toBe("v1/chat/completions");
    expect(subPath("v1//x/")).toBe("v1//x/");
    for (const bad of [
      "..",
      "v1/../admin",
      "./x",
      "v1/%2e%2e/x",
      "a%2F..%2Fb",
    ]) {
      expect(() => subPath(bad)).toThrow(UsageError);
    }
    const { c, fetch } = make();
    await expect(
      (async () => c.invoke("ep_1", "../../servers"))()
    ).rejects.toThrow(UsageError);
    await expect((async () => c.invoke("..", "v1/models"))()).rejects.toThrow(
      UsageError
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
