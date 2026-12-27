#!/usr/bin/env bash
# Run a single case by number: /harness/run-case.sh N
# Reads cases/case-NN-*.sh
set -u
N="${1:?usage: run-case.sh <case-number>}"
[[ $N =~ ^([1-9]|1[0-4])$ ]] || exit 2
export HOME="/tmp/home-$N"
mkdir -p "$HOME" || exit 1
export COMMHUB_DB="$HOME/commhub.db"
ART_DIR="/artifacts/case-$N"
mkdir -p "$ART_DIR"
export ART_DIR
export HUB_URL=http://127.0.0.1:9200

files=(/app/tests/test-rename-identity/cases/case-$(printf '%02d' "$N")-*.sh)
[[ ${#files[@]} == 1 && -f ${files[0]} ]] || exit 1
CASE_FILE=${files[0]}
[ -n "$CASE_FILE" ] || { echo "no case file for #$N (looked for /harness/cases/case-$(printf '%02d' $N)-*.sh)"; exit 1; }

echo "[run-case] starting #$N: $CASE_FILE"
timeout -k 5s 360s bash "$CASE_FILE"
RC=$?
grep -Eq "^PASS\\|$N\\|[1-9][0-9]*/" "$ART_DIR/verdict" || exit 1
echo "[run-case] #$N exit rc=$RC"
exit $RC
