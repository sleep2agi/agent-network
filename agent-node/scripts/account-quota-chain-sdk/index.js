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
  gen.accountInfo = async () => {
    if (process.env.AQ_CHAIN_ACCOUNT_INFO === "never") return new Promise(() => {});
    // 模拟真实 SDK：账号信息比第一条额度事件晚到，指纹应在窗口之后才出现。
    await wait(1200);
    return { email: "chain@example.com", organization: "ChainOrg" };
  };
  return gen;
}

module.exports = { query: fakeQuery };
