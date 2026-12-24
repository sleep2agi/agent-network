# #6482 (Refs #1532) — Hub Delivery Semantics & Task Reply Ownership Gate Docker e2e.
# Exercises REST/MCP missing & offline alias delivery semantics (404 alias_not_found / 202
# alias_offline queued), send_message missing/offline, send_reply missing/terminal/wrong-owner/
# cross-network rejections, and unauth 401 / cross-tenant 403 guards offline (--network none).
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends bash curl jq \
    && rm -rf /var/lib/apt/lists/*
COPY contracts /app/contracts
# contracts/*.ts re-export ../server/src/contracts/*
COPY server/src/contracts /app/server/src/contracts
COPY server/package.json server/package-lock.json /app/server/
RUN cd /app/server && bun install --frozen-lockfile --ignore-scripts
COPY server/src /app/server/src
COPY tests/lib /app/tests/lib
COPY tests/qa-hub-18-delivery-semantics/run.sh /app/tests/qa-hub-18-delivery-semantics/run.sh
RUN chmod +x /app/tests/qa-hub-18-delivery-semantics/run.sh
ENV COMMHUB_AUTH_TOKEN=test-auth-token
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
CMD ["bash", "/app/tests/qa-hub-18-delivery-semantics/run.sh"]
