// Mount the default DSH agent preset (e.g. `standard` under `dsh --profile web`)
// when `agentPresets` is available on the Cordis context.
//
// In `@deepseek-ai/dsh-web-app`, root-level tools (`tool-web`, `tool-bash`,
// `tool-fs`, `tool-fs-search`, `tool-skill`, `tool-todo`, etc.) are disabled at
// the root and provided by presets mounted in the agent's `setup` callback.
// Profiles without `agentPresets` (such as minimal/headless) fall through cleanly.

/**
 * Resolve optional default preset and wrap the agent `setup` hook.
 * @param {object} ctx Cordis context
 * @param {(agentCtx: object) => void | Promise<void>} installSelection
 * @param {string | undefined} [presetId]
 */
export async function composeAgentSetup(ctx, installSelection, presetId) {
  const presets = typeof ctx?.get === "function" ? ctx.get("agentPresets") : undefined;
  const resolvedPreset = presets ? (await presets.resolve(presetId))?.id : undefined;
  return {
    agentPreset: resolvedPreset,
    setup: async (agentCtx) => {
      await installSelection(agentCtx);
      if (presets && resolvedPreset) {
        await presets.mount(agentCtx, resolvedPreset);
      }
    },
  };
}
