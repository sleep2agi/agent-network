// The 2.0.22 standalone CLI bundles the native Responses adapter. The
// compatible subpath is accepted in files from older ANet nodes, but the
// binary tries to load it from an external package at first inference.
export const OPENCODE_RESPONSES = "@opencode/ai/providers/openai/responses";
export const LEGACY_COMPAT_RESPONSES = "@opencode/ai/providers/openai-compatible/responses";

/** Supported config spellings, including existing on-disk profiles. */
export const OPENCODE_V2_NATIVE_PACKAGES = Object.freeze([
  "@opencode/ai/providers/openai-compatible",
  LEGACY_COMPAT_RESPONSES,
  "@opencode/ai/providers/openai",
  "@opencode/ai/providers/openai/chat",
  OPENCODE_RESPONSES,
  "@opencode/ai/providers/anthropic",
]);
