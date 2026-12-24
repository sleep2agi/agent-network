# RFC-029 PR3. The pin tests also check the runtime's source for version parity.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
WORKDIR /workspace
COPY contracts ./contracts
COPY server/src/contracts ./server/src/contracts
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN cd agent-network && bun install --frozen-lockfile --ignore-scripts

# Never install a package at test time. Record argv and fail even on a vetted pin.
RUN mkdir -p /opt/mock-bin && cat > /opt/mock-bin/npm <<'SH'
#!/bin/sh
printf '%s\n' "$@" >> "$HOME/npm-called"
exit 91
SH
RUN chmod 0755 /opt/mock-bin/npm

COPY agent-network ./agent-network
COPY agent-node/src ./agent-node/src
COPY tests/lib ./tests/lib
COPY tests/test-rfc029-pr3-preset ./tests/test-rfc029-pr3-preset
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/workspace/tests/test-rfc029-pr3-preset/run.sh"]
