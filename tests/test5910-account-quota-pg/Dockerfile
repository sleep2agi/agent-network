FROM oven/bun:1.3.14

# #5910 PR1 —— 账号额度这一列在**真 PostgreSQL** 上的启动 / 迁移 / 写入 / 并发语义。
# Postgres 跑在同一个容器里（与 test2123 同一套做法），只监听 127.0.0.1。
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /work/server
COPY contracts /work/contracts
COPY server/src/contracts /work/server/src/contracts
COPY server/package.json server/package-lock.json ./
RUN bun install --frozen-lockfile
COPY server/src ./src
COPY server/bin ./bin

# 老代码（PR 之前）用来证明「老库加列可启动」和「已加列的库能回滚到老代码」。
# 仓库公开，按 main 的固定 SHA 取一份；**构建时断言 HEAD 就是那个 SHA**，防止取错树。
ARG OLD_COMMIT=d8b1050d36453311e4687bcf6701ab139df29734
RUN git clone --quiet --filter=blob:none https://github.com/sleep2agi/agent-network.git /work-old \
 && cd /work-old \
 && git fetch --quiet --depth 1 origin "$OLD_COMMIT" \
 && git checkout --quiet FETCH_HEAD \
 && test "$(git rev-parse HEAD)" = "$OLD_COMMIT" \
 && ln -s /work/server/node_modules /work-old/server/node_modules

COPY tests/test5910-account-quota-pg /work/tests/test5910-account-quota-pg
RUN chmod +x /work/tests/test5910-account-quota-pg/run.sh

ARG SOURCE_COMMIT=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT
CMD ["bash", "/work/tests/test5910-account-quota-pg/run.sh"]
