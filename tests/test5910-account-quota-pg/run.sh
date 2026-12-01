#!/usr/bin/env bash
# test5910-account-quota-pg —— #5910 PR1（账号额度列）在真 PostgreSQL 上的验收。
#
# 负责人 2026-12-01 指定的六条，全部在**一个容器里**的临时 PostgreSQL 上跑，
# 不碰任何生产库、不连任何外部服务：
#
#   a) 空库启动：新代码从零建库，`nodes.account_quota` / `networks.quota_salt` 两列都在
#   b) 老库加列：用 main（OLD_COMMIT）建库，先写入 networks / nodes 各一行，
#      再用新代码启动 —— 列加上、老数据不变
#   c) 重复启动：同一个已加列的库再启动一次不报错
#   d) 四种写入：有值 / 缺键 / 显式 null / 坏值（走真 HTTP 的 report_status）
#   e) 并发首次生成盐：20 个独立连接（20 个进程）全部读到同一个值，且库里就是它
#      + 变异：去掉 `AND quota_salt IS NULL` 必须变红（红的输出会打印出来）
#   f) 回滚：老代码连这个已加列的库启动、心跳正常，列与新数据不被破坏
set -euo pipefail
printf 'source_commit=%s\n' "${SOURCE_COMMIT:-unknown}"

SUITE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d /tmp/test5910.XXXXXX)"
chmod 0755 "$WORK"
export HOME="$WORK/home"; mkdir -p "$HOME"

PG_PORT=25410
PGDATA="$WORK/pgdata"; PGSOCK="$WORK/pgsock"
mkdir -p "$PGDATA" "$PGSOCK"; chown postgres:postgres "$PGDATA" "$PGSOCK"

PG_BIN="$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -n 1)"
echo "[pg] $("$PG_BIN/postgres" --version)"

cleanup() {
  if [ -n "${ARTIFACT_DIR:-}" ]; then
    mkdir -p "$ARTIFACT_DIR"
    cp "$PGSOCK/pg.log" "$ARTIFACT_DIR/test5910-pg.log" 2>/dev/null || true
    for f in "$WORK"/*.log; do [ -e "$f" ] && cp "$f" "$ARTIFACT_DIR/test5910-$(basename "$f")" 2>/dev/null || true; done
  fi
  runuser -u postgres -- "$PG_BIN/pg_ctl" -D "$PGDATA" -m immediate stop >/dev/null 2>&1 || true
}
trap cleanup EXIT

runuser -u postgres -- "$PG_BIN/initdb" -D "$PGDATA" -U postgres --auth-local=trust --auth-host=scram-sha-256 >/dev/null
runuser -u postgres -- "$PG_BIN/pg_ctl" -D "$PGDATA" -l "$PGSOCK/pg.log" -w \
  -o "-p $PG_PORT -k $PGSOCK -c listen_addresses=127.0.0.1" start >/dev/null

psql_admin() { runuser -u postgres -- "$PG_BIN/psql" -h "$PGSOCK" -p "$PG_PORT" -U postgres -v ON_ERROR_STOP=1 -q "$@"; }

PG_USER=anet_quota
PG_PW="quota-$(od -An -tx8 -N8 /dev/urandom | tr -d ' ')"
psql_admin -d postgres -c "CREATE ROLE $PG_USER LOGIN PASSWORD '$PG_PW'"
for db in aq_a_test aq_b_test aq_salt_test aq_saltmut_test; do
  psql_admin -d postgres -c "CREATE DATABASE $db OWNER $PG_USER"
done

export PGPASSWORD="$PG_PW"
export TEST5910_PG_PORT="$PG_PORT"
export TEST5910_PG_USER="$PG_USER"
export TEST5910_PG_URL_BASE="postgres://$PG_USER:$PG_PW@127.0.0.1:$PG_PORT"
export TEST5910_PSQL="$PG_BIN/psql"
export TEST5910_NEW_DIR=/work/server
export TEST5910_OLD_DIR=/work-old/server
export TEST5910_WORK="$WORK"

cd /work/server
rc=0
bun "$SUITE_DIR/check.ts" || rc=$?
echo "[normal] check.ts rc=$rc"

# 变异：把 `AND quota_salt IS NULL` 去掉，并发首次生成盐必须红（证明 e 的用例不是空转）。
if [ "$rc" -ne 0 ]; then
  echo "SKIP mutation: the baseline run already failed"
  exit "$rc"
fi
# 变异件：复制一份新代码，只去掉那一句的行锁判据。
rm -rf /work/server-mut
cp -a /work/server /work/server-mut
sed -i 's/ AND quota_salt IS NULL//' /work/server-mut/src/account-quota-store.ts
if grep -q 'AND quota_salt IS NULL' /work/server-mut/src/account-quota-store.ts; then
  echo "FAIL mutation setup: could not remove AND quota_salt IS NULL"
  exit 1
fi
mut_rc=0
TEST5910_NEW_DIR=/work/server-mut bun "$SUITE_DIR/check.ts" --salt-only --mutated || mut_rc=$?
if [ "$mut_rc" -eq 0 ]; then
  echo "FAIL mutation: 去掉 AND quota_salt IS NULL 之后并发用例仍然通过（用例没有盯住这句）"
  exit 1
fi
echo "PASS mutation: 去掉 AND quota_salt IS NULL → 并发用例变红（rc=$mut_rc）"
echo "ALL PASS test5910-account-quota-pg"
