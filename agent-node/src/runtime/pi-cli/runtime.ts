// Pi Coding Agent (`@mariozechner/pi-coding-agent` / `pi --mode json`) runtime adapter.
//
// Runs a single CommHub turn via `pi --mode json`, feeding the prompt on piped stdin,
// streaming JSONL progress/text/tool/usage events, tracking the Pi session ID for
// multi-turn resume (`--session <id>`), and enforcing AbortSignal + idle-timeout cleanup.
import { spawn, type ChildProcess } from "node:child_process";
import { redactCredentialText } from "../../credential-redaction.js";
import { withWindowsChildPath } from "../../shared/windows-child-env.js";
import {
  buildPiCliArgs,
  PiJsonlLineSplitter,
  PiStreamAccumulator,
  type PiProgressEvent,
  type PiTokenUsage,
} from "./protocol.js";
import { piBinary } from "./readiness.js";

export const DEFAULT_PI_IDLE_TIMEOUT_MS = 600_000;
export const DEFAULT_PI_KILL_GRACE_MS = 3_000;

export class PiTurnCancelledError extends Error {
  readonly code = "PI_TURN_CANCELLED";
  readonly partialText: string;

  constructor(partialText = "", message = "Pi turn cancelled") {
    super(message);
    this.name = "PiTurnCancelledError";
    this.partialText = partialText;
  }
}

export class PiTurnTimeoutError extends Error {
  readonly code = "PI_TURN_TIMEOUT";
  readonly timeoutMs: number;
  readonly partialText: string;

  constructor(timeoutMs: number, partialText = "") {
    super(`Pi CLI idle timeout after ${timeoutMs}ms`);
    this.name = "PiTurnTimeoutError";
    this.timeoutMs = timeoutMs;
    this.partialText = partialText;
  }
}

export class PiExecutionError extends Error {
  readonly code: string;
  readonly exitCode: number | null;
  readonly stderrText: string;
  readonly userReplyText?: string;

  constructor(
    message: string,
    opts: { code?: string; exitCode?: number | null; stderrText?: string; userReplyText?: string } = {},
  ) {
    super(message);
    this.name = "PiExecutionError";
    this.code = opts.code ?? "PI_EXECUTION_FAILED";
    this.exitCode = opts.exitCode ?? null;
    this.stderrText = opts.stderrText ?? "";
    if (opts.userReplyText) this.userReplyText = opts.userReplyText;
  }
}

export interface RunPiCliTurnOptions {
  prompt: string;
  cwd: string;
  /** Override path to `pi` binary (defaults to `PI_BIN` or `"pi"`). */
  binary?: string;
  /** Resume an existing Pi session (`--session <id>`). */
  sessionId?: string;
  /** Custom session storage directory (`--session-dir <dir>`). */
  sessionDir?: string;
  /** Ephemeral mode without saving a session (`--no-session`). */
  noSession?: boolean;
  /** Explicit LLM provider (`--provider <name>`). */
  provider?: string;
  /** Model ID / pattern (`--model <pattern>`). */
  model?: string;
  /** Thinking level (`--thinking <level>`). */
  thinking?: string;
  /** Appended system prompt (`--append-system-prompt <text>`). */
  appendSystemPrompt?: string;
  /** Built-in tools allowlist (`--tools <list>`). */
  tools?: string[];
  /** Disable all built-in tools (`--no-tools`). */
  noTools?: boolean;
  /** Extra env vars merged onto `process.env` (or sole env when `isolatedEnv: true`). */
  env?: Record<string, string | undefined>;
  /** When true, only pass `env` instead of inheriting `process.env`. */
  isolatedEnv?: boolean;
  /** AbortSignal for user Stop / Interrupt cancellation. */
  signal?: AbortSignal;
  /** Idle timeout in ms (reset on every stdout/stderr event). Default 10 minutes. */
  timeoutMs?: number;
  /** Grace period between SIGTERM and SIGKILL on abort/timeout. Default 3s. */
  killGraceMs?: number;
  /** Called once Pi emits its session header (`{"type":"session","id":...}`). */
  onSession?: (sessionId: string) => void;
  /** Called on streamed progress events (text deltas, thinking, tools, retries). */
  onProgress?: (event: PiProgressEvent) => void;
  /** Called for each stderr line. */
  onStderr?: (line: string) => void;
  /** Called when prompt has been submitted to the child process. */
  onSubmitted?: () => void;
  /** Called once the first meaningful response event arrives from Pi. */
  onConsumed?: () => void;
  /** Called when token usage is available at turn completion. */
  onUsage?: (usage: PiTokenUsage) => void;
}

export interface PiTurnResult {
  replyText: string;
  sessionId?: string;
  stopReason: "stop" | "length" | "toolUse" | "cancelled";
  model?: string;
  provider?: string;
  usage: PiTokenUsage | null;
}

function terminateChild(child: ChildProcess, graceMs: number): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
    }
  }, Math.max(50, graceMs));
  forceTimer.unref?.();
}

export async function runPiCliTurn(opts: RunPiCliTurnOptions): Promise<PiTurnResult> {
  if (opts.signal?.aborted) {
    throw new PiTurnCancelledError("");
  }

  const bin = opts.binary?.trim() || piBinary(opts.env ?? process.env);
  const args = buildPiCliArgs({
    sessionId: opts.sessionId,
    sessionDir: opts.sessionDir,
    noSession: opts.noSession,
    provider: opts.provider,
    model: opts.model,
    thinking: opts.thinking,
    appendSystemPrompt: opts.appendSystemPrompt,
    tools: opts.tools,
    noTools: opts.noTools,
  });

  const mergedEnv: Record<string, string | undefined> = opts.isolatedEnv
    ? { ...(opts.env ?? {}) }
    : { ...process.env, ...(opts.env ?? {}) };
  const childEnv = withWindowsChildPath(mergedEnv);

  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_PI_IDLE_TIMEOUT_MS;
  const killGraceMs = opts.killGraceMs && opts.killGraceMs > 0 ? opts.killGraceMs : DEFAULT_PI_KILL_GRACE_MS;

  return new Promise<PiTurnResult>((resolve, reject) => {
    let settled = false;
    let cancelled = false;
    let timedOut = false;
    let consumedEmitted = false;
    let reportedSessionId: string | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const stderrLines: string[] = [];

    const stdoutSplitter = new PiJsonlLineSplitter();
    const stderrSplitter = new PiJsonlLineSplitter();
    const acc = new PiStreamAccumulator();

    const finishOnce = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (opts.signal && onAbort) {
        opts.signal.removeEventListener("abort", onAbort);
      }
      fn();
    };

    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        terminateChild(child, killGraceMs);
      }, timeoutMs);
      idleTimer.unref?.();
    };

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      terminateChild(child, killGraceMs);
    };

    if (opts.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    resetIdleTimer();

    const handleStdoutLine = (line: string) => {
      const progress = acc.consumeLine(line);
      if (!progress) return;
      if (progress.kind === "session" && progress.sessionId && progress.sessionId !== reportedSessionId) {
        reportedSessionId = progress.sessionId;
        opts.onSession?.(progress.sessionId);
      }
      if (!consumedEmitted && (progress.kind === "agent_start" || progress.kind === "turn_start" || progress.kind === "text_delta" || progress.kind === "tool_start")) {
        consumedEmitted = true;
        opts.onConsumed?.();
      }
      opts.onProgress?.(progress);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      resetIdleTimer();
      for (const line of stdoutSplitter.push(chunk)) {
        handleStdoutLine(line);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      resetIdleTimer();
      for (const line of stderrSplitter.push(chunk)) {
        const clean = line.trim();
        if (!clean) continue;
        if (stderrLines.length < 100) stderrLines.push(clean);
        opts.onStderr?.(clean);
      }
    });

    child.stdin.on("error", () => {
      // Child may exit early (e.g. ENOENT / invalid flag); handled by error/close.
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      finishOnce(() => {
        if (err.code === "ENOENT") {
          reject(
            new PiExecutionError(`找不到 Pi CLI（${bin}，ENOENT）`, {
              code: "ENOENT",
              userReplyText: "这台机器上找不到 Pi CLI（pi）。请先安装 @mariozechner/pi-coding-agent 并确认 pi 在 PATH 中，再重试。",
            }),
          );
          return;
        }
        reject(new PiExecutionError(`Pi CLI spawn failed: ${redactCredentialText(err.message).text}`, { code: err.code || "SPAWN_ERROR" }));
      });
    });

    child.on("close", (code, signal) => {
      for (const line of stdoutSplitter.flush()) {
        handleStdoutLine(line);
      }
      for (const line of stderrSplitter.flush()) {
        const clean = line.trim();
        if (clean) {
          if (stderrLines.length < 100) stderrLines.push(clean);
          opts.onStderr?.(clean);
        }
      }

      const summary = acc.finish();
      const stderrText = redactCredentialText(stderrLines.join("\n")).text;

      finishOnce(() => {
        if (summary.usage) {
          opts.onUsage?.(summary.usage);
        }

        if (cancelled) {
          reject(new PiTurnCancelledError(summary.replyText));
          return;
        }

        if (timedOut) {
          reject(new PiTurnTimeoutError(timeoutMs, summary.replyText));
          return;
        }

        if (summary.stopReason === "aborted") {
          reject(new PiTurnCancelledError(summary.replyText, summary.errorMessage || "Pi turn aborted"));
          return;
        }

        if (summary.stopReason === "error") {
          const reason = redactCredentialText(summary.errorMessage || stderrText || "Pi model request failed").text;
          reject(
            new PiExecutionError(`Pi turn error: ${reason}`, {
              code: "PI_MODEL_ERROR",
              exitCode: code,
              stderrText,
              userReplyText: `Pi 执行失败：${reason}`,
            }),
          );
          return;
        }

        if (code !== 0) {
          const detail = redactCredentialText(
            summary.errorMessage
              || stderrText
              || summary.nonJsonLines.slice(-3).join(" | ")
              || (signal ? `killed by ${signal}` : `exit code ${String(code)}`),
          ).text;
          reject(
            new PiExecutionError(`Pi CLI exited with ${code ?? signal ?? "error"}: ${detail}`, {
              code: "PI_NONZERO_EXIT",
              exitCode: code,
              stderrText,
              userReplyText: `Pi 执行异常退出（code=${String(code ?? signal)}）：${detail.slice(0, 300)}`,
            }),
          );
          return;
        }

        const replyText = summary.replyText || summary.nonJsonLines.join("\n").trim();
        const finalStop: PiTurnResult["stopReason"] =
          summary.stopReason === "length" || summary.stopReason === "toolUse"
            ? summary.stopReason
            : "stop";

        resolve({
          replyText,
          ...(summary.sessionId ? { sessionId: summary.sessionId } : {}),
          stopReason: finalStop,
          ...(summary.model ? { model: summary.model } : {}),
          ...(summary.provider ? { provider: summary.provider } : {}),
          usage: summary.usage,
        });
      });
    });

    // Submit prompt via piped stdin (avoids E2BIG and leading `-`/`@` flag misparsing in Pi args.js).
    const payload = opts.prompt.endsWith("\n") ? opts.prompt : `${opts.prompt}\n`;
    child.stdin.end(payload, "utf8");
    opts.onSubmitted?.();
  });
}
