// Protocol helpers for Pi Coding Agent (`@mariozechner/pi-coding-agent`, `pi --mode json`).
//
// Verified against `@mariozechner/pi-coding-agent@0.73.1` (`dist/cli/args.js`,
// `dist/modes/print-mode.js`, `docs/json.md`) and `@mariozechner/pi-ai@0.73.1`
// (`dist/types.d.ts`):
// - Strict JSONL framing delimited by LF (`\n`, optional trailing `\r`), never
//   splitting on Unicode line separators U+2028 / U+2029.
// - First JSON line in `--mode json`: `{"type":"session","version":3,"id":"<uuid>",...}`.
// - Event lifecycle: `agent_start` -> `turn_start` -> `message_start` ->
//   `message_update` (`assistantMessageEvent.type === "text_delta" | "thinking_delta" | ...`) ->
//   `message_end` -> `tool_execution_start` / `tool_execution_update` / `tool_execution_end` ->
//   `turn_end` -> `agent_end`.
// - AssistantMessage `usage`: `{ input, output, cacheRead, cacheWrite, totalTokens, cost: { total, ... } }`.

export const VALID_PI_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;

export type PiThinkingLevel = (typeof VALID_PI_THINKING_LEVELS)[number];

export interface BuildPiCliArgsOptions {
  /** Resume an existing Pi session by UUID/prefix or session file path (`--session <id>`). */
  sessionId?: string;
  /** Custom session storage directory (`--session-dir <dir>`). */
  sessionDir?: string;
  /** Disable session persistence (`--no-session`). Ignored when `sessionId` is set. */
  noSession?: boolean;
  /** Explicit LLM provider (`--provider <name>`). */
  provider?: string;
  /** Model ID or pattern (`--model <pattern>`, supports `provider/id[:thinking]`). */
  model?: string;
  /** Explicit thinking level (`--thinking <level>`). */
  thinking?: string;
  /** Text appended to Pi's default system prompt (`--append-system-prompt <text>`). */
  appendSystemPrompt?: string;
  /** Comma-separated built-in tool allowlist (`--tools <list>`). */
  tools?: string[];
  /** Disable all built-in tools (`--no-tools`). */
  noTools?: boolean;
}

/**
 * Build argv for `pi --mode json`.
 *
 * Prompts are written to piped stdin (`readPipedStdin()` in Pi's `main.js`)
 * instead of argv so long prompts, leading `-` / `@` characters, and shell
 * escaping never misparse as flags or `@file` references.
 */
export function buildPiCliArgs(opts: BuildPiCliArgsOptions = {}): string[] {
  const args: string[] = ["--mode", "json"];

  const sessionId = opts.sessionId?.trim();
  const sessionDir = opts.sessionDir?.trim();
  if (sessionDir) {
    args.push("--session-dir", sessionDir);
  }
  if (sessionId) {
    args.push("--session", sessionId);
  } else if (opts.noSession) {
    args.push("--no-session");
  }

  const provider = opts.provider?.trim();
  if (provider) {
    args.push("--provider", provider);
  }

  const model = opts.model?.trim();
  if (model) {
    args.push("--model", model);
  }

  const thinking = opts.thinking?.trim();
  if (thinking && (VALID_PI_THINKING_LEVELS as readonly string[]).includes(thinking)) {
    args.push("--thinking", thinking);
  }

  const appendSystemPrompt = opts.appendSystemPrompt?.trim();
  if (appendSystemPrompt) {
    args.push("--append-system-prompt", appendSystemPrompt);
  }

  if (opts.noTools) {
    args.push("--no-tools");
  } else if (opts.tools && opts.tools.length > 0) {
    const cleaned = opts.tools.map((t) => t.trim()).filter(Boolean);
    if (cleaned.length > 0) {
      args.push("--tools", cleaned.join(","));
    }
  }

  return args;
}

/**
 * Strict LF-only JSONL splitter (matches Pi's `dist/modes/rpc/jsonl.js`).
 * Splits solely on `\n` and strips a single trailing `\r` so Unicode U+2028
 * and U+2029 inside JSON string payloads remain intact.
 */
export class PiJsonlLineSplitter {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines: string[] = [];
    let nl = this.buffer.indexOf("\n");
    while (nl !== -1) {
      let line = this.buffer.slice(0, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      lines.push(line);
      this.buffer = this.buffer.slice(nl + 1);
      nl = this.buffer.indexOf("\n");
    }
    return lines;
  }

  flush(): string[] {
    if (!this.buffer) return [];
    let line = this.buffer;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    this.buffer = "";
    return line ? [line] : [];
  }
}

export interface PiTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number | null;
  turns: number;
  model?: string;
  provider?: string;
}

export interface PiProgressEvent {
  kind:
    | "session"
    | "agent_start"
    | "turn_start"
    | "text_delta"
    | "thinking_delta"
    | "tool_start"
    | "tool_end"
    | "auto_retry"
    | "compaction";
  sessionId?: string;
  delta?: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  detail?: string;
}

export interface PiStreamSummary {
  sessionId?: string;
  replyText: string;
  stopReason: "stop" | "length" | "toolUse" | "error" | "aborted" | "unknown";
  errorMessage?: string;
  model?: string;
  provider?: string;
  usage: PiTokenUsage | null;
  eventsSeen: number;
  nonJsonLines: string[];
}

function finiteNonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function extractAssistantText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as Record<string, unknown>).type === "text") {
      const text = (block as Record<string, unknown>).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("");
}

interface ParsedUsageSample {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number | null;
}

function extractUsageSample(raw: unknown): ParsedUsageSample | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const inputTokens = finiteNonNeg(u.input ?? u.inputTokens ?? u.promptTokens);
  const outputTokens = finiteNonNeg(u.output ?? u.outputTokens ?? u.completionTokens);
  const cacheReadTokens = finiteNonNeg(u.cacheRead ?? u.cacheReadTokens);
  const cacheWriteTokens = finiteNonNeg(u.cacheWrite ?? u.cacheWriteTokens);
  const totalRaw = finiteNonNeg(u.totalTokens);
  const totalTokens = totalRaw > 0 ? totalRaw : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

  let costUsd: number | null = null;
  if (u.cost && typeof u.cost === "object") {
    const totalCost = (u.cost as Record<string, unknown>).total;
    if (typeof totalCost === "number" && Number.isFinite(totalCost) && totalCost >= 0) {
      costUsd = totalCost;
    }
  } else if (typeof u.costUsd === "number" && Number.isFinite(u.costUsd) && u.costUsd >= 0) {
    costUsd = u.costUsd;
  }

  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0 && totalTokens === 0 && costUsd === null) {
    return null;
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, costUsd };
}

/**
 * Stateful accumulator for a single `pi --mode json` execution stream.
 *
 * Handles multi-turn tool loops cleanly:
 * - Tracks streamed `text_delta` per assistant message and replaces with the
 *   authoritative `message_end` text once the assistant message settles.
 * - Accumulates token usage across every assistant turn without double-counting
 *   the same assistant message when re-emitted in `turn_end` or `agent_end`.
 */
export class PiStreamAccumulator {
  private sessionId: string | undefined;
  private currentStreamText = "";
  private lastAssistantText = "";
  private lastStopReason: PiStreamSummary["stopReason"] = "unknown";
  private lastErrorMessage: string | undefined;
  private model: string | undefined;
  private provider: string | undefined;
  private usageInput = 0;
  private usageOutput = 0;
  private usageCacheRead = 0;
  private usageCacheWrite = 0;
  private usageTotal = 0;
  private usageCostUsd: number | null = null;
  private usageTurns = 0;
  private sawMessageEndUsage = false;
  private eventsSeen = 0;
  private nonJsonLines: string[] = [];

  private addUsage(sample: ParsedUsageSample | null): void {
    if (!sample) return;
    this.usageInput += sample.inputTokens;
    this.usageOutput += sample.outputTokens;
    this.usageCacheRead += sample.cacheReadTokens;
    this.usageCacheWrite += sample.cacheWriteTokens;
    this.usageTotal += sample.totalTokens;
    if (sample.costUsd !== null) {
      this.usageCostUsd = (this.usageCostUsd ?? 0) + sample.costUsd;
    }
    this.usageTurns += 1;
  }

  private recordAssistantMeta(message: Record<string, unknown>): void {
    const respModel = typeof message.responseModel === "string" && message.responseModel.trim()
      ? message.responseModel.trim()
      : undefined;
    const rawModel = typeof message.model === "string" && message.model.trim()
      ? message.model.trim()
      : undefined;
    if (respModel || rawModel) this.model = respModel || rawModel;
    if (typeof message.provider === "string" && message.provider.trim()) {
      this.provider = message.provider.trim();
    }
    const sr = message.stopReason;
    if (sr === "stop" || sr === "length" || sr === "toolUse" || sr === "error" || sr === "aborted") {
      this.lastStopReason = sr;
    }
    if (typeof message.errorMessage === "string" && message.errorMessage.trim()) {
      this.lastErrorMessage = message.errorMessage.trim();
    }
  }

  consumeLine(line: string): PiProgressEvent | null {
    const trimmed = line.trim();
    if (!trimmed) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (this.nonJsonLines.length < 50) this.nonJsonLines.push(trimmed);
      return null;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }

    const ev = parsed as Record<string, unknown>;
    const type = typeof ev.type === "string" ? ev.type : "";
    if (!type) return null;

    this.eventsSeen += 1;

    if (typeof ev.model === "string" && ev.model.trim()) this.model = ev.model.trim();
    if (typeof ev.provider === "string" && ev.provider.trim()) this.provider = ev.provider.trim();

    switch (type) {
      case "session": {
        if (typeof ev.id === "string" && ev.id.trim()) {
          this.sessionId = ev.id.trim();
          return { kind: "session", sessionId: this.sessionId };
        }
        return null;
      }

      case "agent_start":
        return { kind: "agent_start" };

      case "turn_start":
        return { kind: "turn_start" };

      case "message_start": {
        const msg = ev.message;
        if (msg && typeof msg === "object" && (msg as Record<string, unknown>).role === "assistant") {
          this.currentStreamText = "";
          this.recordAssistantMeta(msg as Record<string, unknown>);
        }
        return null;
      }

      case "message_update": {
        const msg = ev.message;
        if (msg && typeof msg === "object" && (msg as Record<string, unknown>).role === "assistant") {
          this.recordAssistantMeta(msg as Record<string, unknown>);
        }
        const sub = ev.assistantMessageEvent;
        if (sub && typeof sub === "object") {
          const subObj = sub as Record<string, unknown>;
          const subType = subObj.type;
          if (subType === "text_delta" && typeof subObj.delta === "string" && subObj.delta.length > 0) {
            this.currentStreamText += subObj.delta;
            return { kind: "text_delta", delta: subObj.delta };
          }
          if (subType === "thinking_delta" && typeof subObj.delta === "string" && subObj.delta.length > 0) {
            return { kind: "thinking_delta", delta: subObj.delta };
          }
          if (subType === "error") {
            const errObj = subObj.error as Record<string, unknown> | undefined;
            const errMsg = typeof errObj?.errorMessage === "string"
              ? errObj.errorMessage.trim()
              : typeof subObj.reason === "string"
                ? subObj.reason.trim()
                : undefined;
            if (errMsg) this.lastErrorMessage = errMsg;
            if (subObj.reason === "aborted") this.lastStopReason = "aborted";
            else this.lastStopReason = "error";
          }
        }
        return null;
      }

      case "message_end": {
        const msg = ev.message;
        if (msg && typeof msg === "object") {
          const msgObj = msg as Record<string, unknown>;
          if (msgObj.role === "assistant") {
            this.recordAssistantMeta(msgObj);
            const text = extractAssistantText(msgObj);
            if (text.trim()) {
              this.lastAssistantText = text;
            } else if (this.currentStreamText.trim()) {
              this.lastAssistantText = this.currentStreamText;
            }
            const sample = extractUsageSample(msgObj.usage);
            if (sample) {
              this.sawMessageEndUsage = true;
              this.addUsage(sample);
            }
          }
        }
        return null;
      }

      case "tool_execution_start": {
        const toolName = typeof ev.toolName === "string" ? ev.toolName : "tool";
        const toolCallId = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
        return { kind: "tool_start", toolName, toolCallId };
      }

      case "tool_execution_end": {
        const toolName = typeof ev.toolName === "string" ? ev.toolName : "tool";
        const toolCallId = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
        return { kind: "tool_end", toolName, toolCallId, isError: Boolean(ev.isError) };
      }

      case "turn_end": {
        const msg = ev.message;
        if (msg && typeof msg === "object") {
          const msgObj = msg as Record<string, unknown>;
          if (msgObj.role === "assistant") {
            this.recordAssistantMeta(msgObj);
            const text = extractAssistantText(msgObj);
            if (text.trim()) this.lastAssistantText = text;
            if (!this.sawMessageEndUsage) {
              this.addUsage(extractUsageSample(msgObj.usage));
            }
          }
        }
        return null;
      }

      case "agent_end": {
        const messages = ev.messages;
        if (Array.isArray(messages)) {
          for (const item of messages) {
            if (!item || typeof item !== "object") continue;
            const msgObj = item as Record<string, unknown>;
            if (msgObj.role !== "assistant") continue;
            this.recordAssistantMeta(msgObj);
            const text = extractAssistantText(msgObj);
            if (text.trim()) this.lastAssistantText = text;
            if (!this.sawMessageEndUsage && this.usageTurns === 0) {
              this.addUsage(extractUsageSample(msgObj.usage));
            }
          }
        }
        if (this.usageTurns === 0 && ev.usage) {
          this.addUsage(extractUsageSample(ev.usage));
        }
        return null;
      }

      case "auto_retry_start": {
        const attempt = typeof ev.attempt === "number" ? ev.attempt : 1;
        const maxAttempts = typeof ev.maxAttempts === "number" ? ev.maxAttempts : attempt;
        return { kind: "auto_retry", detail: `retry ${attempt}/${maxAttempts}` };
      }

      case "compaction_start":
        return { kind: "compaction", detail: typeof ev.reason === "string" ? ev.reason : "compacting" };

      default:
        return null;
    }
  }

  finish(): PiStreamSummary {
    const replyText = (this.lastAssistantText || this.currentStreamText).trim();
    const usage: PiTokenUsage | null = this.usageTurns > 0
      ? {
          inputTokens: this.usageInput,
          outputTokens: this.usageOutput,
          cacheReadTokens: this.usageCacheRead,
          cacheWriteTokens: this.usageCacheWrite,
          totalTokens: this.usageTotal,
          costUsd: this.usageCostUsd,
          turns: this.usageTurns,
          ...(this.model ? { model: this.model } : {}),
          ...(this.provider ? { provider: this.provider } : {}),
        }
      : null;

    return {
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      replyText,
      stopReason: this.lastStopReason,
      ...(this.lastErrorMessage ? { errorMessage: this.lastErrorMessage } : {}),
      ...(this.model ? { model: this.model } : {}),
      ...(this.provider ? { provider: this.provider } : {}),
      usage,
      eventsSeen: this.eventsSeen,
      nonJsonLines: [...this.nonJsonLines],
    };
  }
}
