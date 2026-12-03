import { describe, expect, it } from "vitest";
import { loginPairs } from "./commands.js";

describe("loginPairs (sign-in lines of `servers get`)", () => {
  it("prints user and password for an app with an account", () => {
    expect(
      loginPairs({
        kind: "password",
        user: "admin@example.com",
        password: "pw",
        source: "platform",
      })
    ).toEqual([
      ["Sign-in user", "admin@example.com"],
      ["Sign-in password", "pw"],
    ]);
  });

  it("prints only the password for a password-only app", () => {
    expect(
      loginPairs({ kind: "password", user: null, password: "pw" })
    ).toEqual([["Sign-in password", "pw"]]);
  });

  it("prints the API key", () => {
    expect(loginPairs({ kind: "apikey", key: "k" })).toEqual([
      ["API key", "k"],
    ]);
  });

  it("says so for an open app and prints nothing when the platform does not know the secret", () => {
    expect(loginPairs({ kind: "open" })[0]?.[1]).toMatch(/anyone/);
    expect(loginPairs({ kind: "apikey", key: null })).toEqual([]);
    expect(loginPairs({ kind: "password", user: "a", password: null })).toEqual(
      [["Sign-in user", "a"]]
    );
    expect(loginPairs({ kind: "token" })).toEqual([]);
    expect(loginPairs(null)).toEqual([]);
  });
});
