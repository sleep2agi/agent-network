# #6482 (Refs #1532) — Network Scope Isolation + Viewer Escalation Guard Docker e2e.
# Exercises unauthenticated 401 boundaries, cross-network REST/MCP isolation (status, inbox,
# broadcast, completions, messages), #203 token->alias guard, viewer privilege escalation & write
# blocks (403), and agent-network CLI bundle check, running offline (--network none).
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends bash curl python3 \
    && rm -rf /var/lib/apt/lists/*
COPY contracts /app/contracts
# contracts/*.ts re-export ../server/src/contracts/*
COPY server/src/contracts /app/server/src/contracts
COPY server/package.json server/package-lock.json /app/server/
RUN cd /app/server && bun install --frozen-lockfile --ignore-scripts
COPY server/src /app/server/src
COPY agent-network/package.json /app/agent-network/package.json
COPY agent-network/bin /app/agent-network/bin
COPY agent-network/src /app/agent-network/src
COPY tests/lib /app/tests/lib
COPY tests/test26-network-scope/run.sh /app/tests/test26-network-scope/run.sh
RUN chmod +x /app/tests/test26-network-scope/run.sh
ENV COMMHUB_AUTH_TOKEN=test-auth-token
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
CMD ["bash", "/app/tests/test26-network-scope/run.sh"]
