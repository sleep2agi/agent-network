// #6387 (parent #6378, PR3) — Unified channel resolution, startup log formatting,
// and Hub status-report projection for `agent-node`.
// Keeps runtime effective channels, startup logs, and Hub-reported `channels`
// strictly consistent (including `server:*` / `plugin:*` entries such as
// `server:commhub`), while preserving local IM bridge filtering (`telegram`/`feishu`).

export type ChannelResolutionSource = "cli" | "env" | "config" | "none";

export interface ParsedChannelSpec {
  type: string;
  path?: string;
  raw: string;
}

export interface ResolveNodeChannelsInput {
  /** Raw `channels` field from node `config.json`. */
  configChannels?: unknown;
  /** Raw `ANET_CHANNELS` environment variable (comma-separated; empty string clears). */
  envChannels?: string;
  /** Repeatable CLI `--channel <spec>` arguments. */
  cliChannels?: readonly string[];
}

export interface ResolvedNodeChannels {
  /** Where the effective channel list came from (`cli > env > config > none`). */
  source: ChannelResolutionSource;
  /** Full normalized, deduplicated channel list (sent to Hub & reflected in logs). */
  effectiveChannels: string[];
  /** Non-local channel specs (`server:*`, `plugin:*`) managed outside local IM bridges. */
  externalChannels: string[];
  /** Local bridge channel specs (e.g. `telegram`, `feishu`) initialized in-process. */
  bridgeChannelSpecs: string[];
}

export function isExternalChannelSpec(spec: string): boolean {
  return spec.startsWith("server:") || spec.startsWith("plugin:");
}

export function parseChannelSpec(
  spec: string,
  expandHomeFn: (p: string) => string = (p) => p,
): ParsedChannelSpec {
  const trimmed = spec.trim();
  const sep = trimmed.indexOf(":");
  if (sep < 0) {
    if (!trimmed) throw new Error(`invalid channel spec "${spec}" (expected type or type:path)`);
    return { type: trimmed, raw: trimmed };
  }
  if (sep === 0 || sep === trimmed.length - 1) {
    throw new Error(`invalid channel spec "${spec}" (expected type or type:path)`);
  }
  const type = trimmed.slice(0, sep);
  const target = trimmed.slice(sep + 1);
  return {
    type,
    path: isExternalChannelSpec(trimmed) ? target : expandHomeFn(target),
    raw: trimmed,
  };
}

function normalizeSpecList(raw: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Resolve effective node channels with strict precedence:
 *   CLI (`--channel`) > ENV (`ANET_CHANNELS`) > `config.json` (`channels`).
 *
 * Preserves `server:*` and `plugin:*` specs (such as `server:commhub`) in
 * `effectiveChannels` and `externalChannels`, while separating local IM bridge
 * specs (`bridgeChannelSpecs`) so telegram/feishu worker init stays unchanged.
 */
export function resolveNodeChannels(input: ResolveNodeChannelsInput): ResolvedNodeChannels {
  let source: ChannelResolutionSource = "none";
  let effectiveChannels: string[] = [];

  if (input.cliChannels && input.cliChannels.length > 0) {
    source = "cli";
    effectiveChannels = normalizeSpecList(input.cliChannels);
  } else if (input.envChannels !== undefined) {
    source = "env";
    effectiveChannels = normalizeSpecList(input.envChannels.split(","));
  } else if (Array.isArray(input.configChannels)) {
    effectiveChannels = normalizeSpecList(input.configChannels);
    source = effectiveChannels.length > 0 ? "config" : "none";
  }

  const externalChannels = effectiveChannels.filter(isExternalChannelSpec);
  const bridgeChannelSpecs = effectiveChannels.filter((ch) => !isExternalChannelSpec(ch));

  return {
    source,
    effectiveChannels,
    externalChannels,
    bridgeChannelSpecs,
  };
}

/**
 * Format the `  channels: ...` startup log value consistently with the node's
 * effective channels (external `server:*`/`plugin:*` + initialized local bridges).
 */
export function formatChannelsStartupLog(params: {
  externalChannels: readonly string[];
  telegramDirs?: readonly string[];
  feishuDirs?: readonly string[];
}): string {
  const parts: string[] = [
    ...params.externalChannels,
    ...(params.telegramDirs?.length ? [`telegram(${params.telegramDirs.join(",")})`] : []),
    ...(params.feishuDirs?.length ? [`feishu(${params.feishuDirs.join(",")})`] : []),
  ];
  return parts.length > 0 ? parts.join(", ") : "(none)";
}
