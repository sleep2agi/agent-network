import { describe, expect, test } from "bun:test";
import { parseVmStatAvailableBytes } from "./host-telemetry";

// 2026-12-06: a 64 GB Mac reported mem_avail_gb=0.1 because os.freemem() counts only
// "Pages free". Available memory on macOS = free + inactive (reclaimable file cache).
const SAMPLE = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               40616.
Pages active:                           1310000.
Pages inactive:                          900000.
Pages speculative:                         5000.
Pages throttled:                              0.
Pages wired down:                        400000.
Pages purgeable:                         127000.
File-backed pages:                       945000.
`;

describe("parseVmStatAvailableBytes", () => {
  test("adds free and inactive pages at the reported page size", () => {
    expect(parseVmStatAvailableBytes(SAMPLE)).toBe((40616 + 900000) * 16384);
  });

  test("works with 4 KiB pages (Intel Macs)", () => {
    const intel = SAMPLE.replace("16384", "4096");
    expect(parseVmStatAvailableBytes(intel)).toBe((40616 + 900000) * 4096);
  });

  test("returns null when a counter or the page size is missing", () => {
    expect(parseVmStatAvailableBytes(SAMPLE.replace(/^Pages inactive:.*$/m, ""))).toBeNull();
    expect(parseVmStatAvailableBytes(SAMPLE.replace(/page size of \d+ bytes/, ""))).toBeNull();
    expect(parseVmStatAvailableBytes("")).toBeNull();
  });

  test("does not confuse 'Pages free' with other lines", () => {
    const out = parseVmStatAvailableBytes(SAMPLE);
    expect(out).not.toBe((40616 + 127000) * 16384);
  });
});
