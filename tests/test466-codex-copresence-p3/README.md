# test466 — real Codex co-presence identity teardown

This offline regression covers issue #466 and PR #477. It starts a loopback
Hub, a real Codex 0.147.0 app-server and remote TUI, and the agent-node bridge
built from this checkout. No host accounts, sockets or data are mounted.

The earlier #604 run stalled at interactive sign-in. The disposable HOME now
contains synthetic local login state so the TUI can render without an
external account. The test sends no prompts and makes no inference claims.
The bridge lives in a root-owned package tree under `/opt` to keep package
identity checks intact. Only runtime state and a copy of the CLI are writable.

## Run from a clean checkout

```sh
suite=tests/test466-codex-copresence-p3
docker build -f "$suite/Dockerfile" -t test466 \
  --build-arg SOURCE_COMMIT="$(git rev-parse HEAD)" \
  --build-arg RUNSH_BLOB="$(git rev-parse HEAD:$suite/run.sh)" .
docker run --rm --init --network none test466
docker run --rm --init --network none --user 1001:1001 --read-only \
  --tmpfs /tmp:rw,exec,nosuid,nodev,size=384m,mode=1777 test466
```

## What must hold

- Stop removes the marked generation, including a detached descendant.
  A foreign same-name app-server survives. A lost bridge still permits cleanup.
- Stopping from inside the TUI returns 2 and leaves the marker and server
  intact. Corrupt identity and a mixed process group fail closed. Ordinary
  marker-free nodes retain their legacy cleanup.
- Four live mutations expose an unguarded name sweep, a missed real marker
  carrier, an unreadable post-kill rescan treated as success, and a corrupt
  marker falling through to the name sweep. Each probe must pass before
  mutation, exhibit the specific regression, and pass after byte restoration.

A second full lifecycle in a fresh sandbox must produce the same 55 checks.
