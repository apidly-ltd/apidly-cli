import { describe, expect, it } from "vitest";
import {
  constraintsOf,
  constraintsToFile,
  lineOf,
  loadSpec,
  problemsError,
} from "./iac-validate.js";

const VALID = [
  "version: 1",
  "stack: demo",
  "servers:",
  "  - label: web",
  "    template: ubuntu-24.04",
  "    plan: cpu-small",
  "    disk_gb: 40",
  "    constraints:",
  "      region: eu",
  "      min_ram_gb: 8",
  "      static_ip: true",
  "",
].join("\n");

describe("lineOf", () => {
  const lines = new Map([
    ["servers", 3],
    ["servers[0]", 4],
    ["servers[0].disk_gb", 7],
  ]);

  it("returns the 1-based line of a nested path", () => {
    expect(lineOf(lines, "servers[0].disk_gb")).toBe(7);
    expect(lineOf(lines, "servers")).toBe(3);
  });

  it("falls back to the nearest parent for a missing path", () => {
    expect(lineOf(lines, "servers[0].missing")).toBe(4);
    expect(lineOf(lines, "servers[9].disk_gb")).toBe(3);
  });

  it("returns 0 when no ancestor has a line", () => {
    expect(lineOf(lines, "volumes")).toBe(0);
    expect(lineOf(new Map(), "anything.at.all")).toBe(0);
  });
});

describe("constraints round-trip", () => {
  it("constraintsOf then constraintsToFile returns the original block", () => {
    const file = {
      region: "eu",
      hosting: "datacenter",
      min_cpu_cores: 4,
      min_ram_gb: 8,
      direct_ports: true,
      static_ip: true,
    };
    expect(constraintsToFile(constraintsOf(file))).toEqual(file);
  });

  it("drops unknown keys and false values, and is null when empty", () => {
    expect(constraintsOf({ region: "eu", static_ip: false, nope: 1 })).toEqual({
      region: "eu",
    });
    expect(constraintsOf({})).toBeNull();
    expect(constraintsOf(undefined)).toBeNull();
    expect(constraintsToFile({})).toBeNull();
    expect(constraintsToFile(null)).toBeNull();
  });
});

describe("loadSpec", () => {
  it("parses a valid document into a spec with line numbers", () => {
    const spec = loadSpec(VALID, "apidly.yaml");
    expect(spec.stack).toBe("demo");
    expect(spec.tag).toBe("apidly-stack:demo");
    expect(spec.servers).toHaveLength(1);
    expect(spec.servers[0]).toMatchObject({
      label: "web",
      template: "ubuntu-24.04",
      plan: "cpu-small",
      diskGb: 40,
      constraints: { region: "eu", minRamGb: 8, staticIp: true },
    });
    expect(lineOf(spec.lines, "servers[0].disk_gb")).toBe(7);
  });

  it("reports an unknown key with its line", () => {
    const doc = "version: 1\nstack: demo\nbogus_key: 1\n";
    expect(() => loadSpec(doc, "apidly.yaml")).toThrow(
      "apidly.yaml:3: bogus_key: is not a key this file understands",
    );
  });

  it("reports a wrong-typed value with its line", () => {
    const doc = VALID.replace("disk_gb: 40", "disk_gb: lots");
    expect(() => loadSpec(doc, "apidly.yaml")).toThrow(
      "apidly.yaml:7: servers[0].disk_gb: must be a whole number",
    );
  });
});

describe("problemsError", () => {
  it("puts one problem per line, line number first", () => {
    const err = problemsError(
      "apidly.yaml",
      new Map([
        ["a", 2],
        ["b", 5],
      ]),
      [
        { path: "a", message: "is wrong" },
        { path: "b.c", message: "is also wrong" },
      ],
    );
    expect(err.message).toBe(
      [
        "apidly.yaml has 2 problems:",
        "  apidly.yaml:2: a: is wrong",
        "  apidly.yaml:5: b.c: is also wrong",
        "Nothing was changed.",
      ].join("\n"),
    );
  });

  it("uses the singular for one problem and caps the list at 20", () => {
    const one = problemsError("apidly.yaml", new Map(), [
      { path: "", message: "is not a document" },
    ]);
    expect(one.message).toContain("apidly.yaml has a problem:");
    expect(one.message).toContain("  apidly.yaml: is not a document");

    const many = problemsError(
      "apidly.yaml",
      new Map(),
      Array.from({ length: 23 }, (_, i) => ({
        path: `k${i}`,
        message: "is wrong",
      })),
    );
    expect(many.message).toContain("apidly.yaml has 23 problems:");
    expect(many.message).toContain("  ... and 3 more");
    expect(many.message).not.toContain("k22");
  });
});
