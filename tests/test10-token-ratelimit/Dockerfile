# #6482 (Refs #1532) — Token Boundaries + Revocation/Expiry + Auth Rate Limit Docker e2e.
# Exercises dual token boundary (utok_ vs ntok_, #203 token->alias guard, cross-network binding,
# human-only REST guards), immediate token revocation & expiry (HTTP 401), and auth lockout +
# IP rate limits (HTTP 429 login_locked / rate_limited / register 429), running offline (--network none).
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
COPY tests/lib /app/tests/lib
COPY tests/test10-token-ratelimit/run.sh /app/tests/test10-token-ratelimit/run.sh
RUN chmod +x /app/tests/test10-token-ratelimit/run.sh
ENV COMMHUB_AUTH_TOKEN=test-auth-token
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
CMD ["bash", "/app/tests/test10-token-ratelimit/run.sh"]
