# #6482 (Refs #1532) — New User Onboarding, First-Network Permission Isolation & Password Rotation Gate.
# Exercises fresh Hub bootstrap registration (first-user admin vs second-user member + weak password guard),
# auto-created owner network, strict utok_ login & /api/auth/me profile, pure-OSS /api/license 404,
# node-token creation & human-only endpoint 403 boundaries, MCP report_status/send_task/get_inbox,
# REST APIs, cross-user first-network isolation, password change + immediate old-token revocation,
# and 2 live mutation kill-proofs against server/src/auth.ts and server/src/server.ts offline (--network none).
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
COPY tests/test1-newuser/run.sh /app/tests/test1-newuser/run.sh
RUN chmod +x /app/tests/test1-newuser/run.sh
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/app/tests/test1-newuser/run.sh"]
