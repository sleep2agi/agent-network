FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
# VitePress uses Git for lastUpdated. Keep the locked toolchain read-only.
RUN apt-get update && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/site
COPY docs-site/package.json docs-site/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

WORKDIR /workspace
COPY docs-site ./docs-site
COPY tests/lib ./tests/lib
COPY tests/qa-core-docs ./tests/qa-core-docs
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/workspace/tests/qa-core-docs/run.sh"]
