import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const RUN_E2E_SH = join(REPO_ROOT, "scripts", "isolation-fixture", "run-e2e.sh");

function runFixture(extraEnv: Record<string, string> = {}) {
  const metaDir = mkdtempSync(join(tmpdir(), "iso-e2e-meta-"));
  const metaPath = join(metaDir, "meta.json");
  try {
    const res = spawnSync("bash", [RUN_E2E_SH], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        E2E_META_OUT: metaPath,
        ...extraEnv,
      },
      encoding: "utf8",
      timeout: 45_000,
    });
    const meta = existsSync(metaPath)
      ? (JSON.parse(readFileSync(metaPath, "utf8")) as { root: string; pid: number; port: number })
      : null;
    return {
      status: res.status,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      meta,
    };
  } finally {
    rmSync(metaDir, { recursive: true, force: true });
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("#4801 (#4063-A2) scripts/isolation-fixture local isolated Hub e2e", () => {
  test("passes N1 / N2 / N4 and immediate revocation end-to-end with 100% EXIT cleanup", () => {
    const run = runFixture();
    expect(run.status).toBe(0);
    expect(run.meta).not.toBeNull();
    // Ephemeral port must never touch production :9200
    expect(run.meta!.port).toBeGreaterThan(0);
    expect(run.meta!.port).not.toBe(9200);
    // trap EXIT must have killed the local Hub child and removed the temp ROOT dir
    expect(isPidAlive(run.meta!.pid)).toBe(false);
    expect(existsSync(run.meta!.root)).toBe(false);

    // Every required scenario must report cmd + expected + actual evidence
    for (const id of [
      "SETUP-CAP",
      "BASELINE",
      "N1a",
      "N1b",
      "N1c",
      "N1d",
      "N2a",
      "N2b",
      "N2c",
      "N4a",
      "N4b",
      "N4c",
      "REVOKE-1a",
      "REVOKE-1b",
      "REVOKE-2",
    ]) {
      expect(run.stdout).toContain(`[PASS] ${id}`);
    }
    expect(run.stdout).toContain("cmd:");
    expect(run.stdout).toContain("expected:");
    expect(run.stdout).toContain("actual:");
    expect(run.stdout).toContain("B_backend_delta=0");
    expect(run.stdout).toContain("15 passed, 0 failed");
  }, 45_000);

  test("counter-example mutation: authorized ownerB in N1b slot fails loudly with raw JSON and still cleans up", () => {
    const run = runFixture({ ISOLATION_FIXTURE_MUTATE: "n1b-use-owner-b" });
    expect(run.status).toBe(1);
    expect(run.meta).not.toBeNull();
    // Even on failure, trap EXIT must kill local Hub and remove temp ROOT
    expect(isPidAlive(run.meta!.pid)).toBe(false);
    expect(existsSync(run.meta!.root)).toBe(false);

    // Failure output must name the failed check and include actual HTTP 200 raw JSON (not just exit code)
    expect(run.stderr).toContain("[FAIL] N1b");
    expect(run.stderr).toContain("expected:");
    expect(run.stderr).toContain("actual:   HTTP 200");
    expect(run.stderr).toContain('"ok":true');
    expect(run.stdout).toContain("14 passed, 1 failed");
  }, 45_000);
});
