import { describe, expect, it } from "vitest";
import { REVIEW_DOCS, reviewLines } from "./commands-guided.js";

/*
 * A launch that waits for review: the CLI prints the review words, and, when the API's `review.waitHint` says the
 * person can have it start by themselves (verify the e-mail, add money), that step too. Older APIs send no hint.
 */
describe("reviewLines", () => {
  it("keeps the plain review words without a hint", () => {
    const lines = reviewLines("dep_1");
    expect(lines[0]).toContain("up to one business day");
    expect(lines).toContain(`Docs: ${REVIEW_DOCS}`);
    expect(lines.join("\n")).not.toContain("apidly topup");
    expect(reviewLines("dep_1", { message: "x", docs: REVIEW_DOCS })).toEqual(
      lines
    );
  });

  it("prints the person's own next step from the API", () => {
    const message =
      "No one needs to approve this request: the server starts by itself once you add US$10.00 or more to your balance. We check again every minute. Nothing is charged until the server runs.";
    const lines = reviewLines("dep_1", {
      waitHint: { message, topUpMicros: "10000000", verifyEmail: false },
    });
    expect(lines[1]).toBe(message);
    expect(lines[2]).toBe(
      "Add money with `apidly topup 10.00 --accept-terms`."
    );
    expect(lines.at(-1)).toBe(`Docs: ${REVIEW_DOCS}`);
  });

  it("names no top-up command when only the e-mail is missing", () => {
    const lines = reviewLines("dep_1", {
      waitHint: {
        message: "verify your email",
        topUpMicros: null,
        verifyEmail: true,
      },
    });
    expect(lines[1]).toBe("verify your email");
    expect(lines.join("\n")).not.toContain("apidly topup");
  });
});
