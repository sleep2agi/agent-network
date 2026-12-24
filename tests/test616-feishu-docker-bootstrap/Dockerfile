FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4

WORKDIR /workspace

COPY contracts ./contracts
COPY server/src/contracts ./server/src/contracts
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN cd agent-network && bun install --frozen-lockfile --ignore-scripts

COPY agent-network ./agent-network
COPY docker/feishu ./docker/feishu
COPY docs-site/docs/guide/feishu.md ./docs-site/docs/guide/feishu.md
COPY docs-site/docs/en/guide/feishu.md ./docs-site/docs/en/guide/feishu.md
COPY tests/lib ./tests/lib
COPY tests/test616-feishu-docker-bootstrap ./tests/test616-feishu-docker-bootstrap

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB

RUN chmod 0755 /workspace/tests/test616-feishu-docker-bootstrap/run.sh
ENTRYPOINT ["/workspace/tests/test616-feishu-docker-bootstrap/run.sh"]
