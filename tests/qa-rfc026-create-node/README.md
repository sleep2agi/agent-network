# RFC-026 · Create a node and receive a task

The `qa-rfc026-create-node` job in `.github/workflows/qa.yml` runs two suites. Build the Docker image from a clean checkout of the repository root. The scripts move the image's Node executable to simulate an nvm installation. Run them only inside the disposable container.

```bash
suite=tests/qa-rfc026-create-node
docker build -f "$suite/Dockerfile" -t anet-qa-rfc026-create-node \
  --build-arg SOURCE_COMMIT="$(git rev-parse HEAD)" \
  --build-arg RUNSH_BLOB="$(git rev-parse "HEAD:$suite/run.sh")" \
  --build-arg NVM_BLOB="$(git rev-parse "HEAD:$suite/nvm-sendtask-smoke.sh")" .
docker run --rm --network none --init anet-qa-rfc026-create-node
```

The image uses pinned Node and Bun base images, installs workspace dependencies with `npm ci`, and installs local CLI and node tarballs inside the container. The wrapper checks both runner blobs before starting a Hub. The two suites have independent SQLite files and loopback ports. Both must pass.

- `run.sh` runs a real Hub and host supervisor on the first fixture. It checks registration, caller and network scope, child limits, work directory, and process survival with Node outside the standard PATH. The crash/reaper timing case J is still skipped.
- `nvm-sendtask-smoke.sh` starts a second Hub and a single daemon. A user claiming a different name must get `from_session_identity_mismatch`. The authenticated sender then dispatches a task. The test waits for a consumption or runtime-submission timestamp for that specific task, network, sender and child. No model service is required. The test makes no assertion about a model reply.

## Scenario coverage

| # | Scenario | Live impl will assert | RFC § |
|---|---|---|---|
| A | admin create succeeds | curl /mcp create_node → daemon SSE → fork → child register → status=succeeded; child real `think()` smoke | §2.5 |
| B | member/viewer role gate | non-admin → 403 insufficient_role_for_create_node, no orphan row | §4.1.1 |
| C | cross-tenant SEC-1 | netA admin → netB daemon rejected; cross-net injection blocked; child ntok scope=caller_net | §4.3 |
| D | secret 不落库 (F1) | env_blob 不在 DB, env_keys-only 字段; hub Map evicted after daemon get | §4.4 |
| E | structured validation (F2) | name/runtime/flag 注入全拒; 0 shell; hub + daemon 双层 | §4.2.2 |
| F | daemon_max_children | N+1 rejected hub + daemon | §4.2.4 |
| G | env_refs strict (C1) | 5 sub-case + safe serializer escapes newline/quote | §4.4.7 |
| H | daemon node_id 强绑 (C2) | daemonB cannot get/ack daemonA's request | §4.1.4 |
| I | ANET_BIN PATH poison (C3) | pin'd absolute path; PATH 投毒不影响 fork | §4.2.6 |
| J (skipped) | mint-evict 失败 (C4) | hub crash + daemon crash 双 case → orphan child-ntok revoke | §4.4.8 |
| K | channels fail-closed (C5) | non-empty channels rejected hub + daemon | §4.2.5 |
