// #6940 (parent #6927 / #6925, Track 2 PR4) — Unit tests for dual-stack zero-PII
// tenant-metrics aggregation, PG SQL translation, and deploy/cloud-hub/ templates.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { SQLiteAdapter, sqliteToPostgres } from "./db-adapter.js";
import {
  checkAndConsumeDailyTaskQuota,
  checkAndConsumeStorageQuota,
  ensureTenantQuotaSchema,
  setTenantControl,
} from "./tenant-quotas.js";
import {
  TENANT_METRICS_SQL,
  anonymizeNetworkId,
  collectTenantMetrics,
  createTenantRateMonitor,
} from "./tenant-metrics.js";

function makeDb(opts?: { withNetworks?: boolean; withPlan?: boolean }) {
  const raw = new Database(":memory:");
  const adapter = new SQLiteAdapter(raw);
  if (opts?.withNetworks !== false) {
    adapter.exec(`
      CREATE TABLE networks (
        network_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        name TEXT
      );
      CREATE TABLE users (
        user_id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        display_name TEXT
      );
    `);
  }
  if (opts?.withPlan !== false) {
    adapter.exec(`
      CREATE TABLE plan_accounts (
        account_id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        network_id TEXT NOT NULL UNIQUE,
        tier_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
      );
    `);
  }
  ensureTenantQuotaSchema(adapter);
  return adapter;
}

describe("tenant-metrics read-only zero-PII aggregation and anomaly signals", () => {
  test("aggregates active networks, daily tasks, cumulative storage, frozen count, tier distribution, and top-N alerts", () => {
    const db = makeDb();
    const env: NodeJS.ProcessEnv = {
      COMMHUB_CLOUD_MODE: "1",
      COMMHUB_QUOTA_FREE_TASKS_DAILY: "100",
      COMMHUB_QUOTA_FREE_STORAGE_BYTES: "1000",
    };
    const dayPrev = new Date("2026-12-27T12:00:00.000Z");
    const dayNow = new Date("2026-12-28T11:00:00.000Z");

    db.run("INSERT INTO networks (network_id, owner_id, name) VALUES ('net_free_hot', 'u_1', 'Hot Free Net')");
    db.run("INSERT INTO networks (network_id, owner_id, name) VALUES ('net_pro_ok', 'u_2', 'Pro Net')");
    db.run("INSERT INTO networks (network_id, owner_id, name) VALUES ('net_team_ov', 'u_3', 'Team Override Net')");
    db.run("INSERT INTO networks (network_id, owner_id, name) VALUES ('net_frozen', 'u_4', 'Frozen Net')");

    db.run("INSERT INTO plan_accounts (account_id, owner_user_id, network_id, tier_id, status) VALUES ('a1', 'u_2', 'net_pro_ok', 'pro', 'active')");
    db.run("INSERT INTO plan_accounts (account_id, owner_user_id, network_id, tier_id, status) VALUES ('a2', 'u_4', 'net_frozen', 'pro', 'suspended')");

    setTenantControl(db, { networkId: "net_team_ov", tierOverride: "team", updatedBy: "admin" });
    setTenantControl(db, { networkId: "net_frozen", frozen: true, freezeReason: "spam flood by alice", updatedBy: "admin" });

    // Previous day storage counts toward cumulative total, NOT toward today's active/tasks
    checkAndConsumeStorageQuota(db, { networkId: "net_pro_ok", bytes: 500, now: dayPrev, env });
    checkAndConsumeDailyTaskQuota(db, { networkId: "net_pro_ok", increment: 40, now: dayPrev, env });

    // Today's activity: net_free_hot hits 92% tasks & 75% storage -> critical + elevated alerts
    checkAndConsumeDailyTaskQuota(db, { networkId: "net_free_hot", increment: 92, now: dayNow, env });
    checkAndConsumeStorageQuota(db, { networkId: "net_free_hot", bytes: 750, now: dayNow, env });
    checkAndConsumeDailyTaskQuota(db, { networkId: "net_pro_ok", increment: 10, now: dayNow, env });

    const monitor = createTenantRateMonitor({ windowMs: 60_000 });
    monitor.recordWrite("net_free_hot", 95, dayNow.getTime());
    monitor.recordWrite("net_pro_ok", 5, dayNow.getTime());
    monitor.recordQuotaHit("tasks_daily");
    monitor.recordQuotaHit("tasks_daily");
    monitor.recordQuotaHit("storage_bytes");

    const snap = collectTenantMetrics(db, { now: dayNow, env, anonSalt: "unit-salt", rateMonitor: monitor, topN: 5 });

    expect(snap.day_utc).toBe("2026-12-28");
    expect(snap.total_networks).toBe(4);
    expect(snap.active_networks_today).toBe(2);
    expect(snap.tasks_today_total).toBe(102);
    expect(snap.storage_bytes_total).toBe(1250);
    expect(snap.frozen_networks).toBe(1);
    expect(snap.tier_distribution).toEqual({ free: 2, pro: 1, team: 1 });
    expect(snap.quota_hits_in_window).toEqual({ networks: 0, nodes: 0, tasks_daily: 2, storage_bytes: 1, sse_connections: 0 });

    expect(snap.top_networks).toHaveLength(2);
    const hot = snap.top_networks[0]!;
    expect(hot.anon_network_id).toBe(anonymizeNetworkId("net_free_hot", "unit-salt"));
    expect(hot.anon_network_id).toMatch(/^anon_[0-9a-f]{12}$/);
    expect(hot.tier).toBe("free");
    expect(hot.tasks_today).toBe(92);
    expect(hot.tasks_utilization).toBe(0.92);
    expect(hot.storage_bytes).toBe(750);
    expect(hot.storage_utilization).toBe(0.75);
    expect(hot.writes_per_min).toBe(95);
    expect(hot.rate_alert).toBe("critical");

    const signals = snap.anomaly_alerts.map((a) => `${a.level}:${a.signal}`);
    expect(signals).toContain("critical:tasks_quota_pressure");
    expect(signals).toContain("critical:write_rate_spike");
    expect(signals).toContain("elevated:storage_quota_pressure");
  });

  test("strictly zero PII or secret leakage (never exposes usernames, owner IDs, raw network IDs, freeze reasons, or tokens)", () => {
    const db = makeDb();
    const env: NodeJS.ProcessEnv = { COMMHUB_CLOUD_MODE: "1" };
    const now = new Date("2026-12-28T11:00:00.000Z");

    const rawNetId = "net_sensitive_raw_id_98765";
    const username = "alice_super_private_user";
    const ownerId = "usr_sensitive_owner_54321";
    const freezeReason = "SECRET_FREEZE_REASON_utok_abc123456789";

    db.run("INSERT INTO users (user_id, username, display_name) VALUES (?1, ?2, ?3)", [ownerId, username, "Alice Private"]);
    db.run("INSERT INTO networks (network_id, owner_id, name) VALUES (?1, ?2, ?3)", [rawNetId, ownerId, "Top Secret Workspace"]);
    setTenantControl(db, { networkId: rawNetId, frozen: true, freezeReason, updatedBy: "admin_root_secret" });
    checkAndConsumeDailyTaskQuota(db, { networkId: rawNetId, increment: 1, now, env: {} });
    // Force a usage row directly even while frozen
    db.run(
      "INSERT INTO tenant_usage_daily (network_id, day_utc, tasks_count, bytes_uploaded, updated_at) VALUES (?1, ?2, 480, 190000000, ?3)",
      [rawNetId, "2026-12-28", now.toISOString()],
    );

    const monitor = createTenantRateMonitor();
    monitor.recordWrite(rawNetId, 120, now.getTime());

    const snap = collectTenantMetrics(db, { now, env, anonSalt: "privacy-salt", rateMonitor: monitor });
    const serialized = JSON.stringify(snap);

    for (const forbidden of [
      rawNetId,
      username,
      ownerId,
      "Alice Private",
      "Top Secret Workspace",
      "SECRET_FREEZE_REASON",
      "utok_abc123456789",
      "admin_root_secret",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(snap.top_networks[0]?.anon_network_id).toBe(anonymizeNetworkId(rawNetId, "privacy-salt"));
  });

  test("degrades gracefully on minimal schemas and enforces bounded sliding-window rate monitor", () => {
    const minimalDb = makeDb({ withNetworks: false, withPlan: false });
    const snap = collectTenantMetrics(minimalDb, { now: new Date("2026-12-28T11:00:00.000Z") });
    expect(snap.total_networks).toBe(0);
    expect(snap.active_networks_today).toBe(0);
    expect(snap.tasks_today_total).toBe(0);
    expect(snap.storage_bytes_total).toBe(0);
    expect(snap.top_networks).toEqual([]);
    expect(snap.anomaly_alerts).toEqual([]);

    // Bounded eviction & window expiry
    const monitor = createTenantRateMonitor({ windowMs: 1_000, maxTrackedNetworks: 100 });
    const t0 = 1_000_000;
    for (let i = 0; i < 120; i++) monitor.recordWrite(`net_${i}`, 1, t0);
    expect(monitor.getAllActiveRates(t0).size).toBeLessThanOrEqual(100);
    expect(monitor.getWriteRate("net_119", t0)).toBe(1);
    expect(monitor.getWriteRate("net_119", t0 + 1_500)).toBe(0);
    monitor.reset();
    expect(monitor.getAllActiveRates(t0).size).toBe(0);
  });

  test("every TENANT_METRICS_SQL query translates cleanly to PostgreSQL via sqliteToPostgres", () => {
    for (const [name, sql] of Object.entries(TENANT_METRICS_SQL)) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, name).toBeGreaterThan(0);
      expect(pg, name).not.toContain("julianday");
      expect(pg, name).not.toContain("json_extract");
      expect(pg, name).not.toContain("datetime(");
      expect(pg.toLowerCase(), name).not.toContain("rowid");
      expect(pg, name).not.toMatch(/\?\d+/);
    }
  });
});

describe("deploy/cloud-hub/ zero-lock-in deployment suite verification", () => {
  const deployDir = resolve(import.meta.dir, "../../deploy/cloud-hub");
  const loadDeployFiles = () => ({
    compose: readFileSync(resolve(deployDir, "docker-compose.yml"), "utf8"),
    caddy: readFileSync(resolve(deployDir, "Caddyfile"), "utf8"),
    envExample: readFileSync(resolve(deployDir, ".env.example"), "utf8"),
    backupSh: readFileSync(resolve(deployDir, "backup-pg.sh"), "utf8"),
    readme: readFileSync(resolve(deployDir, "README.md"), "utf8"),
    dockerfileHub: readFileSync(resolve(deployDir, "Dockerfile.hub"), "utf8"),
    dockerfileRelay: readFileSync(resolve(deployDir, "Dockerfile.relay"), "utf8"),
    dockerfileCaddy: readFileSync(resolve(deployDir, "Dockerfile.caddy"), "utf8"),
  });

  test("docker-compose.yml, Dockerfiles, Caddyfile, .env.example, backup-pg.sh, and README.md cover all required invariants", () => {
    // Slim server-only unit container (test798) does not COPY /workspace/deploy; full checkout runs all assertions.
    if (!existsSync(deployDir)) return;
    const files = loadDeployFiles();
    const uploadsSrc = readFileSync(resolve(import.meta.dir, "uploads.ts"), "utf8");

    // 1. Upload directory env var must match server/src/uploads.ts (plural COMMHUB_UPLOADS_DIR, never singular)
    expect(uploadsSrc).toContain("COMMHUB_UPLOADS_DIR");
    expect(files.compose).toContain("COMMHUB_UPLOADS_DIR: \"/data/uploads\"");
    expect(files.envExample).toContain("COMMHUB_UPLOADS_DIR=/data/uploads");
    expect(files.dockerfileHub).toContain("COMMHUB_UPLOADS_DIR=/data/uploads");
    expect(files.compose).not.toContain("COMMHUB_UPLOAD_DIR:");
    expect(files.envExample).not.toContain("COMMHUB_UPLOAD_DIR=");

    // 2. docker-compose.yml: PG 16 + buildable hub/relay/caddy, PG experimental & trusted proxy IPs, zero lock-in
    expect(files.compose).toContain("postgres:16-alpine");
    expect(files.compose).toContain("commhub-server:");
    expect(files.compose).toContain("dockerfile: deploy/cloud-hub/Dockerfile.hub");
    expect(files.compose).toContain("relay-server:");
    expect(files.compose).toContain("dockerfile: deploy/cloud-hub/Dockerfile.relay");
    expect(files.compose).toContain("caddy:");
    expect(files.compose).toContain("dockerfile: Dockerfile.caddy");
    expect(files.compose).toContain("COMMHUB_CLOUD_MODE");
    expect(files.compose).toContain("COMMHUB_TENANT_QUOTAS_ENABLED");
    expect(files.compose).toContain("COMMHUB_PG_EXPERIMENTAL: \"${COMMHUB_PG_EXPERIMENTAL:-1}\"");
    expect(files.compose).toContain("COMMHUB_TRUSTED_PROXY_IPS");
    expect(files.compose).toContain("https://platform.anet.sh");
    expect(files.compose).not.toContain(":latest");
    expect(files.compose).not.toContain("rds.amazonaws.com");
    expect(files.compose).not.toMatch(/5432:5432/);

    // 3. All 3 Dockerfiles use exact pinned base tags and required build steps
    expect(files.dockerfileHub).toContain("FROM oven/bun:1.3.14");
    expect(files.dockerfileHub).toContain("bun install --production");
    expect(files.dockerfileRelay).toContain("FROM oven/bun:1.3.14");
    expect(files.dockerfileRelay).toContain("bun install --production");
    expect(files.dockerfileRelay).toContain("server/src/tunnel-protocol.ts");
    expect(files.dockerfileRelay).toContain("server/src/tunnel-slug.ts");
    expect(files.dockerfileCaddy).toContain("FROM caddy:2.8.4-builder");
    expect(files.dockerfileCaddy).toContain("FROM caddy:2.8.4-alpine");
    expect(files.dockerfileCaddy).toContain("github.com/caddy-dns/vercel");
    expect(files.dockerfileCaddy).toContain("github.com/caddy-dns/cloudflare");
    for (const df of [files.dockerfileHub, files.dockerfileRelay, files.dockerfileCaddy]) {
      expect(df).not.toContain(":latest");
    }

    // 4. Caddyfile: cloud.anet.sh + relay.anet.sh + *.h.anet.sh DNS-01 (default vercel, supports cloudflare) + SSE flush_interval -1
    expect(files.caddy).toContain("cloud.anet.sh");
    expect(files.caddy).toContain("relay.anet.sh");
    expect(files.caddy).toContain("*.{$RELAY_BASE_DOMAIN:h.anet.sh}");
    expect(files.caddy).toContain("dns {$DNS_PROVIDER:vercel} {env.DNS_API_TOKEN}");
    expect(files.caddy).toContain("flush_interval -1");
    expect(files.caddy).toContain("/_tunnel/connect");

    // 5. .env.example: placeholders + PG experimental + trusted proxy + DNS_PROVIDER + password URL-encoding guidance
    expect(files.envExample).toContain("COMMHUB_CLOUD_MODE=1");
    expect(files.envExample).toContain("COMMHUB_TENANT_QUOTAS_ENABLED=1");
    expect(files.envExample).toContain("COMMHUB_PG_EXPERIMENTAL=1");
    expect(files.envExample).toContain("COMMHUB_TRUSTED_PROXY_IPS=");
    expect(files.envExample).toContain("DNS_PROVIDER=vercel");
    expect(files.envExample).toContain("URL-encode");
    expect(files.envExample).toContain("CHANGE_ME_");

    // 6. backup-pg.sh: syntax valid, hardened umask/pipefail, pg_dump, gzip -t, sha256sum, retention
    expect(files.backupSh).toContain("set -euo pipefail");
    expect(files.backupSh).toContain("umask 077");
    expect(files.backupSh).toContain("pg_dump");
    expect(files.backupSh).toContain("gzip -t");
    expect(files.backupSh).toContain("sha256sum");
    expect(files.backupSh).toContain("BACKUP_RETENTION_DAYS");
    expect(files.backupSh).not.toContain("/tmp/");
    const bashCheck = spawnSync("bash", ["-n", resolve(deployDir, "backup-pg.sh")], { encoding: "utf8" });
    expect(bashCheck.status).toBe(0);

    // 7. README.md: --build bootstrap, URL-encoding note, and 5-minute Singapore -> Hong Kong cutover runbook
    expect(files.readme).toContain("docker compose up -d --build");
    expect(files.readme).toContain("URL-encode");
    expect(files.readme).toContain("TTL=60s");
    expect(files.readme).toContain("pg_dump");
    expect(files.readme).toContain("pg_restore");
    expect(files.readme).toContain("Hong Kong");

    // 8. Optional docker compose config validation when docker CLI is available on the host
    const hasDocker = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
    if (hasDocker.status === 0) {
      const cfg = spawnSync("docker", ["compose", "config", "-q"], {
        cwd: deployDir,
        encoding: "utf8",
        env: {
          ...process.env,
          POSTGRES_PASSWORD: "placeholderhexpassword0123456789",
          TENANT_METRICS_ANON_SALT: "0123456789abcdef0123456789abcdef",
          RELAY_SIGNING_SECRET: "fedcba9876543210fedcba9876543210",
          ACME_EMAIL: "ops@example.com",
        },
      });
      expect(cfg.status, cfg.stderr).toBe(0);
    }
  });

  test("deploy/cloud-hub/ contains zero real public IPs, live tokens, or hardcoded secrets", () => {
    if (!existsSync(deployDir)) return;
    const files = loadDeployFiles();
    const allText = Object.values(files).join("\n");
    // Allow only loopback, bind-all, and RFC 1918 bridge CIDR bases used in COMMHUB_TRUSTED_PROXY_IPS
    const ipv4s = allText.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? [];
    const allowedIps = new Set(["127.0.0.1", "0.0.0.0", "10.0.0.0", "172.16.0.0"]);
    for (const ip of ipv4s) {
      expect(allowedIps.has(ip), `unexpected IPv4 literal in deploy/cloud-hub/: ${ip}`).toBe(true);
    }
    for (const secretPrefix of ["ghp_", "github_pat_", "utok_", "anet_plan_", "AKIA", "sk-ant-", "sk-proj-"]) {
      expect(allText).not.toContain(secretPrefix);
    }
  });
});
