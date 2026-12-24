FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
RUN apt-get update && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
COPY contracts ./contracts
COPY server/src/contracts ./server/src/contracts
COPY agent-node/src ./agent-node/src
COPY tests/lib ./tests/lib
COPY tests/test-rfc029-pr2-acp-shim ./tests/test-rfc029-pr2-acp-shim

# The production resolver validates package ownership, entrypoint and version
# before spawning the ACP child. Keep the fixture outside the mutable project.
WORKDIR /opt/mock-global/node_modules/opencode-ai
RUN mkdir -p bin && cat > bin/opencode.exe <<'SH'
#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.18.34"
  exit 0
fi
[ "$1" = acp ] || exit 2
exec node /workspace/tests/test-rfc029-pr2-acp-shim/mock-opencode.mjs
SH
RUN chmod 0755 bin/opencode.exe && \
    echo '{"name":"opencode-ai","version":"1.18.34","bin":{"opencode":"bin/opencode.exe"}}' > package.json
WORKDIR /workspace
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/workspace/tests/test-rfc029-pr2-acp-shim/run.sh"]
