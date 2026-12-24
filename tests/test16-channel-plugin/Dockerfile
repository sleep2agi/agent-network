FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
COPY contracts ./contracts
COPY server/package.json server/package-lock.json ./server/
RUN cd server && bun install --frozen-lockfile --ignore-scripts
# The standalone plugin has no checked-in lock. Freeze its manifest in this suite.
COPY channel/package.json tests/test16-channel-plugin/bun.lock ./channel/
RUN cd channel && bun install --frozen-lockfile --ignore-scripts
COPY server ./server
COPY channel ./channel
COPY tests/lib ./tests/lib
COPY tests/test16-channel-plugin ./tests/test16-channel-plugin

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/workspace/tests/test16-channel-plugin/run.sh"]
