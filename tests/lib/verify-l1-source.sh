#!/bin/sh
# scripts/qa.sh supplies the checked-out commit and the Git blob for run.sh.
# A Docker build cannot derive HEAD from a source archive. Validate the IDs
# and compare the actual script bytes before any tests or services start.
set -eu
script=$1
commit=$2
blob=$3
if ! printf '%s\n' "$commit" | LC_ALL=C grep -Eq '^[0-9a-f]{40}$' || [ "${#commit}" != 40 ]; then
  echo "FAIL: build with --build-arg SOURCE_COMMIT=<full SHA>" >&2
  exit 1
fi
[ -f "$script" ] && [ -r "$script" ] || { echo "FAIL: unreadable test runner" >&2; exit 1; }
actual=$( { printf 'blob %d\0' "$(wc -c < "$script")"; cat "$script"; } | sha1sum | cut -d' ' -f1 )
if [ -z "$blob" ] || [ "$actual" != "$blob" ]; then
  echo "FAIL: RUNSH_BLOB does not match run.sh" >&2
  exit 1
fi
echo "source_commit=$commit runsh_blob=$actual"
