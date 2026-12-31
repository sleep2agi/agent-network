// The CommHub node loop, independent of DSH: heartbeat, SSE doorbell with
// reconnect/backoff, inbox drain, exactly-once reply per task id.
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as backoffDelay } from "node:timers/promises";

export const REPLY_MAX_CHARS = 10_000; // hub send_reply text limit

export function truncateReply(text) {
  const s = String(text ?? "");
  if (s.length <= REPLY_MAX_CHARS) return s;
  const note = "\n\n[dsh-commhub: reply truncated to the hub's 10000-character limit]";
  return s.slice(0, s.length - note.length) + note;
}

const isTerminalAlready = (err) => /reply_task_terminal|already terminal/i.test(String(err?.message ?? err));
const isReplyTargetGone = (err) => /reply_target_unresolved|task[ _]not[ _]found|message[ _]not[ _]found/i.test(String(err?.message ?? err));

// Only report transport codes to the settings UI, never raw errors, URLs
// or response bodies. A retryable error on one link does not clear the other.
function channelError(channel, error) {
  const code = error?.cause?.code ?? error?.code;
  const detail = error?.name === "TimeoutError" ? "timeout"
    : Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? `HTTP ${error.status}`
    : typeof code === "string" && /^(?:E[A-Z]+|UND_ERR_[A-Z_]+|CERT_[A-Z_]+|ERR_TLS_[A-Z_]+)$/.test(code) && code.length <= 64 ? code : "";
  return detail ? `${channel} failed (${detail})` : `${channel} failed`;
}

/**
 * @param {{client: ReturnType<import('./hub-client.mjs').createHubClient>, alias: string,
 *   nodeId?: string, projectDir?: string, sessionId?: string, configPath?: string,
 *   model?: string, provider?: string,
 *   runTurn: (prompt: string, task: object) => Promise<string>, ledger: ReturnType<import('./ledger.mjs').createLedger>,
 *   onConfigUpdate?: (update: object) => Promise<{model?: string, provider?: string} | void>,
 *   onRulesFileRequest?: (request: {request_id: string, op: string, content?: string}) => Promise<object>,
 *   log?: (m: string) => void, heartbeatMs?: number, pollMs?: number, turnTimeoutMs?: number,
 *   backoff?: {initialMs: number, maxMs: number}, version?: string}} opts
 */
export function createCommhubNode(opts) {
  const { client, alias, runTurn, ledger } = opts;
  const log = opts.log ?? (() => {});
  const resumeId = `dsh-${randomUUID()}`;
  const heartbeatMs = opts.heartbeatMs ?? 30_000;
  const pollMs = opts.pollMs ?? 60_000;
  const turnTimeoutMs = opts.turnTimeoutMs ?? 30 * 60_000;
  const backoff = opts.backoff ?? { initialMs: 1_000, maxMs: 30_000 };
  let stopped = true;
  let lifecycle = null;
  // As in #4078, undefined is pending, null is healthy, a string is a failure.
  let heartbeatError, streamError;
  let heartbeatIssued = 0, heartbeatApplied = 0;
  /** @type {Readonly<{status: "stopped" | "starting" | "running" | "degraded" | "error", lastError: string | null}>} */
  let health = Object.freeze({ status: "stopped", lastError: null });

  function updateHealth() {
    const links = [heartbeatError, streamError];
    const lastError = stopped ? null : links.filter(Boolean).join("; ") || null;
    const status = stopped ? "stopped"
      : lastError ? (links.includes(null) ? "degraded" : "error")
      : links.every(link => link === null) ? "running" : "starting";
    if (status === health.status && lastError === health.lastError) return;
    health = Object.freeze({ status, lastError });
    log(`Hub ${alias}: ${status}${lastError ? " — " + lastError : ""}`);
  }

  let timers = [];
  let draining = null;
  let drainAgain = false;
  let status = "idle";
  let currentTask;
  let currentModel = opts.model;
  let currentProvider = opts.provider;
  let configQueue = Promise.resolve();
  let rulesQueue = Promise.resolve();
  const stats = { connects: 0, drains: 0, replies: 0, failures: 0, configUpdates: 0, fileRequests: 0 };

  const heartbeat = async (next, task) => {
    const run = lifecycle;
    const attempt = ++heartbeatIssued;
    if (next) status = next;
    currentTask = task;
    let failure = null;
    try {
      await client.call("report_status", {
        resume_id: resumeId,
        alias,
        status,
        ...(task ? { task: task.slice(0, 200) } : {}),
        agent: "dsh",
        hostname: hostname(),
        project_dir: opts.projectDir ?? process.cwd(),
        version: opts.version ?? "dsh-commhub",
        ...(opts.nodeId ? { node_id: opts.nodeId } : {}),
        ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
        ...(opts.configPath ? { config_path: opts.configPath } : {}),
        ...(currentModel ? { model: currentModel } : {}),
        config_snapshot: {
          runtime: "dsh",
          provider: currentProvider ?? null,
          model: currentModel ?? null,
          project_dir: opts.projectDir ?? process.cwd(),
          config_update_capable: typeof opts.onConfigUpdate === "function",
          restart_supervised: typeof opts.onConfigUpdate === "function",
          systemd_supervision: "unknown",
          dsh_hot_model_capable: typeof opts.onConfigUpdate === "function",
          peer_reply_inbox_capable: true,
        },
        ...(typeof opts.onRulesFileRequest === "function" ? { files_capable: true } : {}),
      });
    } catch (error) {
      failure = channelError("report_status", error);
    }
    if (run?.signal.aborted || next === "offline" || attempt <= heartbeatApplied) return;
    heartbeatApplied = attempt;
    heartbeatError = failure;
    updateHealth();
  };

  async function sendReply(id, text, replyStatus) {
    try {
      await client.call("send_reply", { in_reply_to: id, text: truncateReply(text), status: replyStatus, from_session: alias });
    } catch (e) {
      if (isTerminalAlready(e)) {
        log(`task ${id.slice(0, 8)} already terminal on the hub; not replying again`);
      } else if (isReplyTargetGone(e)) {
        log(`task ${id.slice(0, 8)} no longer exists on the hub; dropping the stale inbox row`);
      } else {
        throw e;
      }
    }
    ledger.set(id, { state: "done", status: replyStatus });
    replyStatus === "replied" ? stats.replies++ : stats.failures++;
  }

  async function withTimeout(promise, ms) {
    let t;
    try {
      return await Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`turn exceeded ${Math.round(ms / 1000)}s`)), ms); })]);
    } finally { clearTimeout(t); }
  }

  async function handleTask(msg) {
    const id = String(msg.task_id || msg.id);
    const seen = ledger.get(id);
    if (seen?.state === "done") { log(`task ${id.slice(0, 8)} already replied, ack only`); return; }
    if (seen?.state === "answered") {
      log(`task ${id.slice(0, 8)} answered earlier but reply not delivered; resending`);
      await sendReply(id, seen.text, seen.status);
      return;
    }
    if (seen?.state === "started") {
      await sendReply(id, "dsh-commhub: the node restarted before this task finished; nothing was returned. Please resend the task.", "failed");
      return;
    }
    ledger.set(id, { state: "started" });
    const content = String(msg.content ?? "");
    log(`task ${id.slice(0, 8)} from ${msg.from_session ?? "?"}: ${content.slice(0, 60)}`);
    await heartbeat("working", content);
    let text;
    let replyStatus = "replied";
    try {
      text = await withTimeout(runTurn(`[来自 ${msg.from_session ?? "unknown"}] ${content}`, msg), turnTimeoutMs);
      if (!String(text ?? "").trim()) { text = "dsh-commhub: the agent finished without any text answer."; replyStatus = "failed"; }
    } catch (e) {
      text = `dsh-commhub: the agent turn failed: ${e?.message ?? e}`;
      replyStatus = "failed";
    }
    ledger.set(id, { state: "answered", text: String(text), status: replyStatus });
    await sendReply(id, String(text), replyStatus);
    log(`task ${id.slice(0, 8)} → ${replyStatus} (${String(text).length} chars)`);
  }

  async function handleReply(msg) {
    const rowId = String(msg.id);
    const from = String(msg.from_session ?? "unknown");
    if (from === alias) {
      log(`reply ${rowId.slice(0, 8)} from self (${alias}); ack only`);
      return;
    }
    const ledgerKey = `reply:${rowId}`;
    const seen = ledger.get(ledgerKey);
    if (seen?.state === "done") {
      log(`reply ${rowId.slice(0, 8)} already processed; ack only`);
      return;
    }
    const content = String(msg.content ?? "");
    const inReplyTo = msg.in_reply_to ? String(msg.in_reply_to) : (msg.task_id ? String(msg.task_id) : "");
    const tag = inReplyTo ? ` (in_reply_to=${inReplyTo})` : "";
    log(`reply ${rowId.slice(0, 8)} from ${from}${tag}: ${content.slice(0, 60)}`);
    await heartbeat("working", content);
    let replyOutcome = "replied";
    try {
      await withTimeout(
        runTurn(`[来自 ${from} 的任务回执${tag}，仅供继续处理，无需自动回复] ${content}`, msg),
        turnTimeoutMs,
      );
    } catch (e) {
      replyOutcome = "failed";
      log(`reply ${rowId.slice(0, 8)} turn failed: ${e?.message ?? e}`);
    }
    ledger.set(ledgerKey, { state: "done", status: replyOutcome });
    log(`reply ${rowId.slice(0, 8)} → consumed (${replyOutcome}, no auto-reply)`);
  }

  async function drainOnce() {
    stats.drains++;
    const { messages = [] } = await client.call("get_inbox", { alias, limit: 10 });
    for (const msg of messages) {
      if (stopped) return;
      try {
        if (msg.type === "task" || msg.type === "broadcast") await handleTask(msg);
        else if (msg.type === "reply") await handleReply(msg);
        else log(`skip ${msg.type ?? "message"} ${String(msg.id).slice(0, 8)} from ${msg.from_session ?? "?"}`);
        await client.call("ack_inbox", { alias, message_id: msg.id });
      } catch (e) {
        log(`inbox row ${String(msg.id).slice(0, 8)} not finished: ${e.message}`);
      }
    }
    if (messages.length > 0) await heartbeat("idle");
  }

  function drain() {
    if (stopped) return Promise.resolve();
    if (draining) { drainAgain = true; return draining; }
    draining = (async () => {
      do {
        drainAgain = false;
        try { await drainOnce(); } catch (e) { log(`drain failed: ${e.message}`); }
      } while (drainAgain && !stopped);
    })().finally(() => { draining = null; });
    return draining;
  }

  async function handleConfigUpdate() {
    const out = await client.call("get_config_update", {});
    const update = out?.update;
    if (!update) return;
    if (typeof opts.onConfigUpdate !== "function") {
      await client.call("ack_config_update", { update_id: update.update_id, status: "rejected", error: "config updates are not supported by this node" });
      return;
    }
    try {
      const result = await opts.onConfigUpdate(update);
      if (result?.model) currentModel = result.model;
      if (result?.provider) currentProvider = result.provider;
      stats.configUpdates++;
      await client.call("ack_config_update", { update_id: update.update_id, status: "applied" });
      await heartbeat("idle");
      log(`config update ${update.update_id} applied${currentModel ? ` model=${currentModel}` : ""}`);
    } catch (e) {
      const error = String(e?.message ?? e).slice(0, 2000);
      await client.call("ack_config_update", { update_id: update.update_id, status: "rejected", error });
      log(`config update ${update.update_id} rejected: ${error}`);
    }
  }

  function queueConfigUpdate() {
    if (stopped) return;
    configQueue = configQueue.then(handleConfigUpdate).catch((e) => log(`config update failed: ${e.message}`));
  }

  async function handleRulesFileRequest() {
    const out = await client.call("get_rules_file_request", {});
    const request = out?.request;
    if (!request) return;
    if (typeof opts.onRulesFileRequest !== "function") {
      await client.call("ack_rules_file_request", { request_id: request.request_id, status: "failed", error: "rules/file requests are not supported by this node" });
      return;
    }
    try {
      const result = await opts.onRulesFileRequest(request);
      stats.fileRequests++;
      await client.call("ack_rules_file_request", {
        request_id: request.request_id,
        status: "done",
        content: JSON.stringify(result),
      });
      log(`rules/file request ${request.request_id} (${request.op}) done`);
    } catch (e) {
      const error = String(e?.message ?? e).slice(0, 2000);
      await client.call("ack_rules_file_request", { request_id: request.request_id, status: "failed", error });
      log(`rules/file request ${request.request_id} (${request.op}) failed: ${error}`);
    }
  }

  function queueRulesFileRequest() {
    if (stopped) return;
    rulesQueue = rulesQueue.then(handleRulesFileRequest).catch((e) => log(`rules/file request failed: ${e.message}`));
  }

  async function sseLoop(signal) {
    let delay = backoff.initialMs;
    while (!signal.aborted) {
      let failure = "SSE stream ended";
      try {
        for await (const ev of client.events(alias, signal)) {
          if (signal.aborted) return;
          if (ev.type === "connected") {
            streamError = null;
            updateHealth();
            stats.connects++;
            delay = backoff.initialMs;
            log(stats.connects === 1 ? "SSE connected" : "SSE reconnected; re-registering and draining");
            if (stats.connects > 1 || heartbeatError) void heartbeat(undefined, currentTask);
            void drain();
            void queueConfigUpdate();
            void queueRulesFileRequest();
          } else if (ev.type === "new_task" || ev.type === "new_message" || ev.type === "new_reply" || ev.type === "broadcast") {
            void drain();
          } else if (ev.type === "config_update") {
            void queueConfigUpdate();
          } else if (ev.type === "rules_file") {
            void queueRulesFileRequest();
          }
        }
      } catch (error) {
        failure = channelError("SSE", error);
      }
      if (signal.aborted) return;
      streamError = failure;
      updateHealth();
      try {
        await backoffDelay(delay, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      delay = Math.min(delay * 2, backoff.maxMs);
    }
  }

  return {
    resumeId,
    stats,
    get health() { return health; },
    drain,
    queueConfigUpdate,
    queueRulesFileRequest,
    async start() {
      if (!stopped) return;
      stopped = false;
      const run = new AbortController();
      lifecycle = run;
      streamError = heartbeatError = undefined;
      updateHealth();
      await heartbeat("idle");
      if (run.signal.aborted) return;
      timers.push(setInterval(() => void heartbeat(undefined, currentTask), heartbeatMs));
      timers.push(setInterval(() => void drain(), pollMs));
      void sseLoop(run.signal);
      void queueConfigUpdate();
      void queueRulesFileRequest();
      log(`node started alias=${alias}${opts.nodeId ? ` node_id=${opts.nodeId}` : ""}`);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      lifecycle?.abort();
      updateHealth();
      for (const t of timers) clearInterval(t);
      timers = [];
      if (draining) await draining.catch(() => {});
      await configQueue.catch(() => {});
      await rulesQueue.catch(() => {});
      await heartbeat("offline");
    },
  };
}
