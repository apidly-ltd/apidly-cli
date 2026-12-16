import { describe, expect, it } from "vitest";
import { buildConstraints } from "./helpers.js";

describe("hardware needs: CPU family, disk and PCIe speed, fixed address", () => {
  it("maps the flags to the API's constraint fields", () => {
    expect(
      buildConstraints({
        cpu: "amd-epyc",
        "min-disk-speed": "2000",
        "min-pcie": "12.5",
        "static-ip": true,
      })
    ).toEqual({
      cpuFamily: "amd-epyc",
      minDiskBandwidthMBps: 2000,
      minPcieBandwidthGBps: 12.5,
      staticIp: true,
    });
  });

  it("refuses values the API would refuse", () => {
    expect(() => buildConstraints({ cpu: "arm" })).toThrow(/--cpu/);
    expect(() => buildConstraints({ "min-pcie": "0" })).toThrow(/--min-pcie/);
    expect(() => buildConstraints({ "min-pcie": "x" })).toThrow(/--min-pcie/);
    expect(() => buildConstraints({ "min-disk-speed": "0" })).toThrow();
  });

  it("leaves the fields out when the flags are not set", () => {
    expect(buildConstraints({ "static-ip": false })).toBeUndefined();
  });

  it("refuses every other bad flag with its own name in the message", () => {
    expect(() => buildConstraints({ region: "moon" })).toThrow(/--region/);
    expect(() => buildConstraints({ hosting: "home" })).toThrow(/--hosting/);
    expect(() => buildConstraints({ reliability: "low" })).toThrow(
      /--reliability/
    );
    expect(() => buildConstraints({ "min-pcie": "1001" })).toThrow(
      /--min-pcie/
    );
    expect(() => buildConstraints({ "min-cpu": "0" })).toThrow(/--min-cpu/);
    expect(() => buildConstraints({ "min-cuda": "10" })).toThrow(/--min-cuda/);
  });

  it("accepts the bounds and maps the plain flags", () => {
    expect(
      buildConstraints({
        region: "eu",
        hosting: "enhanced",
        reliability: "high",
        "min-pcie": "0.1",
        "min-cuda": "11",
        "direct-ports": true,
      })
    ).toEqual({
      region: "eu",
      hosting: "enhanced",
      reliability: "high",
      minPcieBandwidthGBps: 0.1,
      minCudaMajor: 11,
      directPorts: true,
    });
  });

  it("reads the old hosting names as deprecated aliases of the tiers", () => {
    expect(buildConstraints({ hosting: "datacenter" })).toEqual({
      hosting: "enhanced",
    });
    expect(buildConstraints({ hosting: "Independent" })).toEqual({
      hosting: "standard",
    });
    expect(() => buildConstraints({ hosting: "any" })).toThrow(
      "--hosting must be enhanced or standard."
    );
  });
});
