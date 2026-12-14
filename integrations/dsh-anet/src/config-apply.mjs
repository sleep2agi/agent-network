// Apply an ANet App config update to a DSH session.
// The current Hub classifies unknown runtimes as restart-tier, but a DSH agent
// can switch models durably in-process through AgentModel.select().
export async function applyDshConfigUpdate(ctx, node, update, ensureAgent) {
  const patch = update?.patch ?? {};
  if (typeof patch.model !== "string" || !patch.model.trim()) {
    throw new Error("only model patches are supported by the DSH ANet plugin");
  }
  if (patch.flags && Object.keys(patch.flags).length > 0) {
    throw new Error("flag patches are not supported by the DSH ANet plugin");
  }
  if (patch.channels !== undefined) {
    throw new Error("channel patches are not supported by the DSH ANet plugin");
  }
  const model = patch.model.trim();
  const agent = await ensureAgent(ctx, node);
  const current = agent.model?.current?.() ?? ctx.agentDefaultModel.currentSelection();
  const provider = current?.provider ?? node.provider;
  if (!provider) throw new Error("no provider is available for this DSH session");
  const models = await ctx.llm.listModels(provider);
  if (!models.some((row) => row.id === model)) {
    throw new Error(`model ${model} is not available for provider ${provider}`);
  }
  await ctx.llm.resolveCallConfig({ provider, model });
  agent.model.select({ provider, model });
  await ctx.sessions.flush(agent.session);
  return { provider, model };
}
