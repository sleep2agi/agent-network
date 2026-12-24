# Offline mock LLM protocol and real PR review demo (#6482, Refs #1532).
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
RUN apt-get update && apt-get install -y --no-install-recommends curl jq \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
COPY contracts /workspace/contracts
COPY server/src/contracts /workspace/server/src/contracts
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN cd agent-network && bun install --frozen-lockfile --ignore-scripts
COPY agent-network ./agent-network
COPY tests/MOCK-LLM-PROTOCOL.md ./tests/MOCK-LLM-PROTOCOL.md
COPY tests/helpers/mock-llm-server.ts ./tests/helpers/mock-llm-server.ts
COPY tests/lib ./tests/lib
COPY tests/test30-mock-llm-smoke ./tests/test30-mock-llm-smoke
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
RUN chmod 0755 tests/test30-mock-llm-smoke/run.sh
ENTRYPOINT ["bash", "/workspace/tests/test30-mock-llm-smoke/run.sh"]
