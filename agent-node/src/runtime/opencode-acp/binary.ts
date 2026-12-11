import { execFileSync } from "child_process";
import { createHash } from "crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import {
  OPENCODE_V1_PIN,
  acceptedOpencodeVersionsFor,
  isAcceptedOpencodeVersionFor,
  opencodeGenerationSupport,
  type OpencodeGeneration,
} from "../opencode-versions";

/** V1 release pin — derived from the shared supported-versions table (#542). */
export const OPENCODE_DEFAULT_PIN = OPENCODE_V1_PIN;

/**
 * Board #541 — earlier release pins still accepted for one transition window,
 * so a host holding the previous exact install keeps working after upgrading
 * the anet/agent-node pair. Derived from the shared supported-versions table
 * (#542: v1 accepted versions minus the pin), the same table anet's
 * `OPENCODE_TRANSITION_VERSIONS` reads; the launcher prints the upgrade note.
 */
export const OPENCODE_TRANSITION_VERSIONS: readonly string[] = Object.freeze(
  acceptedOpencodeVersionsFor("v1").filter((version) => version !== OPENCODE_DEFAULT_PIN),
);

/** Release pin first, then transition versions. */
export const OPENCODE_ACCEPTED_VERSIONS: readonly string[] = Object.freeze([
  OPENCODE_DEFAULT_PIN,
  ...OPENCODE_TRANSITION_VERSIONS.filter((version) => version !== OPENCODE_DEFAULT_PIN),
]);

export function isAcceptedOpencodeVersion(version: string): boolean {
  return isAcceptedOpencodeVersionFor("v1", version);
}

/** One-line upgrade note when a transition version was admitted, else null. */
export function opencodeTransitionNote(version: string): string | null {
  if (version === OPENCODE_DEFAULT_PIN || !OPENCODE_TRANSITION_VERSIONS.includes(version)) return null;
  return (
    `opencode-ai@${version} is the previous release pin and is still accepted for now; ` +
    `upgrade to the vetted opencode-ai@${OPENCODE_DEFAULT_PIN} with: anet opencode upgrade-pin ${OPENCODE_DEFAULT_PIN}`
  );
}

/** #543 — exact-version admission for any generation. V1 keeps the exact
 *  pre-#543 predicate and message; V2 reads its own table row. */
function isAcceptedVersionForGeneration(generation: OpencodeGeneration, version: string): boolean {
  return generation === "v1" ? isAcceptedOpencodeVersion(version) : isAcceptedOpencodeVersionFor(generation, version);
}

function unsupportedVersionForGeneration(generation: OpencodeGeneration, version: string): Error {
  if (generation === "v1") return unsupportedOpencodeVersion(version);
  const support = opencodeGenerationSupport(generation);
  return new Error(
    `unsupported opencode ${generation} version ${version}; this agent-node accepts only ` +
    `${support.packageName}@${support.acceptedVersions.join(", ") || "(none)"} (${support.status})`,
  );
}

function unsupportedOpencodeVersion(version: string): Error {
  return new Error(
    `unsupported opencode version ${version}; this agent-node is vetted only for ` +
    `opencode-ai@${OPENCODE_DEFAULT_PIN} (transition: ${OPENCODE_TRANSITION_VERSIONS.join(", ") || "none"})`,
  );
}

const WORKSPACE_ROOT_MARKERS = [
  ".git",
  "pnpm-workspace.yaml",
  "lerna.json",
  "nx.json",
  "rush.json",
  "turbo.json",
] as const;

export interface ResolvePinnedOpencodeBinaryOptions {
  /** Canonical launcher-selected path. Must be absolute when present. */
  requestedBinary?: string;
  /** Exact upstream version accepted by the launcher. */
  expectedVersion?: string;
  /** Trusted pre-profile PATH used only when no launcher path was provided. */
  searchPath?: string;
  /** Minimal environment used for the version probe. */
  probeEnv?: NodeJS.ProcessEnv;
  /** Canonical isolated cwd used for every upstream executable invocation. */
  probeCwd?: string;
  /** Paths that must remain disjoint from the installed opencode-ai package.
   *  Production passes both the node workDir and the configured project cwd. */
  forbiddenRoots?: string[];
  /** #543 — upstream generation whose package identity is admitted.
   *  Absent = V1 (`opencode-ai`), exactly the pre-#543 gate. */
  generation?: OpencodeGeneration;
}

export interface RevalidatePinnedOpencodeBinaryOptions {
  expectedVersion?: string;
  forbiddenRoots?: string[];
}

interface FileAttestation {
  dev: string;
  ino: string;
  size: number;
  sha256: string;
}

export interface PinnedOpencodeBinaryAttestation {
  binary: string;
  packageJson?: string;
  expectedVersion: string;
  /** #543 — present only for a non-V1 generation (V1 attestations keep their
   *  pre-#543 shape). Revalidation re-checks the same package identity. */
  generation?: OpencodeGeneration;
  binaryFile: FileAttestation;
  packageJsonFile?: FileAttestation;
  /** Independent local test artifact; never an npm package identity. */
  provenance?: "anet-test-only-artifact";
}

const TEST_ARTIFACT = "/tmp/opencode/anet-4099-test-only-29040e2/cli/cli-linux-x64/bin/opencode";
const TEST_SHA256 = "1cf5fcccf345438316db82d4c63c5df5f5010cc94a8465e1a119f9639c53c786";
const TEST_VERSION = "2.0.22-anet-test.29040e2";

function attestTestArtifact(path: string, forbiddenRoots: string[]): FileAttestation {
  if (process.platform !== "linux" || process.env.ANET_VARIANT_TEST_ONLY !== "1" || path !== TEST_ARTIFACT || realpathSync(path) !== path)
    throw new Error("TEST-ONLY artifact path or opt-in rejected");
  for (const root of forbiddenRoots) {
    if (!root) continue;
    const forbidden = canonicalPathIfPresent(root);
    if (pathIsWithin(forbidden, path) || pathIsWithin(dirname(path), forbidden)) throw new Error("TEST-ONLY artifact overlaps forbidden root");
  }
  assertSafeDirectoryChain(dirname(path));
  const stat = lstatSync(path);
  if (stat.uid !== process.getuid?.() || !opencodeOwnedPathModeIsSafe(stat) || (stat.mode & 0o111) === 0)
    throw new Error("TEST-ONLY artifact owner or mode rejected");
  const file = attestRegularFile(path, "TEST-ONLY artifact", false);
  if (file.sha256 !== TEST_SHA256) throw new Error("TEST-ONLY artifact hash rejected");
  return file;
}

interface OpencodePackageManifest {
  name?: unknown;
  version?: unknown;
  bin?: unknown;
}

/** Keep umask-0002 compatibility only for a non-root uid=gid layout. */
export function opencodeOwnedPathModeIsSafe(
  stat: { uid: number; gid: number; mode: number | bigint },
  runtimeUid = process.getuid?.(),
  runtimeGid = process.getgid?.(),
): boolean {
  if (runtimeUid === undefined) return false;
  if (stat.uid !== runtimeUid && stat.uid !== 0) return false;
  const privateUserGroup = runtimeUid > 0
    && runtimeGid === runtimeUid
    && stat.uid === runtimeUid
    && stat.gid === runtimeUid;
  return (Number(stat.mode) & (privateUserGroup ? 0o002 : 0o022)) === 0;
}

function pathIsWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function canonicalPathIfPresent(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error: any) {
    // A safe-mode project cwd is allowed to be absent because OpenCode runs in
    // the external workspace. Lexical comparison still prevents the package
    // from being installed below that configured path.
    if (error?.code === "ENOENT") return absolute;
    throw new Error(`cannot canonicalize forbidden OpenCode root ${absolute}: ${error?.message || error}`);
  }
}

function pathPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error: any) {
    if (error?.code === "ENOENT") return false;
    // An unstable/unreadable marker is conservatively a boundary.
    return true;
  }
}

function packageJsonDeclaresWorkspace(path: string): boolean {
  if (!pathPresent(path)) return false;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o002) !== 0
      || stat.size <= 0 || stat.size > 1024 * 1024) return true;
    const pkg = JSON.parse(readFileSync(path, "utf8"));
    const workspaces = pkg?.workspaces;
    return Array.isArray(workspaces)
      || Boolean(workspaces && typeof workspaces === "object" && Array.isArray(workspaces.packages));
  } catch {
    return true;
  }
}

/** Current cwd plus every enclosing source-workspace boundary. */
export function discoverOpencodeForbiddenRoots(cwd = process.cwd()): string[] {
  if (!isAbsolute(cwd)) throw new Error("OpenCode project cwd must be absolute");
  const absolute = resolve(cwd);
  let start: string;
  try {
    start = realpathSync(absolute);
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
    // Safe-mode OpenCode deliberately does not need to create the configured
    // project cwd. Canonicalize its nearest existing ancestor so workspace
    // markers still protect a monorepo even when the leaf path is absent.
    let ancestor = dirname(absolute);
    while (!pathPresent(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    const canonicalAncestor = realpathSync(ancestor);
    start = resolve(canonicalAncestor, relative(ancestor, absolute));
  }
  const roots = new Set<string>([start]);
  let current = start;
  while (true) {
    if (WORKSPACE_ROOT_MARKERS.some((name) => pathPresent(join(current, name)))) {
      roots.add(current);
    }
    if (packageJsonDeclaresWorkspace(join(current, "package.json"))) roots.add(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return [...roots];
}

function assertSafeOwnerAndMode(path: string, kind: "file" | "directory", label: string): void {
  const stat = statSync(path);
  const typeSafe = kind === "file" ? stat.isFile() : stat.isDirectory();
  if (!typeSafe || !opencodeOwnedPathModeIsSafe(stat)) {
    throw new Error(`resolved opencode ${label} has unsafe ownership or mode`);
  }
}

function sameIdentity(
  left: { dev: number | bigint; ino: number | bigint },
  right: { dev: number | bigint; ino: number | bigint },
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

interface VerifiedRegularFileDigest {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mode: bigint;
  uid: bigint;
  gid: bigint;
  nlink: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  sha256: string;
}

const LARGE_BINARY_DIGEST_CACHE_MIN_BYTES = 1024n * 1024n;
const LARGE_BINARY_DIGEST_CACHE_MIN_AGE_NS = 1_000_000_000n;
const LARGE_BINARY_DIGEST_CACHE_MAX_ENTRIES = 16;
const verifiedRegularFileDigests = new Map<string, VerifiedRegularFileDigest>();

function matchesVerifiedRegularFileStat(
  stat: {
    dev: bigint;
    ino: bigint;
    size: bigint;
    mode: bigint;
    uid: bigint;
    gid: bigint;
    nlink: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
  },
  cached: VerifiedRegularFileDigest,
): boolean {
  return stat.dev === cached.dev
    && stat.ino === cached.ino
    && stat.size === cached.size
    && stat.mode === cached.mode
    && stat.uid === cached.uid
    && stat.gid === cached.gid
    && stat.nlink === cached.nlink
    && stat.mtimeNs === cached.mtimeNs
    && stat.ctimeNs === cached.ctimeNs;
}

function attestRegularFile(path: string, label: string, allowStatCache = true): FileAttestation {
  const before = lstatSync(path, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new Error(`resolved opencode ${label} is not a canonical regular file`);
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameIdentity(before, opened)) {
      throw new Error(`resolved opencode ${label} changed before attestation`);
    }
    // #5899: Borrowed V1 admission and scoped MCP re-read the host registry on
    // every request (~167 times in a 3-turn batch). Synchronously re-hashing a
    // 170+ MB binary on every call starves the single JS event loop for >12s.
    // Reuse a previously computed digest only for large POSIX binaries whose
    // inode metadata (including kernel-maintained ctimeNs, settled >1s past
    // coarse timer ticks) is unchanged; callers still verify sha256 equality
    // against their attestation so forged digests remain rejected.
    const cacheEligible = allowStatCache
      && process.platform !== "win32"
      && opened.size >= LARGE_BINARY_DIGEST_CACHE_MIN_BYTES;
    if (cacheEligible && (BigInt(Date.now()) * 1_000_000n - opened.ctimeNs) > LARGE_BINARY_DIGEST_CACHE_MIN_AGE_NS) {
      const cached = verifiedRegularFileDigests.get(path);
      if (cached && matchesVerifiedRegularFileStat(opened, cached)) {
        const current = lstatSync(path, { bigint: true });
        if (current.isSymbolicLink() || !current.isFile() || !matchesVerifiedRegularFileStat(current, cached)) {
          throw new Error(`resolved opencode ${label} changed during attestation`);
        }
        return {
          dev: String(opened.dev),
          ino: String(opened.ino),
          size: Number(opened.size),
          sha256: cached.sha256,
        };
      }
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let total = 0n;
    while (true) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
      total += BigInt(count);
    }
    const after = fstatSync(fd, { bigint: true });
    const current = lstatSync(path, { bigint: true });
    if (!sameIdentity(opened, after) || !sameIdentity(after, current)
      || current.isSymbolicLink() || !current.isFile()
      || total !== opened.size || after.size !== opened.size) {
      throw new Error(`resolved opencode ${label} changed during attestation`);
    }
    const sha256 = hash.digest("hex");
    if (
      cacheEligible
      && after.mtimeNs === opened.mtimeNs && after.ctimeNs === opened.ctimeNs
      && current.mtimeNs === opened.mtimeNs && current.ctimeNs === opened.ctimeNs
      && current.mode === opened.mode && current.uid === opened.uid
      && current.gid === opened.gid && current.nlink === opened.nlink
    ) {
      if (verifiedRegularFileDigests.size >= LARGE_BINARY_DIGEST_CACHE_MAX_ENTRIES) {
        const oldest = verifiedRegularFileDigests.keys().next().value;
        if (oldest !== undefined) verifiedRegularFileDigests.delete(oldest);
      }
      verifiedRegularFileDigests.set(path, {
        dev: opened.dev,
        ino: opened.ino,
        size: opened.size,
        mode: opened.mode,
        uid: opened.uid,
        gid: opened.gid,
        nlink: opened.nlink,
        mtimeNs: opened.mtimeNs,
        ctimeNs: opened.ctimeNs,
        sha256,
      });
    }
    return {
      dev: String(opened.dev),
      ino: String(opened.ino),
      size: Number(opened.size),
      sha256,
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function sameFileAttestation(left: FileAttestation, right: FileAttestation): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.sha256 === right.sha256;
}

function assertSafeDirectoryChain(start: string): void {
  let current = start;
  while (true) {
    assertSafeOwnerAndMode(current, "directory", `package directory ${current}`);
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/** True when `packageRoot` is `<…>/node_modules/<packageName>`, scoped names
 *  (`@opencode/cli`) included. For `opencode-ai` this is exactly the pre-#543
 *  two-basename check. */
function isNodeModulesPackageRoot(packageRoot: string, packageName: string): boolean {
  let current = packageRoot;
  for (const segment of packageName.split("/").reverse()) {
    if (basename(current) !== segment) return false;
    current = dirname(current);
  }
  return basename(current) === "node_modules";
}

function resolveCanonicalPackageEntrypoint(
  binary: string,
  expectedVersion: string,
  forbiddenRoots: string[],
  packageName = "opencode-ai",
): string {
  const binDir = dirname(binary);
  const packageRoot = dirname(binDir);
  if (!isNodeModulesPackageRoot(packageRoot, packageName)) {
    throw new Error(`resolved opencode binary is not inside a node_modules/${packageName} wrapper`);
  }
  const expectedBinary = join(packageRoot, "bin", "opencode.exe");
  if (binary !== expectedBinary) {
    throw new Error(`resolved executable is not the canonical ${packageName} bin/opencode.exe entrypoint`);
  }

  for (const root of forbiddenRoots) {
    if (!root) continue;
    const forbidden = canonicalPathIfPresent(root);
    if (pathIsWithin(forbidden, packageRoot) || pathIsWithin(packageRoot, forbidden)) {
      throw new Error(`resolved ${packageName} package overlaps forbidden root: ${forbidden}`);
    }
  }

  assertSafeOwnerAndMode(binary, "file", "binary");
  const binaryStat = statSync(binary);
  if (process.platform !== "win32" && (binaryStat.mode & 0o111) === 0) {
    throw new Error("resolved opencode binary has unsafe ownership or mode");
  }

  const packageJson = join(packageRoot, "package.json");
  let canonicalPackageJson: string;
  try {
    canonicalPackageJson = realpathSync(packageJson);
  } catch (error: any) {
    throw new Error(`resolved ${packageName} package.json is missing: ${error?.message || error}`);
  }
  if (canonicalPackageJson !== packageJson) {
    throw new Error(`resolved ${packageName} package.json must not be a symlink`);
  }
  assertSafeOwnerAndMode(packageJson, "file", "package.json");
  assertSafeDirectoryChain(binDir);

  let manifest: OpencodePackageManifest;
  try {
    manifest = JSON.parse(readFileSync(packageJson, "utf8"));
  } catch (error: any) {
    throw new Error(`resolved ${packageName} package.json is invalid: ${error?.message || error}`);
  }
  const declaredBin = manifest.bin && typeof manifest.bin === "object"
    ? (manifest.bin as Record<string, unknown>).opencode
    : undefined;
  const normalizedBin = typeof declaredBin === "string"
    ? declaredBin.replace(/^\.\//, "")
    : declaredBin;
  if (
    manifest.name !== packageName
    || manifest.version !== expectedVersion
    || normalizedBin !== "bin/opencode.exe"
  ) {
    throw new Error(
      `resolved executable is not ${packageName}@${expectedVersion} with bin.opencode=bin/opencode.exe`,
    );
  }

  return binary;
}

/** PATH 上所有 `opencode` 候选（按顺序，含 npm 风格 shim）。#1611 起按代际逐个试。 */
function commandsFromPath(name: string, searchPath: string): string[] {
  const out: string[] = [];
  for (const dir of searchPath.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (!existsSync(candidate)) continue;
    try {
      const stat = statSync(candidate);
      if (stat.isFile() && (process.platform === "win32" || (stat.mode & 0o111) !== 0)) {
        if (!out.includes(candidate)) out.push(candidate);
      }
    } catch {
      // A concurrently removed PATH entry is simply not a candidate.
    }
  }
  return out;
}

/**
 * Resolve, ownership-check, and version-check the exact file that will be
 * spawned. The returned realpath must be passed verbatim to child_process;
 * callers must never fall back to a bare `opencode` lookup afterwards.
 */
export function resolvePinnedOpencodeBinaryAttestation(
  opts: ResolvePinnedOpencodeBinaryOptions = {},
): PinnedOpencodeBinaryAttestation {
  const generation = opts.generation ?? "v1";
  if (generation === "v2" && process.env.ANET_VARIANT_TEST_ONLY === "1" && opts.requestedBinary === TEST_ARTIFACT && opts.expectedVersion === undefined) {
    const file = attestTestArtifact(opts.requestedBinary, opts.forbiddenRoots ?? []);
    const raw = execFileSync(TEST_ARTIFACT, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, env: opts.probeEnv, cwd: opts.probeCwd }).trim();
    if (raw !== TEST_VERSION && raw !== `opencode v${TEST_VERSION}`) throw new Error("TEST-ONLY artifact version rejected");
    return { binary: TEST_ARTIFACT, expectedVersion: TEST_VERSION, generation: "v2", provenance: "anet-test-only-artifact", binaryFile: file };
  }
  if (opts.expectedVersion === undefined) {
    // No launcher-selected version (direct agent-node start): admit the
    // release pin, else a transition version, each through the full gate.
    let firstError: unknown;
    const candidates = generation === "v1" ? OPENCODE_ACCEPTED_VERSIONS : acceptedOpencodeVersionsFor(generation);
    if (candidates.length === 0) throw unsupportedVersionForGeneration(generation, "(none)");
    for (const version of candidates) {
      try {
        return resolvePinnedOpencodeBinaryAttestation({ ...opts, expectedVersion: version });
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    }
    throw firstError;
  }
  const expectedVersion = opts.expectedVersion;
  if (!isAcceptedVersionForGeneration(generation, expectedVersion)) {
    throw unsupportedVersionForGeneration(generation, expectedVersion);
  }
  const packageName = opencodeGenerationSupport(generation).packageName;

  const attestCandidate = (candidate: string): PinnedOpencodeBinaryAttestation => {
    const binary = realpathSync(candidate);
    resolveCanonicalPackageEntrypoint(binary, expectedVersion, opts.forbiddenRoots ?? [], packageName);
    const packageJson = join(dirname(dirname(binary)), "package.json");
    const binaryFile = attestRegularFile(binary, "binary");
    const packageJsonFile = attestRegularFile(packageJson, "package.json");

    let raw: string;
    try {
      raw = execFileSync(binary, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
        env: opts.probeEnv,
        cwd: opts.probeCwd,
      }).trim();
    } catch (error: any) {
      throw new Error(`opencode version probe failed: ${error?.message || error}`);
    }
    // V1 prints a bare semver ("1.18.34"); V2 prints "opencode v2.0.22".
    const found = raw.match(/(\d+\.\d+\.\d+)/)?.[1] ?? raw;
    if (found !== expectedVersion) {
      throw new Error(`expected ${packageName}@${expectedVersion}; resolved binary reports ${found || "no version"}`);
    }
    return generation === "v1"
      ? { binary, packageJson, expectedVersion, binaryFile, packageJsonFile }
      : { binary, packageJson, expectedVersion, binaryFile, packageJsonFile, generation };
  };

  if (opts.requestedBinary) {
    if (!isAbsolute(opts.requestedBinary)) {
      throw new Error("ANET_OPENCODE_BIN must be an absolute path");
    }
    return attestCandidate(opts.requestedBinary);
  }

  // #1611 — 同一台机器可能同时装着 V1 与 V2 两份 opencode。PATH 第一命中未必是要的
  // 那一代，所以按 PATH 顺序逐个做完整 attestation（包身份 + 精确版本），取第一个
  // 通过 expectedVersion 的；都不通过就把第一条错误原样抛出（错误信息不变）。
  const candidates = commandsFromPath("opencode", opts.searchPath ?? "");
  if (candidates.length === 0) throw new Error(`opencode not found on the trusted launch PATH`);
  let firstError: unknown;
  for (const candidate of candidates) {
    try {
      return attestCandidate(candidate);
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }
  throw firstError;
}

export function resolvePinnedOpencodeBinary(
  opts: ResolvePinnedOpencodeBinaryOptions = {},
): string {
  return resolvePinnedOpencodeBinaryAttestation(opts).binary;
}

/**
 * Re-check the exact package/path immediately before ACP spawn without
 * executing it. The version probe must run earlier in a credential-free
 * launch root; calling the binary again with the runtime environment would
 * hand an unaccepted candidate the selected vendor key.
 */
export function revalidatePinnedOpencodeBinary(
  attestation: PinnedOpencodeBinaryAttestation,
  opts: RevalidatePinnedOpencodeBinaryOptions = {},
): string {
  const expectedVersion = opts.expectedVersion ?? attestation.expectedVersion;
  const generation = attestation.generation ?? "v1";
  if (attestation.provenance === "anet-test-only-artifact") {
    if (generation !== "v2" || expectedVersion !== TEST_VERSION || attestation.expectedVersion !== TEST_VERSION) throw new Error("TEST-ONLY artifact identity changed");
    const current = attestTestArtifact(attestation.binary, opts.forbiddenRoots ?? []);
    if (!sameFileAttestation(attestation.binaryFile, current)) throw new Error("TEST-ONLY artifact changed after probe");
    return attestation.binary;
  }
  if (!isAcceptedVersionForGeneration(generation, expectedVersion)) {
    throw unsupportedVersionForGeneration(generation, expectedVersion);
  }
  if (attestation.expectedVersion !== expectedVersion) {
    throw new Error("resolved opencode attestation version changed after probe");
  }
  if (!isAbsolute(attestation.binary)) {
    throw new Error("resolved opencode binary must remain absolute");
  }
  const canonical = realpathSync(attestation.binary);
  if (canonical !== attestation.binary) {
    throw new Error("resolved opencode binary path changed after version probe");
  }
  resolveCanonicalPackageEntrypoint(
    canonical,
    expectedVersion,
    opts.forbiddenRoots ?? [],
    opencodeGenerationSupport(generation).packageName,
  );
  const currentBinary = attestRegularFile(canonical, "binary");
  if (!attestation.packageJson || !attestation.packageJsonFile) throw new Error("resolved opencode package identity is missing");
  const currentPackageJson = attestRegularFile(attestation.packageJson, "package.json");
  if (!sameFileAttestation(attestation.binaryFile, currentBinary)
    || !sameFileAttestation(attestation.packageJsonFile, currentPackageJson)) {
    throw new Error("resolved opencode package bytes changed after version probe");
  }
  return canonical;
}
