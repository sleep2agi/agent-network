FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
RUN apt-get update && apt-get install -y --no-install-recommends python3 openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
COPY contracts ./contracts
COPY server/package.json server/package-lock.json ./server/
RUN cd server && bun install --frozen-lockfile --ignore-scripts
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN cd agent-network && bun install --frozen-lockfile --ignore-scripts
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
RUN cd agent-node && bun install --frozen-lockfile --ignore-scripts
COPY server ./server
COPY agent-network ./agent-network
COPY agent-node ./agent-node
COPY tests/lib ./tests/lib
COPY tests/test25-agent-telegram ./tests/test25-agent-telegram

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/workspace/tests/test25-agent-telegram/run.sh"]
