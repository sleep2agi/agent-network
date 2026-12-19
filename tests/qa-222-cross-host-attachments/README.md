# Cross-host attachments · #222 and #1205

The full L1 run discovers this suite through `qa.l1`. It starts a real Hub on
loopback with private SQLite, upload and cache paths. A node token authorizes
requests to the running Hub. The test calls the agent resolver directly and
never supplies the Hub's local upload path.

| Scenario | Expected result |
| --- | --- |
| Upload and fetch | HTTP download returns the exact bytes, size, SHA-256 and a mode-0600 file |
| Second fetch | One authenticated metadata probe and no second download |
| Conflicting digest | Even with a warm cache the resolver returns `integrity_failed` |
| Size cap | `size_exceeded` before a write, with no cache or temporary file left behind |
| Tenant isolation | A second account gets 404 for metadata and data, and cannot use the first account's cache. Anonymous reads get 401 |
| Local compatibility | Only trusted local roots are accepted. A missing local file yields `not_found` |
| Expiration | An expired entry is removed by the node's cache sweeper |

## Run on a clean checkout

```bash
suite=tests/qa-222-cross-host-attachments
git archive HEAD contracts server/package.json server/package-lock.json server/src \
  agent-node/src tests/lib/safe-rm.sh "$suite" |
  docker build --build-arg SOURCE_COMMIT="$(git rev-parse HEAD)" \
    --build-arg RUNSH_BLOB="$(git rev-parse "HEAD:$suite/run.sh")" \
    -t qa-222:local -f "$suite/Dockerfile" -
docker run --rm --init --network=none --cpus=2 qa-222:local
```

A successful run prints the source commit, the verified script blob and
`PASS=24 FAIL=0`. A mismatch stops the run before the Hub starts. Docker
build needs access to Debian packages and the locked server dependencies.

This suite covers the Hub and agent HTTP boundary inside one container.
Desktop packaging, Windows filesystem behavior and physical cross-host
delivery need separate acceptance tests.
