ARG SOURCE_COMMIT
FROM node:22-bookworm-slim
# npm audit 端点 2026-09-04 间歇挂起(DEV 实测 4/6 次 20s 超时),npm 自带重试让一个 4s 的 npm link 变 4 分钟;
# 这些镜像里 npm 只负责装依赖,供应链检查另有门(check-supply-chain),关掉 audit/fund 不改变任何判据。
ENV npm_config_audit=false npm_config_fund=false
ARG BUN_VERSION=1.3.14
ARG BUN_LINUX_X64_SHA256=951ee2aee855f08595aeec6225226a298d3fea83a3dcd6465c09cbccdf7e848f

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash build-essential ca-certificates curl git python3 unzip util-linux \
  && rm -rf /var/lib/apt/lists/*

RUN curl --fail --silent --show-error --location \
      --retry 3 --retry-delay 2 --retry-all-errors \
      "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" \
      --output /tmp/bun-linux-x64.zip \
  && echo "${BUN_LINUX_X64_SHA256}  /tmp/bun-linux-x64.zip" | sha256sum --check --strict \
  && unzip -j /tmp/bun-linux-x64.zip 'bun-linux-x64/bun' -d /usr/local/bin \
  && chmod 0755 /usr/local/bin/bun \
  && test "$(bun --version)" = "$BUN_VERSION" \
  && rm -f /tmp/bun-linux-x64.zip

WORKDIR /workspace
COPY contracts /workspace/contracts
# contracts/*.ts re-export ../server/src/contracts/*
COPY server/src/contracts /workspace/server/src/contracts
COPY server/package.json server/package-lock.json ./server/
# 🔴 npm ci 而不是 npm install:ci 严格按 lockfile 装,install 会按 caret 解析
# 「当下最新的兼容版本」。后者意味着同一个 commit 在不同时间构建出不同依赖图 ——
# 上游发一个兼容版本就能让这道门变红或改变被测行为,而仓库一个字节都没动。
RUN cd server && npm ci

COPY server ./server
# #6936 — tunnel-client-http.test.ts runs real end-to-end integration against relay/src/relay-server.ts
COPY relay ./relay
# RFC-026 G9 / RFC-028 P1 的漂移门比对 hub 与 daemon 的同名共享源码,
# 要读同级 agent-node/src/shared。只带这个目录,不带整个包。
# 若干 server 测试跨包 import agent-node 的源码(hub↔daemon 漂移门比对
# shared/*.ts;peer-reply-atomic 用 reply-reliability;dashboard-slash-routing
# 用 inbox-dispatch)。带整个 src,不带它的依赖 —— 这些是纯源码 import。
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
# 2026-11-10 —— 源码 fork 链路测试（session-project-create-http、session-source-evidence）
# 会在测试里 Bun.build 真的 agent-node CLI，并把 agent-node/node_modules 下的
# @anthropic-ai / @openai / node-pty 软链进夹具包；没有依赖时构建报
# 「Could not resolve: "zod"」，链路以 unknown_rotation_required 收场。按 lockfile 装。
RUN cd agent-node && npm ci --ignore-scripts
COPY agent-node/src ./agent-node/src
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
COPY agent-network/src ./agent-network/src
COPY agent-network/bin ./agent-network/bin
# daemon-provider-snapshots.test.ts execs the pinned anet binary. run.sh starts
# each file with a scrubbed env, so the production trust root has to name a
# real package bin or those three CLI tests fail with anet_bin_unsafe_path.
RUN cd agent-network && bun install --ignore-scripts \
  && bun build bin/cli.ts --outdir dist/bin --target node \
    --external @inquirer/prompts \
    --external @sleep2agi/commhub-server \
    --external bun:sqlite --external node-pty \
    --external '../../server/*' \
  && cp bin/anet.cjs dist/bin/anet.cjs \
  && chmod 755 dist/bin/anet.cjs \
  && install -d -m 0755 /etc/anet-daemon \
  && printf 'ANET_BIN_ABS=%s\n' "$(realpath -e "$PWD/dist/bin/anet.cjs")" > /etc/anet-daemon/path.conf \
  && chmod 644 /etc/anet-daemon/path.conf
# scheduled-tasks-http.test.ts 起两个真 Hub 进程抢同一个 occurrence,
# worker 脚本在 tests/test601-hub-scheduled-tasks 下,按仓根相对路径 import。
COPY tests/test601-hub-scheduled-tasks ./tests/test601-hub-scheduled-tasks
# Repo files that server tests read outside server/ (2026-11-10: both were ENOENT in this image):
#   health-redaction #473 inventory -> docs/rest-route-table.json
#   hub-catalog-read-http provider selection states -> prototype client api.ts
COPY docs/rest-route-table.json ./docs/rest-route-table.json
COPY prototype/anet-client-app/src/api.ts ./prototype/anet-client-app/src/api.ts
# 2026-10-31 —— 失败分档（scripts/report-server-test-triage.py）在容器里跑，
# 所以脚本本身必须进镜像。原来镜像里没有任何 scripts/ ⇒ 分档会「跳过」。
COPY scripts/report-server-test-triage.py ./scripts/report-server-test-triage.py
# #4801 (#4063-A2) — isolation-fixture-local-hub-http.test.ts executes scripts/isolation-fixture/run-e2e.sh
COPY scripts/isolation-fixture ./scripts/isolation-fixture
COPY tests/test798-server-unit-ci/run.sh ./tests/test798-server-unit-ci/run.sh

ARG SOURCE_COMMIT
ARG RUNSH_BLOB
ENV TEST798_SOURCE_COMMIT=$SOURCE_COMMIT
# run.sh 在 SOURCE_COMMIT 下的 git blob 哈希 —— 让容器内能验证「报告里的 SHA
# 确实对应镜像里被测的字节」,而不是只验 SHA 的格式。
ENV TEST798_RUNSH_BLOB=$RUNSH_BLOB

RUN chmod 0755 ./tests/test798-server-unit-ci/run.sh \
  && install -d -o node -g node -m 0700 "/run/user/$(id -u node)" \
  && chown -R node:node /workspace

ENTRYPOINT ["bash", "tests/test798-server-unit-ci/run.sh"]
