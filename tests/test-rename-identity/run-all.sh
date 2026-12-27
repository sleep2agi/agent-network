#!/usr/bin/env bash
# Run all 14 cases sequentially, write top-level summary.
set -u
mkdir -p /artifacts
: > /artifacts/MATRIX.md
echo "# PR-5 #146 rename family — 14-case matrix" > /artifacts/REPORT.md
echo "Built at: $(date -u +%FT%TZ)" >> /artifacts/REPORT.md
echo "Stack: main HEAD (PR-1+2+3+4 merged) — agent-network / agent-node / commhub-server" >> /artifacts/REPORT.md
echo >> /artifacts/REPORT.md
echo "| # | Verdict | Detail |" >> /artifacts/MATRIX.md
echo "|---|---------|--------|" >> /artifacts/MATRIX.md

PASS_COUNT=0; FAIL_COUNT=0
for n in $(seq 1 14); do
  bash /harness/run-case.sh "$n"
  RC=$?
  if [ $RC -eq 0 ]; then
    PASS_COUNT=$((PASS_COUNT+1))
    echo "| $n | ✅ PASS | $(cut -d'|' -f3 /artifacts/case-$n/verdict) |" >> /artifacts/MATRIX.md
  else
    FAIL_COUNT=$((FAIL_COUNT+1))
    echo "| $n | ❌ FAIL | rc=$RC |" >> /artifacts/MATRIX.md
  fi
done

cat >> /artifacts/REPORT.md <<EOF
## Verdict matrix
$(cat /artifacts/MATRIX.md)

## Summary
- PASS: $PASS_COUNT / 14
- FAIL: $FAIL_COUNT / 14

EOF
cat /artifacts/REPORT.md
[[ $PASS_COUNT == 14 && $FAIL_COUNT == 0 ]]
