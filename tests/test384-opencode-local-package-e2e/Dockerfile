# Offline & live release gate for locally packed @sleep2agi/agent-network + @sleep2agi/agent-node tarballs
# and exact-pinned opencode-ai@1.18.34 isolation.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

ENV npm_config_audit=false npm_config_fund=false
# Pin opencode-ai via ENV (never ARG) so generic qa.yml build args cannot overwrite it.
ENV OPENCODE_VERSION=1.18.34
ENV OPENCODE_VERSION_UNDER_TEST=1.18.34

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates curl jq procps python3 python3-pexpect ripgrep unzip \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s /usr/local/bin/bun /usr/local/bin/bunx \
    && install -d -m 0755 /run/user \
    && install -d -m 0700 -o 1001 -g 1001 /run/user/1001

# Build both release tarballs from checked-out source using locked dependency installs.
WORKDIR /repo/agent-network
COPY agent-network/package.json agent-network/package-lock.json ./
RUN npm ci --ignore-scripts
COPY agent-network/ ./
RUN npm run build \
    && mkdir -p /artifacts \
    && npm pack --ignore-scripts --pack-destination /artifacts

WORKDIR /repo/agent-node
COPY contracts /repo/contracts
# contracts/*.ts re-export ../server/src/contracts/*
COPY server/src/contracts /repo/server/src/contracts
COPY agent-node/package.json agent-node/package-lock.json ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY agent-node/ ./
RUN npm run build \
    && npm pack --ignore-scripts --pack-destination /artifacts

# Install only the locally packed release candidates globally (root-owned, go-w).
RUN npm install -g --omit=optional \
      /artifacts/sleep2agi-agent-node-*.tgz \
      /artifacts/sleep2agi-agent-network-*.tgz

# Isolated loopback CommHub Server from this checkout (frozen lockfile, offline at runtime).
WORKDIR /repo/server
COPY server/package.json server/package-lock.json ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY server/ ./

# Exact upstream opencode-ai pin under verification (never @latest).
RUN npm install -g --omit=optional "opencode-ai@${OPENCODE_VERSION}" --silent \
    && test "$(opencode --version | tr -d '\r\n')" = "${OPENCODE_VERSION}" \
    && timeout 20 opencode acp --help >/dev/null

WORKDIR /test384
COPY tests/lib/safe-rm.sh /lib/safe-rm.sh
COPY tests/lib/verify-l1-source.sh /lib/verify-l1-source.sh
COPY tests/test384-opencode-local-package-e2e/run.sh /test384/run.sh
COPY tests/test384-opencode-local-package-e2e/mutations.sh /test384/mutations.sh
COPY tests/test384-opencode-local-package-e2e/local_model.ts /test384/local_model.ts
COPY tests/test384-opencode-local-package-e2e/wizard_probe.py /test384/wizard_probe.py
COPY tests/test384-opencode-local-package-e2e/auth_login_probe.py /test384/auth_login_probe.py
COPY tests/test384-opencode-local-package-e2e/fake_opencode.py /test384/fake-global/node_modules/opencode-ai/bin/opencode.exe
COPY tests/test384-opencode-local-package-e2e/fake_opencode_package.json /test384/fake-global/node_modules/opencode-ai/package.json
COPY tests/test384-opencode-local-package-e2e/project_local_opencode.sh /test384/project-local-opencode
COPY tests/test384-opencode-local-package-e2e/profile_stale_opencode.py /test384/profile-stale-bin/opencode
COPY tests/test384-opencode-local-package-e2e/assert_security_dump.py /test384/assert_security_dump.py
COPY tests/test384-opencode-local-package-e2e/ancestor_plugin.mjs /test384/ancestor_plugin.mjs
RUN mkdir -p /test384/fake-bin \
    && ln -s /test384/fake-global/node_modules/opencode-ai/bin/opencode.exe \
      /test384/fake-bin/opencode \
    && chmod 0755 /test384/run.sh /test384/mutations.sh \
      /test384/wizard_probe.py /test384/auth_login_probe.py \
      /test384/fake-global/node_modules/opencode-ai/bin/opencode.exe \
      /test384/project-local-opencode /test384/profile-stale-bin/opencode \
      /test384/assert_security_dump.py \
    && chmod 0644 /test384/fake-global/node_modules/opencode-ai/package.json /test384/local_model.ts \
    && chmod -R go-w /usr/local/lib/node_modules /test384

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB

ENTRYPOINT ["bash", "/test384/run.sh"]
