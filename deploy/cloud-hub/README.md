# ANet Cloud Hub & Relay — Zero-Lock-In Deployment Suite (`deploy/cloud-hub/`)

Standard Docker Compose deployment for `cloud.anet.sh` (managed multi-tenant Hub) + `relay.anet.sh` / `*.h.anet.sh` (outbound WSS reverse-tunnel relay).

- **Zero cloud-vendor lock-in**: runs identically on AWS Singapore, Alibaba Cloud Hong Kong, AWS Hong Kong, or any Linux Docker host (no RDS, ALB, EKS, or proprietary logging agents).
- **SSE & WebSocket ready**: Caddy enforces `flush_interval -1` and infinite stream timeouts (`read_timeout 0` / `write_timeout 0`).
- **Privacy & security**: PostgreSQL stays strictly on the internal Docker bridge network; `tenant-metrics.ts` anonymizes `network_id` and never exports usernames, message bodies, tokens, or credentials.

## 1. Initial Bootstrap (Any Linux Docker Host)

```bash
cd deploy/cloud-hub
cp .env.example .env
# Edit .env with strong random values (e.g. `openssl rand -hex 24`) — never commit .env.
# Note: use an alphanumeric/hex POSTGRES_PASSWORD, or URL-encode special characters (`@`, `:`, `%`, `/`, `#`) in DATABASE_URL.
# Keep COMMHUB_PG_EXPERIMENTAL=1 (required by PostgreSQL transactional features / Plan)
# and COMMHUB_TRUSTED_PROXY_IPS / RELAY_TRUSTED_PROXY_IPS aligned with the internal Caddy bridge CIDR.
# Set RELAY_SIGNING_SECRET (relay-server) and COMMHUB_TUNNEL_SECRET (commhub-server) to the same strong random hex value (no hardcoded defaults).
# Optional Google OAuth (`GOOGLE_OAUTH_*`; ensure `GOOGLE_OAUTH_ALLOWED_ORIGINS` includes the origin of `GOOGLE_OAUTH_REDIRECT_URI`, e.g. `https://platform.anet.sh,https://cloud.anet.sh`)
# and Phone SMS OTP (`SMS_ALLOWED_REGIONS`, `SMS_WEBHOOK_*` or `ALIYUN_SMS_*`) remain disabled fail-closed when left empty.
# Set DNS_PROVIDER=vercel (default for anet.sh) or cloudflare with your DNS_API_TOKEN.
chmod 600 .env
docker compose up -d --build
```

All three application images (`Dockerfile.hub`, `Dockerfile.relay`, and `Dockerfile.caddy` with pinned `caddy-dns/vercel@v0.0.2` and `caddy-dns/cloudflare@v0.1.0` DNS-01 plugins) are built reproducibly from pinned base tags (`oven/bun:1.3.14`, `caddy:2.8.4-builder`, `caddy:2.8.4-alpine`) and lockfile-backed dependency installs (`server/package-lock.json` via `--frozen-lockfile`). The `relay-server` mounts a persistent `relay_data` volume at `/var/lib/anet-relay` (`RELAY_REGISTRY_PATH=/var/lib/anet-relay/registry.json`) so Pro fixed subdomain ownership and 30-day anti-squatting cooling windows survive container restarts.

Verify health locally on the host:

```bash
docker compose exec commhub-server bun -e 'console.log(await (await fetch("http://127.0.0.1:3000/api/hub/capabilities")).json())'
docker compose exec relay-server bun -e 'console.log(await (await fetch("http://127.0.0.1:8787/_relay/health")).json())'
```

## 2. Daily PostgreSQL Backups & Restore Verification

Install a daily cron entry (03:15 UTC):

```cron
15 3 * * * /srv/agent-network/deploy/cloud-hub/backup-pg.sh >> /var/log/anet-pg-backup.log 2>&1
```

Manual backup & checksum verification:

```bash
chmod +x ./backup-pg.sh
./backup-pg.sh
sha256sum -c /var/backups/anet-cloud-hub/commhub-*.sql.gz.sha256
```

Restore into a clean PostgreSQL 16 container:

```bash
gunzip -c /var/backups/anet-cloud-hub/commhub-<STAMP>.sql.gz \
  | docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U commhub -d commhub
```

## 3. 5-Minute Region Cutover Runbook (AWS Singapore → Hong Kong)

Because state lives solely in PostgreSQL 16 + uploads volume and TLS is managed by Caddy DNS-01, migrating from Singapore (`<SOURCE_SG_IP>`) to Hong Kong (`<TARGET_HK_IP>`, e.g. Alibaba Cloud HK or AWS HK) requires **~5 minutes of cutover window**:

### T-24h: Prepare DNS & Warm Target Host
1. Lower DNS A-record TTL to **`TTL=60s`** for `cloud.anet.sh`, `relay.anet.sh`, and `*.h.anet.sh`.
2. Provision the target Hong Kong Linux Docker host, clone the pinned commit, copy `.env` (`chmod 600`), and pre-build images:
   ```bash
   docker compose build
   docker compose up -d postgres
   ```
3. Pre-sync historical uploads and `relay_data` (`registry.json`) via `rsync -az` from `<SOURCE_SG_IP>` to `<TARGET_HK_IP>`.

### T-5m: Freeze Writes, Final `pg_dump`, Restore on HK
1. On Singapore (`<SOURCE_SG_IP>`), stop write traffic while keeping PostgreSQL running:
   ```bash
   docker compose stop commhub-server relay-server
   ./backup-pg.sh
   ```
2. Copy the verified dump + `.sha256` to Hong Kong (`<TARGET_HK_IP>`) and run final incremental uploads `rsync`:
   ```bash
   scp /var/backups/anet-cloud-hub/commhub-<STAMP>.sql.gz* ops@<TARGET_HK_IP>:/var/backups/anet-cloud-hub/
   ```
3. On Hong Kong (`<TARGET_HK_IP>`), verify checksum, restore via `pg_dump` SQL stream (or `pg_restore` for custom-format archives), and boot all services:
   ```bash
   sha256sum -c /var/backups/anet-cloud-hub/commhub-<STAMP>.sql.gz.sha256
   gunzip -c /var/backups/anet-cloud-hub/commhub-<STAMP>.sql.gz \
     | docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U commhub -d commhub
   docker compose up -d --build
   ```
4. Smoke-check `GET /api/hub/capabilities` and `GET /_relay/health` on Hong Kong before switching DNS.

### T-0: Flip DNS (`TTL=60s`) & Verify
1. Update DNS A records for `cloud.anet.sh`, `relay.anet.sh`, and `*.h.anet.sh` from `<SOURCE_SG_IP>` to `<TARGET_HK_IP>`.
2. Local Desktop Hubs automatically reconnect to `relay.anet.sh` with monotonically increasing `conn_epoch` (zero-zombie takeover).
3. Keep `<SOURCE_SG_IP>` stopped (read-only archive) for 24 hours as an instant rollback point, then restore DNS TTL to `300s`.
