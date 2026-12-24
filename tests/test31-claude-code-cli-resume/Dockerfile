FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4

WORKDIR /workspace
COPY agent-network/package.json agent-network/package-lock.json /deps/agent-network/
RUN command -v script && cd /deps/agent-network && bun install --frozen-lockfile --ignore-scripts
COPY contracts ./contracts
COPY server/src/contracts ./server/src/contracts
COPY agent-network ./agent-network
COPY tests/lib ./tests/lib
COPY tests/test31-claude-code-cli-resume ./tests/test31-claude-code-cli-resume

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB

RUN chmod 0755 /workspace/tests/test31-claude-code-cli-resume/run.sh
ENTRYPOINT ["/workspace/tests/test31-claude-code-cli-resume/run.sh"]
