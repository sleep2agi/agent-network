# test673 — Claude runtime multimodal-wiring gate (#259 Y)

Locks the previously-untested half of Dashboard image attachments reaching a
Claude-runtime agent's model. Issue **#222** (cross-host attachment fetch) shipped
with a Docker e2e (`tests/qa-222-cross-host-attachments`) that proves the
**download** half (`resolveAttachmentToLocalPath` → local path). Issue **#259 Y**
(`per-model imageCapable gate + real multimodal wiring for claude-agent-sdk`)
shipped the **query** half — building the prompt as an
`AsyncIterable<SDKUserMessage>` with an image content block — but **without a
test**. This test closes that gap.

## What it proves (real inbound path, no mocks of cli.ts)

A commhub task with `meta.attachments=[{type:"file",file_id,mime:"image/png"}]`
drives the real `agent-node/src/cli.ts` path end to end:

```
SSE task  →  resolveRuntimeAttachments()  →  authenticated Hub download (#222)
          →  processTask → think → processWithClaude(task, from, images, evidence)
          →  prompt = AsyncIterable<SDKUserMessage> with an image block      (#259 Y)
             { type:"image", source:{ type:"base64", media_type, data } }
          →  claude-agent-sdk query({ prompt })  ← asserted to carry the block
```

`query` is stubbed via `bun --preload sdk-stub-preload.ts` (bun `mock.module`)
so no vendor key or native binary is needed. Each turn uses a fresh V3
node identity and must reach `replied` on the Hub. For image tasks the test
compares the node's cached PNG with the upload before checking the captured
prompt. The enabled case also checks the exact base64, decoded bytes, media type
and accompanying text block. Both a text-only task and an image sent to a
profile with `modelImageCapable=false` must produce a string containing the
original task marker and zero image blocks.

## Witnessed-red mutation

Two exact-anchor, byte-changing mutations are exercised:

1. the dispatch drops `images` while preserving the newer task-evidence
   argument. The captured prompt becomes a plain string.
2. the `modelImageCapable` condition is removed. An unverified profile then
   receives an image block and the negative contract turns red.

Each mutation runs against a disposable source copy. The original bytes are
restored and compared after each mutation. A timeout, a missing capture or
a failed download fails the suite.

## Run

Build from the committed checkout and run with only container loopback enabled.

```sh
suite=tests/test673-claude-image-attachment-block
git archive HEAD -- "$suite" tests/lib server agent-node contracts | \
  docker build -f "$suite/Dockerfile" \
    --build-arg SOURCE_COMMIT="$(git rev-parse HEAD)" \
    --build-arg RUNSH_BLOB="$(git rev-parse "HEAD:$suite/run.sh")" -t test673 -
docker run --rm --init --network none --cpus=2 test673
```

Expect `green=3/3`, two distinct `WITNESSED-RED` lines, `mutation_red=2/2` and
`RESULT: PASS` with exit code 0.
