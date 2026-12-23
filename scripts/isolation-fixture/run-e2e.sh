#!/usr/bin/env bash
# #4801 (#4063-A2) — 一键端到端本地隔离 Hub + 双节点安全夹具（N1 / N2 / N4 + 撤销即时生效）
#
# 特性：
#   · 自动创建独立临时目录 ROOT（mktemp -d），绝不碰 ~/.commhub 或 ~/.anet；
#   · 自动绑定 127.0.0.1 随机空闲临时端口（HUB_PORT=0），绝不碰生产 :9200；
#   · trap EXIT/INT/TERM 确保无论通过还是失败，100% 停止临时 Hub 进程并清理临时目录；
#   · 可选环境变量 E2E_META_OUT=<path> 输出 {root, pid, port} 供自动化测试验证退出后清理是否彻底。

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
BUN=${BUN_BIN:-$(command -v bun || true)}
[[ -n "$BUN" ]] || { echo "FAIL: bun not found on PATH" >&2; exit 1; }

ROOT=$(mktemp -d "${TMPDIR:-/tmp}/anet-iso-e2e-XXXXXX")
HUB_PID=""
HUB_PORT=""

cleanup() {
  local rc=$?
  ROOT="$ROOT" HUB_PORT="${HUB_PORT:-0}" "$SCRIPT_DIR/hub.sh" --stop >/dev/null 2>&1 || true
  if [[ -n "$HUB_PID" ]] && kill -0 "$HUB_PID" 2>/dev/null; then
    kill "$HUB_PID" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$HUB_PID" 2>/dev/null || break; sleep 0.1; done
    kill -9 "$HUB_PID" 2>/dev/null || true
  fi
  rm -rf "$ROOT"
  exit "$rc"
}
trap cleanup EXIT INT TERM

ROOT="$ROOT" \
HUB_PORT="${HUB_PORT:-0}" \
ANET_REPO_ROOT="$REPO_ROOT" \
BUN_BIN="$BUN" \
COMMHUB_SOURCE_DIRECTORY_PREVIEW=1 \
COMMHUB_SESSION_ATTACH_PREVIEW=1 \
  "$SCRIPT_DIR/hub.sh"

HUB_PORT=$(cat "$ROOT/hub.port")
HUB_PID=$(cat "$ROOT/hub.pid")

if [[ -n "${E2E_META_OUT:-}" ]]; then
  python3 - "$E2E_META_OUT" "$ROOT" "$HUB_PID" "$HUB_PORT" <<'PY'
import json, pathlib, sys
pathlib.Path(sys.argv[1]).write_text(json.dumps({
    "root": sys.argv[2],
    "pid": int(sys.argv[3]),
    "port": int(sys.argv[4]),
}) + "\n")
PY
fi

ROOT="$ROOT" \
HUB_PORT="$HUB_PORT" \
COMMHUB_DB="$ROOT/hub.db" \
  "$BUN" "$SCRIPT_DIR/run-e2e.ts"
