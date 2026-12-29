import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { errorText, hubErrorText, redactSecrets } from "./cli-errors";

export const MAX_HUB_BUNDLE_BYTES = 50 * 1024 * 1024; // 50 MiB (matches server/src/hub-export-import.ts)
export const HUB_BUNDLE_FORMAT = "anet-hub-bundle.v1";

export type HubExportScope = "network" | "hub";
export type HubImportMode = "merge" | "replace";

export interface HubExportOptions {
  hub?: string;
  token?: string;
  output?: string;
  network?: string;
  scope: HubExportScope;
  includeTasks: boolean;
  maxTasks?: number;
  asJson: boolean;
}

export interface HubImportOptions {
  file: string;
  hub?: string;
  token?: string;
  network?: string;
  sourceNetwork?: string;
  mode: HubImportMode;
  dryRun: boolean;
  yes: boolean;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface HubSecretKeyToRefill {
  key_name: string;
  delivery_mode: string;
  description: string | null;
  group_name: string | null;
  grant_targets: string[];
}

export interface HubImportConflict {
  entity: string;
  id: string;
  reason: string;
}

export interface HubImportResponse {
  ok: true;
  dry_run: boolean;
  mode: HubImportMode;
  target_network_id: string;
  source_scope: "network" | "hub";
  source_network_id: string | null;
  bundle_format: string;
  bundle_sha256: string;
  summary: Record<string, number>;
  imported?: Record<string, number>;
  skipped?: Record<string, number>;
  plan?: {
    to_import: Record<string, number>;
    to_skip: Record<string, number>;
  };
  secret_keys_to_refill: HubSecretKeyToRefill[];
  conflicts: HubImportConflict[];
  warnings: string[];
}

export interface HubCommandDeps {
  env?: Record<string, string | undefined>;
  globalConfig?: Record<string, unknown>;
  fetchFn?: typeof fetch;
  cwd?: string;
  now?: () => Date;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

export interface HubCommandOutcome {
  exitCode: 0 | 1 | 2;
  outputPath?: string;
  bytesWritten?: number;
  fileSha256?: string;
  bundleSha256?: string | null;
  importResult?: HubImportResponse;
}

// ── Argument parsing ────────────────────────────────────────────────────────

function readFlagValue(argv: string[], index: number, flagName: string): { value: string; nextIndex: number } | { error: string } {
  const next = argv[index + 1];
  if (next === undefined || next === "") {
    return { error: `Missing value for ${flagName}` };
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseHubExportArgs(argv: string[]): ParseResult<HubExportOptions> {
  const opts: HubExportOptions = {
    scope: "network",
    includeTasks: true,
    asJson: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--hub") {
      const r = readFlagValue(argv, i, arg);
      if ("error" in r) return { ok: false, error: r.error };
      opts.hub = r.value;
      i = r.nextIndex;
    } else if (arg.startsWith("--hub=")) {
      const v = arg.slice("--hub=".length);
      if (!v) return { ok: false, error: "Missing value for --hub" };
      opts.hub = v;
    } else if (arg === "--token") {
      const r = readFlagValue(argv, i, arg);
      if ("error" in r) return { ok: false, error: r.error };
      opts.token = r.value;
      i = r.nextIndex;
    } else if (arg.startsWith("--token=")) {
      const v = arg.slice("--token=".length);
      if (!v) return { ok: false, error: "Missing value for --token" };
      opts.token = v;
    } else if (arg === "-o" || arg === "--output") {
      const r = readFlagValue(argv, i, arg);
      if ("error" in r) return { ok: false, error: r.error };
      opts.output = r.value;
      i = r.nextIndex;
    } else if (arg.startsWith("--output=")) {
      const v = arg.slice("--output=".length);
      if (!v) return { ok: false, error: "Missing value for --output" };
      opts.output = v;
    } else if (arg === "--network") {
      const r = readFlagValue(argv, i, arg);
      if ("error" in r) return { ok: false, error: r.error };
      opts.network = r.value;
      i = r.nextIndex;
    } else if (arg.startsWith("--network=")) {
      const v = arg.slice("--network=".length);
      if (!v) return { ok: false, error: "Missing value for --network" };
      opts.network = v;
    } else if (arg === "--scope") {
      const r = readFlagValue(argv, i, arg);
      if ("error" in r) return { ok: false, error: r.error };
      if (r.value !== "network" && r.value !== "hub") {
        return { ok: false, error: `Invalid --scope "${r.value}" (expected "network" or "hub")` };
      }
      opts.scope = r.value;
      i = r.nextIndex;
    } else if (arg.startsWith("--scope=")) {
      const v = arg.slice("--scope=".length);
      if (v !== "network" && v !== "hub") {
        return { ok: false, error: `Invalid --scope "${v}" (expected "network" or "hub")` };
      }
      opts.scope = v;
    } else if (arg === "--no-tasks") {
      opts.includeTasks = false;
    } else if (arg === "--max-tasks") {
      const r = readFlagValue(argv, i, arg);
      if ("error" in r) return { ok: false, error: r.error };
      const parsed = Number(r.value);
      if (!Number.isInteger(parsed) || parsed < 0) {
        return { ok: false, error: `Invalid --max-tasks "${r.value}" (expected non-negative integer)` };
      }
      opts.maxTasks = parsed;
      i = r.nextIndex;
    } else if (arg.startsWith("--max-tasks=")) {
      const v = arg.slice("--max-tasks=".length);
      const parsed = Number(v);
      if (v === "" || !Number.isInteger(parsed) || parsed < 0) {
        return { ok: false, error: `Invalid --max-tasks "${v}" (expected non-negative integer)` };
      }
      opts.maxTasks = parsed;
    } else if (arg === "--json") {
      opts.asJson = true;
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown option: ${arg}` };
    } else {
      return { ok: false, error: `Unexpected argument: ${arg} (use -o / --output <file> to set the output path)` };
    }
  }

  return { ok: true, value: opts };
}

export function parseHubImportArgs(argv: string[]): ParseResult<HubImportOptions> {
  let file = "";
  let hub: string | undefined;
  let token: string | undefined;
  let network: string | undefined;
  let sourceNetwork: string | undefined;
  let mode: HubImportMode = "merge";
  let dryRun = false;
  let yes = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--hub") {
      const r = readFlagValue(argv, i, arg);
      if ("error" in r) return { ok: false, error: r.error };
      hub = r.value;
      i = r.nextIndex;
    } else if (arg.startsWith("--hub=")) {
      const v = arg.slice("--hub=".length);
      if (!v) return { ok: false, error: "Missing value for --hub" };
      hub = v;
    } else if (arg === "--token") {
      const r = readFlagValue(argv, i, arg);
      if ("error" in r) return { ok: false, error: r.error };
      token = r.value;
      i = r.nextIndex;
    } else if (arg.startsWith("--token=")) {
      const v = arg.slice("--token=".length);
      if (!v) return { ok: false, error: "Missing value for --token" };
      token = v;
    } else if (arg === "--network") {
      const r = readFlagValue(argv, i, arg);
      if ("error" in r) return { ok: false, error: r.error };
      network = r.value;
      i = r.nextIndex;
    } else if (arg.startsWith("--network=")) {
      const v = arg.slice("--network=".length);
      if (!v) return { ok: false, error: "Missing value for --network" };
      network = v;
    } else if (arg === "--source-network") {
      const r = readFlagValue(argv, i, arg);
      if ("error" in r) return { ok: false, error: r.error };
      sourceNetwork = r.value;
      i = r.nextIndex;
    } else if (arg.startsWith("--source-network=")) {
      const v = arg.slice("--source-network=".length);
      if (!v) return { ok: false, error: "Missing value for --source-network" };
      sourceNetwork = v;
    } else if (arg === "--mode") {
      const r = readFlagValue(argv, i, arg);
      if ("error" in r) return { ok: false, error: r.error };
      if (r.value !== "merge" && r.value !== "replace") {
        return { ok: false, error: `Invalid --mode "${r.value}" (expected "merge" or "replace")` };
      }
      mode = r.value;
      i = r.nextIndex;
    } else if (arg.startsWith("--mode=")) {
      const v = arg.slice("--mode=".length);
      if (v !== "merge" && v !== "replace") {
        return { ok: false, error: `Invalid --mode "${v}" (expected "merge" or "replace")` };
      }
      mode = v;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown option: ${arg}` };
    } else if (!file) {
      file = arg;
    } else {
      return { ok: false, error: `Unexpected extra argument: ${arg}` };
    }
  }

  if (!file) {
    return { ok: false, error: "Missing bundle file path. Usage: anet hub import <file> [options]" };
  }

  return {
    ok: true,
    value: { file, hub, token, network, sourceNetwork, mode, dryRun, yes },
  };
}

// ── Connection & file helpers ───────────────────────────────────────────────

export function resolveHubConnection(opts: {
  hub?: string;
  token?: string;
  env?: Record<string, string | undefined>;
  globalConfig?: Record<string, unknown>;
}): { hub: string; token: string } {
  const env = opts.env ?? process.env;
  const gc = opts.globalConfig ?? {};
  const rawHub = (
    opts.hub
    || env.ANET_HUB_URL
    || env.COMMHUB_URL
    || (typeof gc.hub === "string" ? gc.hub : "")
  ).trim();
  const hub = rawHub.replace(/\/+$/, "");

  const token = (
    opts.token
    || env.ANET_HUB_TOKEN
    || env.COMMHUB_TOKEN
    || (typeof gc.token === "string" ? gc.token : "")
  ).trim();

  return { hub, token };
}

export function defaultExportFilename(now: Date = new Date(), asJson = false): string {
  const yyyy = String(now.getUTCFullYear()).padStart(4, "0");
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  return `anet-hub-${yyyy}${mm}${dd}.${asJson ? "anet-hub.json" : "anet-hub.json.gz"}`;
}

export function isGzipPayload(filePath: string, bytes: Uint8Array): boolean {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return true;
  return filePath.toLowerCase().endsWith(".gz");
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Atomic file write with strict 0600 permissions: write to a sibling temp file,
 * enforce 0600 (independent of umask), then rename into place.
 */
export function writeFileAtomic0600(targetPath: string, bytes: Uint8Array): void {
  const absPath = resolve(targetPath);
  const dir = dirname(absPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmpPath, bytes, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, absPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

// ── Error formatting ────────────────────────────────────────────────────────

async function readErrorBody(res: Response): Promise<{ code: string; message: string; availableNetworks?: Array<{ network_id: string; network_name?: string }> }> {
  const raw = await res.text().catch(() => "");
  let parsed: Record<string, unknown> | null = null;
  if (raw) {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) parsed = obj as Record<string, unknown>;
    } catch {}
  }

  const code = parsed && typeof parsed.error === "string" ? redactSecrets(parsed.error) : "";
  const message = parsed
    ? hubErrorText(parsed)
    : (raw.trim() ? redactSecrets(raw.trim().slice(0, 300)) : `HTTP ${res.status}`);

  const availableNetworks = parsed && Array.isArray(parsed.available_networks)
    ? parsed.available_networks
      .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
      .map((item) => ({
        network_id: String(item.network_id ?? ""),
        network_name: typeof item.network_name === "string" ? item.network_name : undefined,
      }))
      .filter((item) => item.network_id.length > 0)
    : undefined;

  return { code, message, availableNetworks };
}

function formatHubApiFailure(
  action: "export" | "import",
  status: number,
  body: { code: string; message: string; availableNetworks?: Array<{ network_id: string; network_name?: string }> },
): string[] {
  const lines: string[] = [];
  const label = `hub ${action}`;

  if (status === 401) {
    lines.push(`[anet] ${label} failed (HTTP 401): authentication required or token invalid (${body.message}).`);
    lines.push(`[anet]   Fix: run "anet login" or pass a valid user/admin token via --token or ANET_HUB_TOKEN.`);
    return lines;
  }

  if (status === 403) {
    if (body.code === "user_token_required") {
      lines.push(`[anet] ${label} failed (HTTP 403): node tokens are not permitted; a human user or Hub admin token is required.`);
    } else if (body.code === "hub_admin_required") {
      lines.push(`[anet] ${label} failed (HTTP 403): --scope hub requires a Hub admin credential.`);
    } else if (body.code === "network_admin_required") {
      lines.push(`[anet] ${label} failed (HTTP 403): you must be an owner or admin of the target network.`);
    } else {
      lines.push(`[anet] ${label} failed (HTTP 403): permission denied (${body.message}).`);
    }
    return lines;
  }

  if (status === 413 || body.code === "bundle_too_large") {
    lines.push(`[anet] ${label} failed (HTTP 413): bundle exceeds the 50 MiB (${MAX_HUB_BUNDLE_BYTES} bytes) Hub limit.`);
    if (action === "export") {
      lines.push(`[anet]   Tip: reduce bundle size with --no-tasks or --max-tasks <n> (e.g. --max-tasks 1000).`);
    }
    return lines;
  }

  if (status === 400 && body.code === "network_id_required") {
    lines.push(`[anet] ${label} failed (HTTP 400): multiple or no default networks found; specify --network <network_id>.`);
    return lines;
  }

  if (status === 400 && body.availableNetworks && body.availableNetworks.length > 0) {
    lines.push(`[anet] ${label} failed (HTTP 400): ${body.message}.`);
    lines.push(`[anet]   This bundle contains multiple networks. Choose one with --source-network <network_id>:`);
    for (const net of body.availableNetworks) {
      lines.push(`[anet]     - ${net.network_id}${net.network_name ? ` (${net.network_name})` : ""}`);
    }
    return lines;
  }

  if (status === 404) {
    if (body.code === "network_not_found") {
      lines.push(`[anet] ${label} failed (HTTP 404): target network not found. Check --network <network_id>.`);
    } else {
      lines.push(`[anet] ${label} failed (HTTP 404): endpoint or resource not found (${body.message}). Ensure the Hub supports /api/hub/${action}.`);
    }
    return lines;
  }

  lines.push(`[anet] ${label} failed (HTTP ${status}): ${body.message}`);
  return lines;
}

// ── Tabular summary formatting ──────────────────────────────────────────────

const ENTITY_ORDER = [
  "networks",
  "departments",
  "org_goals",
  "org_goals_history",
  "projects",
  "network_tags",
  "network_tag_nodes",
  "members",
  "nodes",
  "requirements",
  "requirement_checklists",
  "requirement_comments",
  "requirement_events",
  "tasks",
  "scheduled_tasks",
  "skills",
  "team_rules",
  "secret_keys",
  "secret_grants",
];

function orderedEntityKeys(records: Array<Record<string, number> | undefined>): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const preferred of ENTITY_ORDER) {
    for (const r of records) {
      if (r && Object.prototype.hasOwnProperty.call(r, preferred) && !seen.has(preferred)) {
        seen.add(preferred);
        keys.push(preferred);
      }
    }
  }
  const extra: string[] = [];
  for (const r of records) {
    if (!r) continue;
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) {
        seen.add(k);
        extra.push(k);
      }
    }
  }
  extra.sort();
  return [...keys, ...extra];
}

export function formatImportSummary(res: HubImportResponse): string[] {
  const lines: string[] = [];
  const primaryLabel = res.dry_run ? "To Import" : "Imported";
  const skipLabel = res.dry_run ? "To Skip" : "Skipped";
  const primaryMap = res.dry_run ? (res.plan?.to_import ?? {}) : (res.imported ?? {});
  const skipMap = res.dry_run ? (res.plan?.to_skip ?? {}) : (res.skipped ?? {});
  const summaryMap = res.summary ?? {};

  const banner = res.dry_run
    ? `[anet] Hub import DRY RUN complete (no changes written)`
    : `[anet] Hub import complete`;
  lines.push(banner);
  lines.push(`[anet]   mode:           ${res.mode}`);
  lines.push(`[anet]   target network: ${res.target_network_id}`);
  lines.push(`[anet]   source scope:   ${res.source_scope}${res.source_network_id ? ` (${res.source_network_id})` : ""}`);
  if (res.bundle_sha256) {
    lines.push(`[anet]   bundle sha256:  ${res.bundle_sha256}`);
  }

  const keys = orderedEntityKeys([summaryMap, primaryMap, skipMap]);
  if (keys.length > 0) {
    const col1Width = Math.max("Entity".length, ...keys.map((k) => k.length));
    const col2Width = Math.max("Bundle".length, 6);
    const col3Width = Math.max(primaryLabel.length, 6);
    const col4Width = Math.max(skipLabel.length, 6);

    const padL = (s: string, w: number) => s.padEnd(w, " ");
    const padR = (v: number | string, w: number) => String(v).padStart(w, " ");

    lines.push("");
    lines.push(
      `  ${padL("Entity", col1Width)}  ${padR("Bundle", col2Width)}  ${padR(primaryLabel, col3Width)}  ${padR(skipLabel, col4Width)}`,
    );
    lines.push(
      `  ${"-".repeat(col1Width)}  ${"-".repeat(col2Width)}  ${"-".repeat(col3Width)}  ${"-".repeat(col4Width)}`,
    );

    let totalBundle = 0;
    let totalPrimary = 0;
    let totalSkip = 0;
    for (const key of keys) {
      const b = Number(summaryMap[key] ?? 0);
      const p = Number(primaryMap[key] ?? 0);
      const s = Number(skipMap[key] ?? 0);
      totalBundle += b;
      totalPrimary += p;
      totalSkip += s;
      lines.push(
        `  ${padL(key, col1Width)}  ${padR(b, col2Width)}  ${padR(p, col3Width)}  ${padR(s, col4Width)}`,
      );
    }
    lines.push(
      `  ${"-".repeat(col1Width)}  ${"-".repeat(col2Width)}  ${"-".repeat(col3Width)}  ${"-".repeat(col4Width)}`,
    );
    lines.push(
      `  ${padL("TOTAL", col1Width)}  ${padR(totalBundle, col2Width)}  ${padR(totalPrimary, col3Width)}  ${padR(totalSkip, col4Width)}`,
    );
  }

  if (Array.isArray(res.conflicts) && res.conflicts.length > 0) {
    lines.push("");
    lines.push(`[anet] Conflicts (${res.conflicts.length}):`);
    for (const c of res.conflicts) {
      lines.push(`  - [${c.entity}] ${c.id}: ${redactSecrets(c.reason)}`);
    }
  }

  if (Array.isArray(res.warnings) && res.warnings.length > 0) {
    lines.push("");
    lines.push(`[anet] Warnings (${res.warnings.length}):`);
    for (const w of res.warnings) {
      lines.push(`  - ${redactSecrets(w)}`);
    }
  }

  if (Array.isArray(res.secret_keys_to_refill) && res.secret_keys_to_refill.length > 0) {
    lines.push("");
    lines.push(`[anet] Secret keys to refill (${res.secret_keys_to_refill.length}) — plaintext values are never exported:`);
    for (const sk of res.secret_keys_to_refill) {
      const meta: string[] = [];
      if (sk.delivery_mode) meta.push(`mode=${sk.delivery_mode}`);
      if (sk.group_name) meta.push(`group=${sk.group_name}`);
      if (Array.isArray(sk.grant_targets) && sk.grant_targets.length > 0) {
        meta.push(`targets=${sk.grant_targets.join(",")}`);
      }
      const suffix = meta.length > 0 ? ` (${meta.join("; ")})` : "";
      lines.push(`  - ${sk.key_name}${suffix}`);
    }
  }

  return lines;
}

// ── Command execution ───────────────────────────────────────────────────────

export async function runHubExport(argv: string[], deps: HubCommandDeps = {}): Promise<HubCommandOutcome> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const error = deps.error ?? ((line: string) => console.error(line));
  const fetchFn = deps.fetchFn ?? fetch;
  const cwd = deps.cwd ?? process.cwd();
  const now = deps.now ?? (() => new Date());

  const parsed = parseHubExportArgs(argv);
  if (!parsed.ok) {
    error(`[anet] hub export: ${parsed.error}`);
    return { exitCode: 2 };
  }
  const opts = parsed.value;

  const { hub, token } = resolveHubConnection({
    hub: opts.hub,
    token: opts.token,
    env: deps.env,
    globalConfig: deps.globalConfig,
  });
  if (!hub) {
    error(`[anet] hub export: no Hub URL configured. Run "anet login" or pass --hub <url>.`);
    return { exitCode: 1 };
  }
  if (!token) {
    error(`[anet] hub export: not authenticated. Run "anet login" or pass --token <tok> / ANET_HUB_TOKEN.`);
    return { exitCode: 1 };
  }

  const outFile = opts.output
    ? resolve(cwd, opts.output)
    : resolve(cwd, defaultExportFilename(now(), opts.asJson));

  const reqBody: Record<string, unknown> = {
    scope: opts.scope,
    include_tasks: opts.includeTasks,
    gzip: !opts.asJson,
  };
  if (opts.network) reqBody.network_id = opts.network;
  if (opts.maxTasks !== undefined) reqBody.max_tasks = opts.maxTasks;

  let res: Response;
  try {
    res = await fetchFn(`${hub}/api/hub/export`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(reqBody),
    });
  } catch (err) {
    error(`[anet] hub export failed: could not reach ${redactSecrets(hub)} (${errorText(err)}).`);
    return { exitCode: 1 };
  }

  if (!res.ok) {
    const errBody = await readErrorBody(res);
    for (const line of formatHubApiFailure("export", res.status, errBody)) error(line);
    return { exitCode: 1 };
  }

  const bytes = new Uint8Array(await res.arrayBuffer());
  const fileSha256 = sha256Hex(bytes);
  const bundleSha256 = res.headers.get("X-ANet-Bundle-Sha256");

  try {
    writeFileAtomic0600(outFile, bytes);
  } catch (err) {
    error(`[anet] hub export failed: could not write ${outFile} (${errorText(err)}).`);
    return { exitCode: 1 };
  }

  log(`[anet] Hub export written successfully.`);
  log(`[anet]   file:          ${outFile}`);
  log(`[anet]   size:          ${formatBytes(bytes.length)} (${bytes.length} bytes)`);
  log(`[anet]   file sha256:   ${fileSha256}`);
  if (bundleSha256) {
    log(`[anet]   bundle sha256: ${bundleSha256}`);
  }
  log(`[anet]   note:          No plaintext secrets, node tokens, or user credentials were exported.`);
  log(`[anet]                  Only secret key metadata & grant inventory are included for post-import refill.`);

  return {
    exitCode: 0,
    outputPath: outFile,
    bytesWritten: bytes.length,
    fileSha256,
    bundleSha256,
  };
}

export async function runHubImport(argv: string[], deps: HubCommandDeps = {}): Promise<HubCommandOutcome> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const error = deps.error ?? ((line: string) => console.error(line));
  const fetchFn = deps.fetchFn ?? fetch;
  const cwd = deps.cwd ?? process.cwd();

  const parsed = parseHubImportArgs(argv);
  if (!parsed.ok) {
    error(`[anet] hub import: ${parsed.error}`);
    return { exitCode: 2 };
  }
  const opts = parsed.value;

  // Guard destructive replace before any I/O or network call.
  if (opts.mode === "replace" && !opts.dryRun && !opts.yes) {
    error(`[anet] hub import: --mode replace overwrites existing records in the target network.`);
    error(`[anet]   Preview first: anet hub import ${opts.file} --mode replace --dry-run`);
    error(`[anet]   To proceed:    re-run with --yes to confirm replacement.`);
    return { exitCode: 2 };
  }

  const absFile = resolve(cwd, opts.file);
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(absFile);
  } catch (err) {
    error(`[anet] hub import: cannot read bundle file "${absFile}" (${errorText(err)}).`);
    return { exitCode: 1 };
  }
  if (!st.isFile()) {
    error(`[anet] hub import: "${absFile}" is not a regular file.`);
    return { exitCode: 1 };
  }
  if (st.size === 0) {
    error(`[anet] hub import: bundle file "${absFile}" is empty.`);
    return { exitCode: 1 };
  }
  if (st.size > MAX_HUB_BUNDLE_BYTES) {
    error(
      `[anet] hub import: bundle file "${absFile}" is ${formatBytes(st.size)} (${st.size} bytes), `
      + `which exceeds the 50 MiB (${MAX_HUB_BUNDLE_BYTES} bytes) limit.`,
    );
    return { exitCode: 1 };
  }

  const { hub, token } = resolveHubConnection({
    hub: opts.hub,
    token: opts.token,
    env: deps.env,
    globalConfig: deps.globalConfig,
  });
  if (!hub) {
    error(`[anet] hub import: no Hub URL configured. Run "anet login" or pass --hub <url>.`);
    return { exitCode: 1 };
  }
  if (!token) {
    error(`[anet] hub import: not authenticated. Run "anet login" or pass --token <tok> / ANET_HUB_TOKEN.`);
    return { exitCode: 1 };
  }

  let payload: Uint8Array<ArrayBuffer>;
  try {
    payload = new Uint8Array(readFileSync(absFile));
  } catch (err) {
    error(`[anet] hub import: failed reading "${absFile}" (${errorText(err)}).`);
    return { exitCode: 1 };
  }
  if (payload.byteLength > MAX_HUB_BUNDLE_BYTES) {
    error(
      `[anet] hub import: bundle file "${absFile}" exceeds the 50 MiB (${MAX_HUB_BUNDLE_BYTES} bytes) limit.`,
    );
    return { exitCode: 1 };
  }

  const contentType = isGzipPayload(absFile, payload) ? "application/gzip" : "application/json";
  const params = new URLSearchParams();
  params.set("dry_run", opts.dryRun ? "1" : "0");
  params.set("mode", opts.mode);
  if (opts.network) params.set("network_id", opts.network);
  if (opts.sourceNetwork) params.set("source_network_id", opts.sourceNetwork);

  let res: Response;
  try {
    res = await fetchFn(`${hub}/api/hub/import?${params.toString()}`, {
      method: "POST",
      headers: {
        "Content-Type": contentType,
        Authorization: `Bearer ${token}`,
      },
      body: payload,
    });
  } catch (err) {
    error(`[anet] hub import failed: could not reach ${redactSecrets(hub)} (${errorText(err)}).`);
    return { exitCode: 1 };
  }

  if (!res.ok) {
    const errBody = await readErrorBody(res);
    for (const line of formatHubApiFailure("import", res.status, errBody)) error(line);
    return { exitCode: 1 };
  }

  let importResult: HubImportResponse;
  try {
    importResult = (await res.json()) as HubImportResponse;
  } catch (err) {
    error(`[anet] hub import failed: Hub returned invalid JSON (${errorText(err)}).`);
    return { exitCode: 1 };
  }

  for (const line of formatImportSummary(importResult)) log(line);

  return {
    exitCode: 0,
    importResult,
  };
}
