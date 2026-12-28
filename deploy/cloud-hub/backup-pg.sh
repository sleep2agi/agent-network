#!/usr/bin/env bash
# Daily PostgreSQL backup + integrity verification + retention cleanup for deploy/cloud-hub/.
# Zero cloud lock-in: writes locally and optionally mirrors to any S3-compatible bucket
# (AWS S3, Alibaba Cloud OSS S3-compat, Cloudflare R2, MinIO).
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-${SCRIPT_DIR}/.env}"
if [ -f "${ENV_FILE}" ]; then
  set -a
  # shellcheck disable=SC1090
  . "${ENV_FILE}"
  set +a
fi

POSTGRES_USER="${POSTGRES_USER:-commhub}"
POSTGRES_DB="${POSTGRES_DB:-commhub}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/anet-cloud-hub}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.yml}"

mkdir -p "${BACKUP_DIR}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="${BACKUP_DIR}/${POSTGRES_DB}-${STAMP}.sql.gz"
TMP_FILE="$(mktemp "${BACKUP_DIR}/.pgdump-XXXXXX.sql.gz")"
trap 'rm -f "${TMP_FILE}"' EXIT

if [ -n "${DATABASE_URL:-}" ]; then
  pg_dump --no-owner --no-privileges --format=plain "${DATABASE_URL}" | gzip -9 > "${TMP_FILE}"
else
  docker compose -f "${COMPOSE_FILE}" exec -T postgres \
    pg_dump --no-owner --no-privileges --format=plain -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" \
    | gzip -9 > "${TMP_FILE}"
fi

# Verify gzip stream integrity and non-empty payload before publishing.
gzip -t "${TMP_FILE}"
SIZE_BYTES="$(wc -c < "${TMP_FILE}")"
if [ "${SIZE_BYTES}" -le 64 ]; then
  echo "error: backup archive unexpectedly small (${SIZE_BYTES} bytes)" >&2
  exit 1
fi

mv "${TMP_FILE}" "${OUT_FILE}"
sha256sum "${OUT_FILE}" > "${OUT_FILE}.sha256"
echo "backup_ok file=${OUT_FILE} bytes=${SIZE_BYTES}"

# Optional off-host mirror to any S3-compatible object store.
if [ -n "${S3_BACKUP_BUCKET:-}" ]; then
  S3_ARGS=()
  if [ -n "${S3_ENDPOINT_URL:-}" ]; then
    S3_ARGS+=(--endpoint-url "${S3_ENDPOINT_URL}")
  fi
  aws s3 cp "${S3_ARGS[@]}" "${OUT_FILE}" "s3://${S3_BACKUP_BUCKET}/pg/$(basename "${OUT_FILE}")"
  aws s3 cp "${S3_ARGS[@]}" "${OUT_FILE}.sha256" "s3://${S3_BACKUP_BUCKET}/pg/$(basename "${OUT_FILE}").sha256"
  echo "mirror_ok bucket=${S3_BACKUP_BUCKET}"
fi

# Retention cleanup (keep last BACKUP_RETENTION_DAYS days locally).
find "${BACKUP_DIR}" -maxdepth 1 -type f \( -name "${POSTGRES_DB}-*.sql.gz" -o -name "${POSTGRES_DB}-*.sql.gz.sha256" \) \
  -mtime "+${BACKUP_RETENTION_DAYS}" -delete
