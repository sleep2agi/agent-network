import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  defaultExportFilename,
  formatImportSummary,
  isGzipPayload,
  MAX_HUB_BUNDLE_BYTES,
  parseHubExportArgs,
  parseHubImportArgs,
  resolveHubConnection,
  runHubExport,
  runHubImport,
  type HubImportResponse,
} from "./hub-export-import";

const CLI_PATH = new URL("../bin/cli.ts", import.meta.url).pathname;

// Synthetic fixture tokens (distinct prefixes & bodies to verify zero leakage).
const USER_TOKEN = "utok_TESTexportImportUser0123456789abcdefghIJKL";
const ADMIN_TOKEN = "utok_TESTexportImportAdmin0123456789abcdefMNOP";
const NODE_TOKEN = "ntok_TESTexportImportNode0123456789abcdefgQRST";
const USER_TOKEN_BODY = USER_TOKEN.slice("utok_".length);
const ADMIN_TOKEN_BODY = ADMIN_TOKEN.slice("utok_".length);
const NODE_TOKEN_BODY = NODE_TOKEN.slice("ntok_".length);

interface RecordedRequest {
  method: string;
  pathname: string;
  query: Record<string, string>;
  contentType: string;
  authorization: string;
  bodyText?: string;
  bodySize: number;
}

const recorded: RecordedRequest[] = [];
let hub: ReturnType<typeof Bun.serve>;
let HUB_URL = "";
const temps: string[] = [];

function makeTempDir(prefix = "anet-7003-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function makeFixtureHome(hubUrl: string, token = USER_TOKEN): string {
  const home = makeTempDir("anet-7003-home-");
  mkdirSync(join(home, ".anet"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, ".anet", "config.json"),
    JSON.stringify({
      hub: hubUrl,
      token,
      network_id: "net_alpha",
      network_name: "alpha",
      user: { user_id: "usr_1", username: "alice", role: "admin" },
    }),
    { mode: 0o600 },
  );
  return home;
}

async function runCli(
  argv: string[],
  opts: { home: string; cwd?: string; env?: Record<string, string> },
) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(ANET_|COMMHUB_|MINIMAX_|ANTHROPIC_|OPENAI_|DEBUG$)/.test(k)) continue;
    env[k] = v;
  }
  Object.assign(
    env,
    { HOME: opts.home, USERPROFILE: opts.home, NO_COLOR: "1", ANET_NO_UPDATE_CHECK: "1" },
    opts.env ?? {},
  );
  const proc = Bun.spawn(["bun", CLI_PATH, ...argv], {
    env,
    cwd: opts.cwd ?? opts.home,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code, all: stdout + stderr };
}

function assertNoTokenLeak(text: string) {
  for (const secret of [USER_TOKEN, ADMIN_TOKEN, NODE_TOKEN, USER_TOKEN_BODY, ADMIN_TOKEN_BODY, NODE_TOKEN_BODY]) {
    expect(text).not.toContain(secret);
  }
}

beforeAll(() => {
  hub = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get("Authorization") ?? "";
      const tok = auth.replace(/^Bearer\s+/i, "");
      const contentType = req.headers.get("Content-Type") ?? "";
      const query: Record<string, string> = {};
      for (const [k, v] of url.searchParams.entries()) query[k] = v;

      if (url.pathname === "/api/hub/export" && req.method === "POST") {
        const bodyText = await req.text();
        recorded.push({
          method: req.method,
          pathname: url.pathname,
          query,
          contentType,
          authorization: auth,
          bodyText,
          bodySize: Buffer.byteLength(bodyText, "utf8"),
        });

        if (!tok || (tok !== USER_TOKEN && tok !== ADMIN_TOKEN && tok !== NODE_TOKEN)) {
          // Deliberately echo the token in the error message to verify CLI redacts it.
          return Response.json(
            { ok: false, error: "invalid_token", message: `bad credential Bearer ${tok || "empty"}` },
            { status: 401 },
          );
        }
        if (tok === NODE_TOKEN) {
          return Response.json({ ok: false, error: "user_token_required" }, { status: 403 });
        }

        const body = bodyText ? JSON.parse(bodyText) : {};
        if (body.scope === "hub" && tok !== ADMIN_TOKEN) {
          return Response.json({ ok: false, error: "hub_admin_required" }, { status: 403 });
        }
        if (body.network_id === "net_too_big") {
          return Response.json({ ok: false, error: "bundle_too_large" }, { status: 413 });
        }
        if (body.network_id === "net_missing") {
          return Response.json({ ok: false, error: "network_not_found" }, { status: 404 });
        }

        const includeTasks = body.include_tasks !== false;
        const bundleData = {
          networks: [{ network_id: body.network_id || "net_alpha", network_name: "alpha" }],
          nodes: [{ node_id: "n_001", node_name: "worker-1" }],
          tasks: includeTasks ? [{ task_id: "t_001", content: "hello" }] : [],
          secret_inventory: {
            keys: [{ key_name: "OPENAI_API_KEY", delivery_mode: "env", description: "LLM key", group_name: "llm" }],
            grants: [],
          },
        };
        const bundleSha = createHash("sha256").update(JSON.stringify(bundleData)).digest("hex");
        const bundle = {
          format: "anet-hub-bundle.v1",
          schema_version: 1,
          exported_at: "2026-12-29T00:00:00.000Z",
          hub_version: "0.9.22",
          scope: body.scope || "network",
          network_id: body.scope === "hub" ? null : (body.network_id || "net_alpha"),
          sha256: bundleSha,
          counts: {
            networks: 1,
            nodes: 1,
            tasks: includeTasks ? 1 : 0,
            secret_keys: 1,
          },
          redacted_notices: ["No plaintext secrets exported"],
          data: bundleData,
        };
        const json = JSON.stringify(bundle);
        const useGzip = body.gzip !== false;
        const payload = useGzip ? gzipSync(Buffer.from(json, "utf8")) : Buffer.from(json, "utf8");
        return new Response(payload, {
          status: 200,
          headers: {
            "Content-Type": useGzip ? "application/gzip" : "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="anet-hub-alpha-20261229.${useGzip ? "anet-hub.json.gz" : "anet-hub.json"}"`,
            "X-ANet-Bundle-Format": "anet-hub-bundle.v1",
            "X-ANet-Bundle-Sha256": bundleSha,
          },
        });
      }

      if (url.pathname === "/api/hub/import" && req.method === "POST") {
        const rawBytes = new Uint8Array(await req.arrayBuffer());
        recorded.push({
          method: req.method,
          pathname: url.pathname,
          query,
          contentType,
          authorization: auth,
          bodySize: rawBytes.length,
        });

        if (!tok || (tok !== USER_TOKEN && tok !== ADMIN_TOKEN && tok !== NODE_TOKEN)) {
          return Response.json(
            { ok: false, error: "invalid_token", message: `unauthorized Bearer ${tok || "empty"}` },
            { status: 401 },
          );
        }
        if (tok === NODE_TOKEN) {
          return Response.json({ ok: false, error: "user_token_required" }, { status: 403 });
        }
        if (query.network_id === "net_forbidden") {
          return Response.json({ ok: false, error: "network_admin_required" }, { status: 403 });
        }
        if (query.network_id === "net_413") {
          return Response.json({ ok: false, error: "bundle_too_large" }, { status: 413 });
        }
        if (query.network_id === "net_multi" && !query.source_network_id) {
          return Response.json(
            {
              ok: false,
              error: "source_network_id_required",
              available_networks: [
                { network_id: "net_alpha", network_name: "Alpha" },
                { network_id: "net_beta", network_name: "Beta" },
              ],
            },
            { status: 400 },
          );
        }

        let jsonText: string;
        try {
          if (contentType.includes("gzip")) {
            jsonText = gunzipSync(rawBytes).toString("utf8");
          } else {
            jsonText = Buffer.from(rawBytes).toString("utf8");
          }
        } catch {
          return Response.json({ ok: false, error: "invalid_gzip" }, { status: 400 });
        }

        let bundle: any;
        try {
          bundle = JSON.parse(jsonText);
        } catch {
          return Response.json({ ok: false, error: "invalid_bundle_json" }, { status: 400 });
        }

        const dryRun = query.dry_run === "1" || query.dry_run === "true";
        const mode = (query.mode === "replace" ? "replace" : "merge") as "merge" | "replace";
        const targetNet = query.network_id || "net_target";
        const counts = bundle.counts ?? { networks: 1, nodes: 1, tasks: 1, secret_keys: 1 };

        const base: HubImportResponse = {
          ok: true,
          dry_run: dryRun,
          mode,
          target_network_id: targetNet,
          source_scope: bundle.scope || "network",
          source_network_id: query.source_network_id || bundle.network_id || "net_alpha",
          bundle_format: bundle.format || "anet-hub-bundle.v1",
          bundle_sha256: bundle.sha256 || "0000",
          summary: counts,
          secret_keys_to_refill: [
            {
              key_name: "OPENAI_API_KEY",
              delivery_mode: "env",
              description: "LLM key",
              group_name: "llm",
              grant_targets: ["node:worker-1"],
            },
          ],
          conflicts: dryRun ? [{ entity: "nodes", id: "n_001", reason: "alias_exists" }] : [],
          warnings: mode === "replace" ? ["replace mode cleared prior network entities"] : [],
        };

        if (dryRun) {
          base.plan = {
            to_import: { ...counts, nodes: 0 },
            to_skip: { nodes: 1 },
          };
        } else {
          base.imported = { ...counts };
          base.skipped = { nodes: 0 };
        }
        return Response.json(base, { status: 200 });
      }

      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    },
  });
  HUB_URL = `http://127.0.0.1:${hub.port}`;
});

afterAll(() => {
  hub?.stop(true);
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

// ── Unit tests ──────────────────────────────────────────────────────────────

describe("hub export/import argument parsing & helpers", () => {
  test("parseHubExportArgs parses all supported flags and defaults", () => {
    const def = parseHubExportArgs([]);
    expect(def).toEqual({
      ok: true,
      value: { scope: "network", includeTasks: true, asJson: false },
    });

    const full = parseHubExportArgs([
      "--hub", "http://127.0.0.1:9200",
      "--token", USER_TOKEN,
      "-o", "backup.gz",
      "--network", "net_123",
      "--scope", "hub",
      "--no-tasks",
      "--max-tasks", "500",
      "--json",
    ]);
    expect(full).toEqual({
      ok: true,
      value: {
        hub: "http://127.0.0.1:9200",
        token: USER_TOKEN,
        output: "backup.gz",
        network: "net_123",
        scope: "hub",
        includeTasks: false,
        maxTasks: 500,
        asJson: true,
      },
    });
  });

  test("parseHubExportArgs rejects invalid scope, max-tasks, and unknown flags", () => {
    expect(parseHubExportArgs(["--scope", "invalid"]).ok).toBe(false);
    expect(parseHubExportArgs(["--max-tasks", "-1"]).ok).toBe(false);
    expect(parseHubExportArgs(["--max-tasks", "abc"]).ok).toBe(false);
    expect(parseHubExportArgs(["--bogus"]).ok).toBe(false);
    expect(parseHubExportArgs(["-o"]).ok).toBe(false);
  });

  test("parseHubImportArgs parses positional file and flags in any order", () => {
    const parsed = parseHubImportArgs([
      "--dry-run",
      "bundle.anet-hub.json.gz",
      "--hub", "http://127.0.0.1:9200",
      "--token", USER_TOKEN,
      "--network", "net_dst",
      "--source-network", "net_src",
      "--mode", "replace",
      "--yes",
    ]);
    expect(parsed).toEqual({
      ok: true,
      value: {
        file: "bundle.anet-hub.json.gz",
        hub: "http://127.0.0.1:9200",
        token: USER_TOKEN,
        network: "net_dst",
        sourceNetwork: "net_src",
        mode: "replace",
        dryRun: true,
        yes: true,
      },
    });
  });

  test("parseHubImportArgs requires bundle file and validates mode", () => {
    expect(parseHubImportArgs([]).ok).toBe(false);
    expect(parseHubImportArgs(["bundle.json", "--mode", "overwrite"]).ok).toBe(false);
    expect(parseHubImportArgs(["a.json", "b.json"]).ok).toBe(false);
  });

  test("resolveHubConnection applies precedence: flag > ANET_HUB_* > COMMHUB_* > globalConfig", () => {
    const fromConfig = resolveHubConnection({
      env: {},
      globalConfig: { hub: "http://cfg:9200/", token: "cfg_tok" },
    });
    expect(fromConfig).toEqual({ hub: "http://cfg:9200", token: "cfg_tok" });

    const fromAnetEnv = resolveHubConnection({
      env: { ANET_HUB_URL: "http://env:9200/", ANET_HUB_TOKEN: "env_tok", COMMHUB_TOKEN: "comm_tok" },
      globalConfig: { hub: "http://cfg:9200", token: "cfg_tok" },
    });
    expect(fromAnetEnv).toEqual({ hub: "http://env:9200", token: "env_tok" });

    const fromFlags = resolveHubConnection({
      hub: "http://flag:9200/",
      token: "flag_tok",
      env: { ANET_HUB_URL: "http://env:9200", ANET_HUB_TOKEN: "env_tok" },
      globalConfig: { hub: "http://cfg:9200", token: "cfg_tok" },
    });
    expect(fromFlags).toEqual({ hub: "http://flag:9200", token: "flag_tok" });
  });

  test("defaultExportFilename uses YYYYMMDD and reflects --json", () => {
    const d = new Date("2026-12-29T10:00:00.000Z");
    expect(defaultExportFilename(d, false)).toBe("anet-hub-20261229.anet-hub.json.gz");
    expect(defaultExportFilename(d, true)).toBe("anet-hub-20261229.anet-hub.json");
  });

  test("isGzipPayload detects magic bytes or .gz suffix", () => {
    expect(isGzipPayload("file.bin", new Uint8Array([0x1f, 0x8b, 0x08]))).toBe(true);
    expect(isGzipPayload("file.json.gz", new Uint8Array([0x7b, 0x7d]))).toBe(true);
    expect(isGzipPayload("file.json", new Uint8Array([0x7b, 0x7d]))).toBe(false);
  });

  test("formatImportSummary renders tabular counts, conflicts, warnings, and secret refill list", () => {
    const lines = formatImportSummary({
      ok: true,
      dry_run: true,
      mode: "merge",
      target_network_id: "net_target",
      source_scope: "network",
      source_network_id: "net_alpha",
      bundle_format: "anet-hub-bundle.v1",
      bundle_sha256: "abc123",
      summary: { nodes: 2, tasks: 5 },
      plan: { to_import: { nodes: 1, tasks: 5 }, to_skip: { nodes: 1, tasks: 0 } },
      conflicts: [{ entity: "nodes", id: "n_1", reason: "already_exists" }],
      warnings: ["sample warning"],
      secret_keys_to_refill: [
        { key_name: "API_KEY", delivery_mode: "env", description: null, group_name: "core", grant_targets: ["node:a"] },
      ],
    });
    const text = lines.join("\n");
    expect(text).toContain("DRY RUN");
    expect(text).toContain("To Import");
    expect(text).toContain("To Skip");
    expect(text).toContain("TOTAL");
    expect(text).toContain("Conflicts (1)");
    expect(text).toContain("Warnings (1)");
    expect(text).toContain("Secret keys to refill (1)");
    expect(text).toContain("API_KEY");
  });
});

// ── End-to-end CLI tests ────────────────────────────────────────────────────

describe("anet hub export & import end-to-end CLI", () => {
  test("full round-trip: export (gzip) -> import --dry-run -> import (merge & replace --yes)", async () => {
    const home = makeFixtureHome(HUB_URL, USER_TOKEN);
    const work = makeTempDir("anet-7003-work-");
    const outFile = join(work, "snapshot.anet-hub.json.gz");
    const startIdx = recorded.length;

    // 1) Export gzip bundle
    const exp = await runCli(
      ["hub", "export", "-o", outFile, "--network", "net_alpha", "--max-tasks", "250"],
      { home, cwd: work },
    );
    expect(exp.code).toBe(0);
    expect(existsSync(outFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(outFile).mode & 0o777).toBe(0o600);
    }
    const rawBytes = readFileSync(outFile);
    expect(rawBytes[0]).toBe(0x1f);
    expect(rawBytes[1]).toBe(0x8b);
    const expectedFileSha = createHash("sha256").update(rawBytes).digest("hex");
    expect(exp.stdout).toContain(outFile);
    expect(exp.stdout).toContain(expectedFileSha);
    expect(exp.stdout).toContain("No plaintext secrets");
    assertNoTokenLeak(exp.all);

    const expReq = recorded[startIdx]!;
    expect(expReq.pathname).toBe("/api/hub/export");
    expect(JSON.parse(expReq.bodyText!)).toEqual({
      scope: "network",
      include_tasks: true,
      gzip: true,
      network_id: "net_alpha",
      max_tasks: 250,
    });

    // 2) Import --dry-run (preview)
    const dry = await runCli(
      ["hub", "import", outFile, "--network", "net_target", "--dry-run"],
      { home, cwd: work },
    );
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("DRY RUN");
    expect(dry.stdout).toContain("To Import");
    expect(dry.stdout).toContain("OPENAI_API_KEY");
    expect(dry.stdout).toContain("Conflicts (1)");
    assertNoTokenLeak(dry.all);

    const dryReq = recorded[startIdx + 1]!;
    expect(dryReq.pathname).toBe("/api/hub/import");
    expect(dryReq.contentType).toBe("application/gzip");
    expect(dryReq.query).toEqual({
      dry_run: "1",
      mode: "merge",
      network_id: "net_target",
    });

    // 3) Import (apply merge)
    const imp = await runCli(
      ["hub", "import", outFile, "--network", "net_target"],
      { home, cwd: work },
    );
    expect(imp.code).toBe(0);
    expect(imp.stdout).toContain("Hub import complete");
    expect(imp.stdout).toContain("Imported");
    expect(imp.stdout).toContain("OPENAI_API_KEY");
    assertNoTokenLeak(imp.all);

    const impReq = recorded[startIdx + 2]!;
    expect(impReq.query).toEqual({
      dry_run: "0",
      mode: "merge",
      network_id: "net_target",
    });

    // 4) Import --mode replace --yes (confirmed destructive replace)
    const rep = await runCli(
      ["hub", "import", outFile, "--network", "net_target", "--mode", "replace", "--yes"],
      { home, cwd: work },
    );
    expect(rep.code).toBe(0);
    expect(rep.stdout).toContain("mode:           replace");
    expect(rep.stdout).toContain("Warnings (1)");
    assertNoTokenLeak(rep.all);

    const repReq = recorded[startIdx + 3]!;
    expect(repReq.query).toEqual({
      dry_run: "0",
      mode: "replace",
      network_id: "net_target",
    });
  });

  test("export --json --no-tasks writes plain JSON and import sends application/json", async () => {
    const home = makeFixtureHome(HUB_URL, ADMIN_TOKEN);
    const work = makeTempDir("anet-7003-json-");
    const outFile = join(work, "plain.anet-hub.json");
    const startIdx = recorded.length;

    const exp = await runCli(
      ["hub", "export", "--json", "--no-tasks", "--scope", "hub", "--output", outFile],
      { home, cwd: work },
    );
    expect(exp.code).toBe(0);
    const parsed = JSON.parse(readFileSync(outFile, "utf8"));
    expect(parsed.format).toBe("anet-hub-bundle.v1");
    expect(parsed.scope).toBe("hub");
    expect(parsed.data.tasks).toEqual([]);
    assertNoTokenLeak(exp.all);

    const imp = await runCli(
      ["hub", "import", outFile, "--network", "net_target", "--source-network", "net_alpha", "--dry-run"],
      { home, cwd: work },
    );
    expect(imp.code).toBe(0);
    const impReq = recorded[startIdx + 1]!;
    expect(impReq.contentType).toBe("application/json");
    expect(impReq.query.source_network_id).toBe("net_alpha");
    assertNoTokenLeak(imp.all);
  });

  test("--mode replace without --yes (and not --dry-run) is safely refused with zero HTTP calls", async () => {
    const home = makeFixtureHome(HUB_URL, USER_TOKEN);
    const work = makeTempDir("anet-7003-guard-");
    const file = join(work, "bundle.json");
    writeFileSync(file, JSON.stringify({ format: "anet-hub-bundle.v1" }));
    const beforeCount = recorded.length;

    const res = await runCli(
      ["hub", "import", file, "--mode", "replace"],
      { home, cwd: work },
    );
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--mode replace");
    expect(res.stderr).toContain("--yes");
    expect(recorded.length).toBe(beforeCount);
    assertNoTokenLeak(res.all);

    // --mode replace --dry-run IS allowed without --yes
    const dryRes = await runCli(
      ["hub", "import", file, "--mode", "replace", "--dry-run"],
      { home, cwd: work },
    );
    expect(dryRes.code).toBe(0);
    expect(recorded.length).toBe(beforeCount + 1);
  });

  test("import rejects missing files and files larger than 50 MiB before making any HTTP call", async () => {
    const home = makeFixtureHome(HUB_URL, USER_TOKEN);
    const work = makeTempDir("anet-7003-size-");
    const beforeCount = recorded.length;

    const missing = await runCli(
      ["hub", "import", join(work, "does-not-exist.anet-hub.json.gz")],
      { home, cwd: work },
    );
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("cannot read bundle file");
    expect(recorded.length).toBe(beforeCount);

    const oversized = join(work, "huge.anet-hub.json.gz");
    writeFileSync(oversized, "");
    truncateSync(oversized, MAX_HUB_BUNDLE_BYTES + 1);
    const tooBig = await runCli(["hub", "import", oversized], { home, cwd: work });
    expect(tooBig.code).toBe(1);
    expect(tooBig.stderr).toContain("50 MiB");
    expect(recorded.length).toBe(beforeCount);
  });

  test("reports clear errors for 401, 403, 413, and multi-network 400 without leaking tokens", async () => {
    const home = makeFixtureHome(HUB_URL, USER_TOKEN);
    const work = makeTempDir("anet-7003-errs-");
    const bundlePath = join(work, "small.anet-hub.json");
    writeFileSync(bundlePath, JSON.stringify({ format: "anet-hub-bundle.v1", data: {} }));

    // 401 invalid token (passed via ANET_HUB_TOKEN; server echoes it, CLI must redact!)
    const badTok = "utok_BADtokenEchoedByServer9876543210zyxwvuts";
    const r401 = await runCli(
      ["hub", "export", "--hub", HUB_URL, "-o", join(work, "x.gz")],
      { home, cwd: work, env: { ANET_HUB_TOKEN: badTok } },
    );
    expect(r401.code).toBe(1);
    expect(r401.stderr).toContain("HTTP 401");
    expect(r401.all).not.toContain(badTok);
    expect(r401.all).not.toContain(badTok.slice("utok_".length));

    // 403 node token rejected
    const r403Node = await runCli(
      ["hub", "export", "--hub", HUB_URL, "--token", NODE_TOKEN, "-o", join(work, "x.gz")],
      { home, cwd: work },
    );
    expect(r403Node.code).toBe(1);
    expect(r403Node.stderr).toContain("HTTP 403");
    expect(r403Node.stderr).toContain("node tokens are not permitted");
    assertNoTokenLeak(r403Node.all);

    // 403 non-admin requesting --scope hub
    const r403Hub = await runCli(
      ["hub", "export", "--hub", HUB_URL, "--scope", "hub", "-o", join(work, "x.gz")],
      { home, cwd: work },
    );
    expect(r403Hub.code).toBe(1);
    expect(r403Hub.stderr).toContain("HTTP 403");
    expect(r403Hub.stderr).toContain("--scope hub");
    assertNoTokenLeak(r403Hub.all);

    // 413 export bundle too large
    const r413Export = await runCli(
      ["hub", "export", "--hub", HUB_URL, "--network", "net_too_big", "-o", join(work, "x.gz")],
      { home, cwd: work },
    );
    expect(r413Export.code).toBe(1);
    expect(r413Export.stderr).toContain("HTTP 413");
    expect(r413Export.stderr).toContain("--no-tasks");
    assertNoTokenLeak(r413Export.all);

    // 403 import network_admin_required
    const r403Import = await runCli(
      ["hub", "import", bundlePath, "--hub", HUB_URL, "--network", "net_forbidden"],
      { home, cwd: work },
    );
    expect(r403Import.code).toBe(1);
    expect(r403Import.stderr).toContain("HTTP 403");
    expect(r403Import.stderr).toContain("owner or admin");
    assertNoTokenLeak(r403Import.all);

    // 413 import bundle_too_large from Hub
    const r413Import = await runCli(
      ["hub", "import", bundlePath, "--hub", HUB_URL, "--network", "net_413"],
      { home, cwd: work },
    );
    expect(r413Import.code).toBe(1);
    expect(r413Import.stderr).toContain("HTTP 413");
    expect(r413Import.stderr).toContain("50 MiB");
    assertNoTokenLeak(r413Import.all);

    // 400 multi-network hub bundle without --source-network lists available networks
    const r400Multi = await runCli(
      ["hub", "import", bundlePath, "--hub", HUB_URL, "--network", "net_multi"],
      { home, cwd: work },
    );
    expect(r400Multi.code).toBe(1);
    expect(r400Multi.stderr).toContain("--source-network");
    expect(r400Multi.stderr).toContain("net_alpha");
    expect(r400Multi.stderr).toContain("net_beta");
    assertNoTokenLeak(r400Multi.all);
  });

  test("anet hub --help, hub export --help, and hub import --help display dedicated usage", async () => {
    const home = makeTempDir("anet-7003-help-");
    const hGroup = await runCli(["hub", "--help"], { home });
    expect(hGroup.code).toBe(0);
    expect(hGroup.stdout).toContain("export [options]");
    expect(hGroup.stdout).toContain("import <file>");

    const hExport = await runCli(["hub", "export", "--help"], { home });
    expect(hExport.code).toBe(0);
    expect(hExport.stdout).toContain("Usage: anet hub export");
    expect(hExport.stdout).toContain("--no-tasks");
    expect(hExport.stdout).toContain("--max-tasks");

    const hImport = await runCli(["hub", "import", "--help"], { home });
    expect(hImport.code).toBe(0);
    expect(hImport.stdout).toContain("Usage: anet hub import <file>");
    expect(hImport.stdout).toContain("--dry-run");
    expect(hImport.stdout).toContain("--yes");
  });

  test("runHubExport & runHubImport honor default filename when -o is omitted", async () => {
    const work = makeTempDir("anet-7003-default-");
    const logs: string[] = [];
    const errors: string[] = [];
    const res = await runHubExport(["--hub", HUB_URL, "--token", USER_TOKEN], {
      cwd: work,
      now: () => new Date("2026-12-29T12:00:00.000Z"),
      log: (l) => logs.push(l),
      error: (l) => errors.push(l),
    });
    expect(res.exitCode).toBe(0);
    expect(errors).toEqual([]);
    expect(res.outputPath).toBe(join(work, "anet-hub-20261229.anet-hub.json.gz"));
    expect(existsSync(res.outputPath!)).toBe(true);
    assertNoTokenLeak(logs.join("\n"));

    const impLogs: string[] = [];
    const impErrs: string[] = [];
    const impRes = await runHubImport([res.outputPath!, "--hub", HUB_URL, "--token", USER_TOKEN, "--dry-run"], {
      cwd: work,
      log: (l) => impLogs.push(l),
      error: (l) => impErrs.push(l),
    });
    expect(impRes.exitCode).toBe(0);
    expect(impErrs).toEqual([]);
    expect(impRes.importResult?.dry_run).toBe(true);
    assertNoTokenLeak(impLogs.join("\n"));
  });
});
