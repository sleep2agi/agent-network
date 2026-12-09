#!/usr/bin/env node
/**
 * SemVer 2.0.0 §11 strict precedence comparison (`target > cur`).
 *
 * Used by `.github/workflows/promote-latest.yml` Gate 3 to prevent
 * downgrade/no-op promotes while allowing a stable release (e.g. `2.3.0`)
 * to promote over its own pre-release (`2.3.0-preview.221`).
 *
 * CLI usage:
 *   node .github/scripts/semver-gt.mjs --selftest
 *   node .github/scripts/semver-gt.mjs <cur> <target>
 *
 * Exit codes:
 *   0 — target > cur (or --selftest passed)
 *   1 — target <= cur (or --selftest failed)
 *   2 — invalid CLI arguments or invalid SemVer 2.0.0 input (fail-closed)
 */

import { pathToFileURL } from "node:url";

// SemVer 2.0.0 official grammar (https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string)
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const NUMERIC_IDENT_RE = /^\d+$/;

/**
 * Parse a strict SemVer 2.0.0 version string.
 * Build metadata (`+...`) is validated by grammar and ignored for precedence (§10).
 */
export function parseSemver(raw) {
  if (typeof raw !== "string") {
    throw new Error(`Invalid SemVer (not a string): ${String(raw)}`);
  }
  const match = SEMVER_RE.exec(raw);
  if (!match) {
    throw new Error(`Invalid SemVer 2.0.0 version: ${JSON.stringify(raw)}`);
  }
  const major = BigInt(match[1]);
  const minor = BigInt(match[2]);
  const patch = BigInt(match[3]);
  const prerelease = match[4] ? match[4].split(".") : [];
  return { major, minor, patch, prerelease };
}

/**
 * Compare two SemVer 2.0.0 versions per §11.
 * Returns -1 if a < b, 0 if a == b (ignoring build metadata), 1 if a > b.
 */
export function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);

  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;

  // §11.3: When major, minor, and patch are equal, a pre-release version has
  // lower precedence than a normal version.
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  // §11.4: Compare each dot-separated pre-release identifier from left to right.
  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const x = aPre[i];
    const y = bPre[i];
    if (x === y) continue;

    const xNum = NUMERIC_IDENT_RE.test(x);
    const yNum = NUMERIC_IDENT_RE.test(y);

    // §11.4.1: Numeric identifiers are compared numerically.
    if (xNum && yNum) {
      const xi = BigInt(x);
      const yi = BigInt(y);
      if (xi !== yi) return xi > yi ? 1 : -1;
      continue;
    }
    // §11.4.3: Numeric identifiers always have lower precedence than non-numeric.
    if (xNum !== yNum) return xNum ? -1 : 1;

    // §11.4.2: Non-numeric identifiers are compared lexically in ASCII sort order.
    return x > y ? 1 : -1;
  }

  // §11.4.4: Larger set of pre-release fields has higher precedence if prefix equal.
  if (aPre.length !== bPre.length) return aPre.length > bPre.length ? 1 : -1;
  return 0;
}

/** Return true iff target > cur under SemVer 2.0.0 §11. */
export function isSemverGt(cur, target) {
  return compareSemver(target, cur) > 0;
}

export function selftest() {
  const checks = [];
  const check = (name, ok, detail = "") => {
    checks.push({ name, ok, detail });
  };

  // Real promote-latest.yml stable-over-preview transitions
  check("0.9.0 > 0.9.0-preview.280", isSemverGt("0.9.0-preview.280", "0.9.0") === true);
  check("2.5.0 > 2.5.0-preview.187", isSemverGt("2.5.0-preview.187", "2.5.0") === true);
  check("2.3.0 > 2.3.0-preview.221", isSemverGt("2.3.0-preview.221", "2.3.0") === true);

  // Reverse (downgrade from stable to preview) must be rejected
  check("0.9.0-preview.280 <= 0.9.0", isSemverGt("0.9.0", "0.9.0-preview.280") === false);
  check("2.5.0-preview.187 <= 2.5.0", isSemverGt("2.5.0", "2.5.0-preview.187") === false);
  check("2.3.0-preview.221 <= 2.3.0", isSemverGt("2.3.0", "2.3.0-preview.221") === false);

  // Core numeric ordering (not lexical)
  check("0.10.0 > 0.9.0", isSemverGt("0.9.0", "0.10.0") === true);
  check("0.9.0 <= 0.10.0", isSemverGt("0.10.0", "0.9.0") === false);
  check("2.0.0-alpha.1 > 1.9.9", isSemverGt("1.9.9", "2.0.0-alpha.1") === true);
  check("1.0.1 > 1.0.0", isSemverGt("1.0.0", "1.0.1") === true);
  check("1.0.0 <= 1.0.1", isSemverGt("1.0.1", "1.0.0") === false);

  // Pre-release numeric vs numeric
  check("2.3.0-preview.10 > 2.3.0-preview.9", isSemverGt("2.3.0-preview.9", "2.3.0-preview.10") === true);
  check("2.3.0-preview.284 > 2.3.0-preview.221", isSemverGt("2.3.0-preview.221", "2.3.0-preview.284") === true);
  check("2.3.0-preview.221 <= 2.3.0-preview.284", isSemverGt("2.3.0-preview.284", "2.3.0-preview.221") === false);

  // Pre-release numeric < non-numeric (§11.4.3)
  check("1.0.0-alpha > 1.0.0-1", isSemverGt("1.0.0-1", "1.0.0-alpha") === true);
  check("1.0.0-1 <= 1.0.0-alpha", isSemverGt("1.0.0-alpha", "1.0.0-1") === false);
  check("1.0.0-alpha.beta > 1.0.0-alpha.1", isSemverGt("1.0.0-alpha.1", "1.0.0-alpha.beta") === true);

  // Pre-release length tie-breaker (§11.4.4)
  check("1.0.0-alpha.1 > 1.0.0-alpha", isSemverGt("1.0.0-alpha", "1.0.0-alpha.1") === true);
  check("1.0.0-alpha <= 1.0.0-alpha.1", isSemverGt("1.0.0-alpha.1", "1.0.0-alpha") === false);

  // SemVer 2.0.0 §11.4 canonical precedence chain (all ordered pairs)
  const chain = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
  ];
  let chainOk = true;
  let chainDetail = "";
  for (let i = 0; i < chain.length; i++) {
    for (let j = 0; j < chain.length; j++) {
      const expected = j > i;
      const got = isSemverGt(chain[i], chain[j]);
      if (got !== expected) {
        chainOk = false;
        chainDetail = `isSemverGt(${chain[i]}, ${chain[j]})=${got}, expected ${expected}`;
        break;
      }
    }
    if (!chainOk) break;
  }
  check("SemVer 2.0.0 §11.4 full canonical chain", chainOk, chainDetail);

  // Equality returns false (no-op promote rejected)
  check("equal stable returns false", isSemverGt("2.3.0", "2.3.0") === false);
  check("equal preview returns false", isSemverGt("2.3.0-preview.221", "2.3.0-preview.221") === false);

  // Build metadata ignored (§10)
  check("build metadata only diff returns false", isSemverGt("1.0.0+build.1", "1.0.0+build.2") === false);
  check("build metadata vs bare equal returns false", isSemverGt("1.0.0+20130313144700", "1.0.0") === false);
  check("build metadata does not block stable > preview", isSemverGt("1.0.0-alpha+001", "1.0.0+21AF26D3") === true);
  check("build metadata does not block preview bump", isSemverGt("1.0.0-preview.1+sha.aaa", "1.0.0-preview.2+sha.bbb") === true);

  // Invalid SemVer inputs fail closed
  for (const bad of ["", "1.0", "v1.0.0", "01.0.0", "1.0.0-", "1.0.0-01", "1.0.0+", "not-a-version"]) {
    let threw = false;
    try {
      parseSemver(bad);
    } catch {
      threw = true;
    }
    check(`rejects invalid SemVer ${JSON.stringify(bad)}`, threw);
  }

  let badCount = 0;
  for (const c of checks) {
    if (!c.ok) badCount++;
    console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${!c.ok && c.detail ? `   [${c.detail}]` : ""}`);
  }
  console.log(`selftest: ${checks.length - badCount}/${checks.length} ok`);
  return badCount ? 1 : 0;
}

function main(argv) {
  if (argv.length === 1 && argv[0] === "--selftest") {
    return selftest();
  }
  if (argv.length !== 2) {
    console.error("Usage: node .github/scripts/semver-gt.mjs --selftest | <cur> <target>");
    return 2;
  }
  try {
    return isSemverGt(argv[0], argv[1]) ? 0 : 1;
  } catch (err) {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
