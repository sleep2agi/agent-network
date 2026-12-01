// #5910 整链假 SDK：只实现 cli 用到的 query()/accountInfo()，不启动真 Claude CLI。
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeQuery(_args) {
  const gen = (async function* () {
    yield { type: "system", subtype: "init", session_id: "chain-session" };
    // 给「首次 null 心跳」留出时间，再产生额度事件。
    await wait(400);
    yield {
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.6, resetsAt: Math.floor(Date.now() / 1000) + 1800 },
      uuid: "chain-uuid",
      session_id: "chain-session",
    };
    await wait(100);
    yield { type: "result", subtype: "success", result: "chain ok", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.0001, num_turns: 1 };
  })();
  gen.accountInfo = async () =>
    process.env.AQ_CHAIN_ACCOUNT_INFO === "never"
      ? new Promise(() => {}) // 永不返回：验证不阻塞本轮
      : { email: "chain@example.com", organization: "ChainOrg" };
  return gen;
}

module.exports = { query: fakeQuery };
