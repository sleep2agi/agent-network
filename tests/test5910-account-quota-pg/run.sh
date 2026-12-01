#!/usr/bin/env bash
# test5910-account-quota-pg —— #5910 PR1（账号额度列）在真 PostgreSQL 上的验收。
#
# 独立 CI job（`.github/workflows/account-quota-postgres.yml`），不依赖 full-qa 标签。
# 全部在**容器内的临时 PostgreSQL** 上跑（127.0.0.1、临时 HOME），不碰任何生产库。
#
#   a) 空库启动：新代码从零建库，`nodes.account_quota` / `networks.quota_salt` 两列都在
#   b) 老库加列：main（OLD_COMMIT，构建时断言 HEAD）建库、写入 networks / nodes 各一行，
#      新代码启动后列加上、**整行老列不变**
#   c) 重复启动：同一个已加列的库再启动不报错，日志里没有建表/加列的未处理错误
#   d) 四种写入（真 HTTP report_status）：有值 / 缺键 / 显式 null / 坏值；盐每次都一致
#   e) 5 个新网络 × 20 个独立进程（各一个 PgAdapter）；起跑栅栏让 20 个连接都读到 NULL 后
#      一起放行；每个网络 distinct=1；pg_stat_activity 同时有 20 条连接
#      + 变异：去掉 `AND quota_salt IS NULL` 必须红，且必须红在「同一个盐」那条上、distinct≥2
#   f) 回滚：老代码连已加列的库启动、心跳正常；再用新代码启动一次，写入仍正常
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
# 库名必须匹配 db-adapter 的 test-only 形状 `anet_*_test`（COMMHUB_TEST_PG_URL）。
for db in anet_quota_a_test anet_quota_b_test anet_quota_salt_test anet_quota_saltmut_test; do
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
bun "$SUITE_DIR/check.ts" 2>&1 | tee "$WORK/check.log" || rc=$?
echo "[normal] check.ts rc=$rc"

if [ "$rc" -ne 0 ]; then
  echo "FAIL: baseline run failed (see above); the mutation check is not evidence of anything"
  exit "$rc"
fi

# 变异：复制一份新代码，只去掉那一句的行锁判据。
rm -rf /work/server-mut
cp -a /work/server /work/server-mut
sed -i 's/ AND quota_salt IS NULL//' /work/server-mut/src/account-quota-store.ts
if grep -q 'AND quota_salt IS NULL' /work/server-mut/src/account-quota-store.ts; then
  echo "FAIL mutation setup: could not remove AND quota_salt IS NULL"
  exit 1
fi

mut_log="$WORK/mutation.log"
mut_rc=0
TEST5910_NEW_DIR=/work/server-mut bun "$SUITE_DIR/check.ts" --salt-only --mutated >"$mut_log" 2>&1 || mut_rc=$?
tail -n 20 "$mut_log"

if [ "$mut_rc" -eq 0 ]; then
  echo "FAIL mutation: 去掉 AND quota_salt IS NULL 之后并发用例仍然通过（用例没有盯住这句）"
  exit 1
fi
# 只认「同一个盐」那条 FAIL + distinct≥2；其它任何失败都不算变红证据。
if ! grep -q '^FAIL e) 5 个网络 × 20 进程.*同一个盐' "$mut_log"; then
  echo "FAIL mutation: 红在别处（不是「同一个盐」那条），不算变红证据"
  exit 1
fi
# distinct 可能是两位数（12/15…），正则要覆盖任意 ≥2 的整数。
if ! grep -qE 'distinct=([2-9]|[1-9][0-9]+)( |$)' "$mut_log"; then
  echo "FAIL mutation: 「同一个盐」红了但 distinct<2（不是并发覆盖造成的）"
  exit 1
fi
# 红必须是「并发覆盖」而不是「连接/栅栏没跑起来」：5 轮都得 ready=20 且 connections=20。
rounds_ok=$(grep -cE 'ready=20 connections=20' "$mut_log" || true)
if [ "$rounds_ok" -ne 5 ]; then
  echo "FAIL mutation: 变异日志里只有 $rounds_ok/5 轮 ready=20 connections=20，红的成因不是并发"
  exit 1
fi
echo "PASS mutation: 去掉 AND quota_salt IS NULL → 「同一个盐」变红且 distinct≥2"

# 盐不得出现在任何日志/产物里（负责人 2026-12-01 第 5 轮：先拷贝再扫、个数必须对、加自检）。
if [ -n "${ARTIFACT_DIR:-}" ]; then
  mkdir -p "$ARTIFACT_DIR"
  salts_file="$WORK/salts.txt"
  : > "$salts_file"
  for db in anet_quota_b_test anet_quota_salt_test anet_quota_saltmut_test; do
    PGPASSWORD="$PG_PW" "$TEST5910_PSQL" -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$db" \
      -tAc "SELECT quota_salt FROM networks WHERE quota_salt IS NOT NULL" >> "$salts_file" 2>>"$WORK/psql-salt.err" || true
  done
  salt_count=$(grep -c . "$salts_file" || true)
  echo "salt values collected: $salt_count"
  if [ "$salt_count" -eq 0 ]; then
    echo "FAIL leak: 一个盐都没取到（psql 报错见 $WORK/psql-salt.err），不能算 0 命中"
    exit 1
  fi

  # 先拷贝再扫：cleanup 在 EXIT 才拷，扫描时目录几乎是空的（第 5 轮 ②）。
  cp -f "$WORK"/*.log "$ARTIFACT_DIR"/ 2>/dev/null || true
  cp -f "$PGSOCK/pg.log" "$ARTIFACT_DIR"/test5910-pg.log 2>/dev/null || true
  # 让外层 `| tee artifacts/test5910.log` 落盘（扫描目录就是挂载进去的 host artifacts）。
  sleep 2

  # 自检：写入一个盐到临时文件，必须扫得到，再删掉（证明扫描面不是空的）。
  one_salt=$(head -n 1 "$salts_file")
  selfcheck="$ARTIFACT_DIR/leak-selfcheck.txt"
  printf '%s' "$one_salt" > "$selfcheck"
  if ! grep -rFq -- "$one_salt" "$ARTIFACT_DIR" "$WORK"/*.log; then
    echo "FAIL leak: 自检失败（写进去的盐都扫不到，扫描范围有问题）"
    exit 1
  fi
  rm -f "$selfcheck"

  leaks=0
  while IFS= read -r s; do
    [ -n "$s" ] || continue
    # 只扫产物目录与运行日志；$WORK/salts.txt 是盐的来源清单，不能算泄漏。
    hits=$(grep -rF -- "$s" "$ARTIFACT_DIR" "$WORK"/*.log 2>/dev/null | wc -l || true)
    hits=$(printf '%s' "$hits" | tr -d ' ')
    leaks=$((leaks + hits))
  done < "$salts_file"
  if [ "$leaks" -ne 0 ]; then
    echo "FAIL leak: artifacts/logs 里找到 $leaks 处盐值（不打印盐本身）"
    exit 1
  fi
  # 容器退出后 workflow 还要再扫一次外层 tee 的 test5910.log；把这次要扫的盐交给它，
  # 放在 artifacts 之外、扫描后立刻删除（不上传、不长期落盘）。
  if [ -n "${SCAN_INPUT_DIR:-}" ]; then
    mkdir -p "$SCAN_INPUT_DIR"
    cp -f "$salts_file" "$SCAN_INPUT_DIR/salts.txt"
    chmod 600 "$SCAN_INPUT_DIR/salts.txt"
  fi
  # 只留盐的 sha256 清单（盐本身不落盘），方便日后核对同一性。
  ( while IFS= read -r s; do [ -n "$s" ] && printf '%s' "$s" | sha256sum | cut -d' ' -f1; done < "$salts_file" ) > "$ARTIFACT_DIR/salt-sha256.txt"
  echo "PASS leak: artifacts 全目录 + 运行日志 0 命中盐值（扫了 $salt_count 个盐，自检通过）"
fi

echo "ALL PASS test5910-account-quota-pg"
