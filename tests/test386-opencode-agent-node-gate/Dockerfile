FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git jq util-linux \
    && rm -rf /var/lib/apt/lists/*

# Preinstall the real registry payload under a private uid=gid prefix. The
# package probe below runs offline (no Hub, provider or model credentials).
RUN mkdir -p /opt/probe-home/prefix /opt/probe-home/project /opt/probe-home/probe \
  && chown -R 1001:1001 /opt/probe-home
USER 1001:1001
RUN umask 0002 \
  && export HOME=/opt/probe-home \
  && cd "$HOME/prefix" \
  && bun add --exact opencode-ai@1.18.34 \
  && chmod -R g+w "$HOME/prefix" \
  && mkdir -p "$HOME/.config" "$HOME/.local/share" "$HOME/.cache" "$HOME/.local/state"
USER root

WORKDIR /opt/source
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN cd agent-network && npm ci --ignore-scripts --no-audit --no-fund
COPY contracts ./contracts
COPY server/src/contracts ./server/src/contracts
COPY agent-node/package.json ./agent-node/
COPY agent-node/src ./agent-node/src
COPY agent-network ./agent-network
COPY tests/lib ./tests/lib
COPY tests/test386-opencode-agent-node-gate /test
RUN chmod 755 /test/run.sh /test/bin/* /test/fail-bin/* /test/capable-bin/* /test/profile-bin/* \
      /test/project-bin/* \
  && chmod 644 /test/loader-canary.cjs \
  && chmod 644 /test/exact-node/package.json \
  && chmod 755 /test/exact-node/dist/cli.js \
  && chmod 644 /test/project-agent-node/package.json \
  && chmod 755 /test/project-agent-node/dist/cli.js \
  && chmod 644 /test/stale-capable-node/package.json \
  && chmod 755 /test/stale-capable-node/dist/cli.js \
  && mkdir -p /test/opencode-global/node_modules/opencode-ai/bin \
      /test/exact-global/node_modules/@sleep2agi/agent-node/dist \
      /test/stale-global/node_modules/@sleep2agi/agent-node/dist \
      /test/exact-bin /test/opencode-only-bin \
      /test/project-work/node_modules/opencode-ai/bin \
      /test/project-work/node_modules/@sleep2agi/agent-node/dist \
      /test/project-work/local-bin \
  && mv /test/bin/opencode /test/opencode-global/node_modules/opencode-ai/bin/opencode.exe \
  && cp /test/opencode-package.json /test/opencode-global/node_modules/opencode-ai/package.json \
  && cp /test/exact-node/package.json /test/exact-global/node_modules/@sleep2agi/agent-node/package.json \
  && cp /test/exact-node/dist/cli.js /test/exact-global/node_modules/@sleep2agi/agent-node/dist/cli.js \
  && cp /test/stale-capable-node/package.json /test/stale-global/node_modules/@sleep2agi/agent-node/package.json \
  && cp /test/stale-capable-node/dist/cli.js /test/stale-global/node_modules/@sleep2agi/agent-node/dist/cli.js \
  && mv /test/project-bin/opencode /test/project-work/node_modules/opencode-ai/bin/opencode.exe \
  && cp /test/opencode-package.json /test/project-work/node_modules/opencode-ai/package.json \
  && mv /test/project-agent-node/dist/cli.js /test/project-work/node_modules/@sleep2agi/agent-node/dist/cli.js \
  && cp /test/project-agent-node/package.json /test/project-work/node_modules/@sleep2agi/agent-node/package.json \
  && chmod 755 /test/opencode-global/node_modules/opencode-ai/bin/opencode.exe \
      /test/exact-global/node_modules/@sleep2agi/agent-node/dist/cli.js \
      /test/stale-global/node_modules/@sleep2agi/agent-node/dist/cli.js \
      /test/project-work/node_modules/opencode-ai/bin/opencode.exe \
      /test/project-work/node_modules/@sleep2agi/agent-node/dist/cli.js \
  && chmod 644 /test/opencode-global/node_modules/opencode-ai/package.json \
      /test/exact-global/node_modules/@sleep2agi/agent-node/package.json \
      /test/stale-global/node_modules/@sleep2agi/agent-node/package.json \
      /test/project-work/node_modules/opencode-ai/package.json \
      /test/project-work/node_modules/@sleep2agi/agent-node/package.json \
  && ln -s /test/opencode-global/node_modules/opencode-ai/bin/opencode.exe /test/bin/opencode \
  && ln -s /test/opencode-global/node_modules/opencode-ai/bin/opencode.exe /test/opencode-only-bin/opencode \
  && ln -s /test/exact-global/node_modules/@sleep2agi/agent-node/dist/cli.js /test/exact-bin/agent-node \
  && ln -s /test/project-work/node_modules/opencode-ai/bin/opencode.exe /test/project-work/local-bin/opencode \
  && ln -s /test/project-work/node_modules/@sleep2agi/agent-node/dist/cli.js /test/project-work/local-bin/agent-node \
  && ln -s /test/stale-global/node_modules/@sleep2agi/agent-node/dist/cli.js /test/capable-bin/agent-node

# /test (fixtures) and /repo (sources + bundle) are private scratch mounts in CI.
RUN mv /test /opt/fixtures && mkdir -p /repo /test /etc/opencode /run/user/0 /run/user/1001 \
  && chmod 700 /run/user/0 /run/user/1001

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/opt/fixtures/run.sh"]
