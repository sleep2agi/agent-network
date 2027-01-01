// #6922 (parent #6148 PR 3) — ANet Token Plan 3-protocol inference gateway (`/api/plan/v1/*`).
// Supports OpenAI Chat/Responses + Anthropic Messages, virtual token auth (`anet_plan_`),
// IP-pinned HTTPS upstream proxy (zero real key exposure), SSE usage metering, RPM/concurrency
// limiting, atomic hold/settle, and HTTP 402 hard cutoff on insufficient balance.

import { isModelAllowedByTier, reserveEmployee, verifyEmployeeLease } from "./plan-employee.js";
import { vaultGet } from "./vault.js";
import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { db } from "./db.js";
import { createPinnedProbeLookup, type ProbeResolvedAddress } from "./hub-provider-config.js";
import { assertSecureTlsEnv, isForbiddenIp, isLoopbackHost } from "./probe-validate.js";
import { computeUsageCostMicroUsd, holdCredits, settleHold } from "./plan-ledger.js";
import { readBoundedJsonBody } from "./plan-rest.js";
import { isEnterpriseModelEnabled, isPlanEnabled } from "./plan-schema.js";
import { verifyPlanToken } from "./plan-tokens.js";
import { redactTokens } from "./redact-tokens.js";

export type PlanGatewayProtocol = "openai-chat-completions" | "openai-responses" | "anthropic-messages";

export interface PlanUpstreamConfig {
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
}

export interface PlanGatewayUpstreamRequest {
  url: URL;
  headers: Record<string, string>;
  body: string;
  pinnedAddress: ProbeResolvedAddress;
  signal?: AbortSignal;
}

export interface PlanGatewayUpstreamResponse {
  status: number;
  headers: Record<string, string>;
  bodyStream: ReadableStream<Uint8Array>;
}

export interface PlanGatewayTransport {
  send?: (req: PlanGatewayUpstreamRequest) => Promise<PlanGatewayUpstreamResponse>;
  lookup?: (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
}

export interface ParsedTokenUsage {
  uncachedInput: number;
  cachedInput: number;
  output: number;
  seen: boolean;
}

const MAX_GATEWAY_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_OUT_ESTIMATE = 4096;
const UPSTREAM_TIMEOUT_MS = 120_000;
const FORWARD_HEADERS = new Set(["content-type", "x-request-id", "openai-version", "anthropic-version", "retry-after"]);
const NO_STORE = { "Cache-Control": "private, no-store" } as const;

let testTransportOverride: PlanGatewayTransport | null = null;
const rpmWindows = new Map<string, number[]>();
const inFlightCounts = new Map<string, number>();

export function setPlanGatewayTransportForTest(transport: PlanGatewayTransport | null): void {
  testTransportOverride = transport;
}

export function resetPlanGatewayRateLimitsForTest(): void {
  rpmWindows.clear();
  inFlightCounts.clear();
}

export function scrubPlanSecrets(text: string, secrets: ReadonlyArray<string>): string {
  let out = redactTokens(text);
  for (const s of secrets) {
    if (!s || s.length < 6) continue;
    out = out.split(s).join("[REDACTED]");
    try {
      const enc = encodeURIComponent(s);
      if (enc !== s) out = out.split(enc).join("[REDACTED]");
    } catch {}
  }
  return out;
}

function gatewayError(protocol: PlanGatewayProtocol | "generic", status: number, code: string, message: string, extra: Record<string, unknown> = {}, extraHeaders: Record<string, string> = {}): Response {
  const errObj = { type: "anet_plan_error", code, message, ...extra };
  const payload = protocol === "anthropic-messages" ? { type: "error", error: errObj } : { error: errObj };
  return Response.json(payload, { status, headers: { ...NO_STORE, ...extraHeaders } });
}

function extractVirtualToken(req: Request): string {
  const auth = req.headers.get("authorization") ?? "";
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  const xKey = req.headers.get("x-api-key") ?? "";
  return xKey.trim();
}

export async function validateGatewayUpstreamUrl(
  rawUrl: string,
  lookupFn: (hostname: string) => Promise<Array<{ address: string; family?: number }>> = (host) => dnsLookup(host, { all: true, verbatim: true }),
): Promise<{ ok: true; url: URL; pinnedAddress: ProbeResolvedAddress } | { ok: false; error: string }> {
  try { assertSecureTlsEnv(); } catch { return { ok: false, error: "tls_policy_failed" }; }
  let u: URL;
  try { u = new URL(rawUrl); } catch { return { ok: false, error: "invalid_upstream_url" }; }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || (u.port && u.port !== "443")) {
    return { ok: false, error: "upstream_ssrf_blocked" };
  }
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || isLoopbackHost(host) || host === "metadata.google.internal" || host === "metadata" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || (isIP(host) !== 0 && isForbiddenIp(host))) {
    return { ok: false, error: "upstream_ssrf_blocked" };
  }
  let addrs: Array<{ address: string; family?: number }>;
  try { addrs = await lookupFn(host); } catch { return { ok: false, error: "upstream_dns_failed" }; }
  if (!Array.isArray(addrs) || addrs.length === 0) return { ok: false, error: "upstream_dns_failed" };
  const valid: ProbeResolvedAddress[] = [];
  for (const a of addrs) {
    const ip = String(a?.address ?? "").trim();
    const fam = isIP(ip);
    if ((fam !== 4 && fam !== 6) || isForbiddenIp(ip)) return { ok: false, error: "upstream_ssrf_blocked" };
    valid.push({ address: ip, family: fam });
  }
  return { ok: true, url: u, pinnedAddress: valid[0]! };
}

function sendPinnedStreamingHttps(args: PlanGatewayUpstreamRequest): Promise<PlanGatewayUpstreamResponse> {
  return new Promise((resolve, reject) => {
    const hostHeader = args.url.port ? `${args.url.hostname}:${args.url.port}` : args.url.hostname;
    const req = httpsRequest(
      {
        protocol: "https:", hostname: args.url.hostname, port: args.url.port ? Number(args.url.port) : 443,
        path: `${args.url.pathname}${args.url.search}`, method: "POST",
        headers: { ...args.headers, Host: hostHeader, "Content-Length": String(Buffer.byteLength(args.body, "utf8")) },
        lookup: createPinnedProbeLookup(args.url.hostname, args.pinnedAddress),
        family: args.pinnedAddress.family, servername: args.url.hostname,
        rejectUnauthorized: true, minVersion: "TLSv1.2", agent: false,
      },
      (res) => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") headers[k.toLowerCase()] = v;
          else if (Array.isArray(v) && v.length) headers[k.toLowerCase()] = v.join(", ");
        }
        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            res.on("data", (chunk: Buffer | string) => {
              const u8 = Buffer.isBuffer(chunk) ? new Uint8Array(chunk) : new TextEncoder().encode(chunk);
              try { controller.enqueue(u8); } catch {}
            });
            res.once("end", () => { try { controller.close(); } catch {} });
            res.once("error", (err) => { try { controller.error(err); } catch {} });
          },
          cancel() { res.destroy(); req.destroy(); },
        });
        resolve({ status: res.statusCode ?? 502, headers, bodyStream });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error("upstream_timeout")), UPSTREAM_TIMEOUT_MS);
    timer.unref?.();
    req.once("close", () => clearTimeout(timer));
    req.once("error", reject);
    args.signal?.addEventListener("abort", () => req.destroy(new Error("client_aborted")), { once: true });
    req.write(args.body);
    req.end();
  });
}

const posInt = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

export function extractPlanUsage(protocol: PlanGatewayProtocol, payload: any): ParsedTokenUsage {
  const u = payload?.usage ?? payload?.response?.usage;
  if (!u || typeof u !== "object") return { uncachedInput: 0, cachedInput: 0, output: 0, seen: false };
  if (protocol === "openai-chat-completions") {
    const prompt = posInt(u.prompt_tokens);
    const cached = Math.min(prompt, posInt(u.prompt_tokens_details?.cached_tokens));
    const output = posInt(u.completion_tokens);
    return { uncachedInput: Math.max(0, prompt - cached), cachedInput: cached, output, seen: prompt > 0 || output > 0 };
  }
  if (protocol === "openai-responses") {
    const inp = posInt(u.input_tokens);
    const cached = Math.min(inp, posInt(u.input_tokens_details?.cached_tokens));
    const output = posInt(u.output_tokens);
    return { uncachedInput: Math.max(0, inp - cached), cachedInput: cached, output, seen: inp > 0 || output > 0 };
  }
  const baseIn = posInt(u.input_tokens);
  const cacheCreate = posInt(u.cache_creation_input_tokens);
  const cacheRead = posInt(u.cache_read_input_tokens);
  const output = posInt(u.output_tokens);
  return { uncachedInput: baseIn + cacheCreate, cachedInput: cacheRead, output, seen: baseIn > 0 || cacheCreate > 0 || cacheRead > 0 || output > 0 };
}

export function accumulateSseUsage(protocol: PlanGatewayProtocol, dataLine: string, acc: ParsedTokenUsage): void {
  const trimmed = dataLine.trim();
  if (!trimmed || trimmed === "[DONE]") return;
  let parsed: any;
  try { parsed = JSON.parse(trimmed); } catch { return; }
  if (protocol === "anthropic-messages") {
    if (parsed.type === "message_start" && parsed.message?.usage) {
      const u = parsed.message.usage;
      acc.uncachedInput = posInt(u.input_tokens) + posInt(u.cache_creation_input_tokens);
      acc.cachedInput = posInt(u.cache_read_input_tokens);
      if (posInt(u.output_tokens) > acc.output) acc.output = posInt(u.output_tokens);
      acc.seen = true;
    } else if (parsed.type === "message_delta" && parsed.usage) {
      const out = posInt(parsed.usage.output_tokens);
      if (out > acc.output) acc.output = out;
      acc.seen = true;
    }
    return;
  }
  const u = extractPlanUsage(protocol, parsed);
  if (u.seen) {
    acc.uncachedInput = u.uncachedInput;
    acc.cachedInput = u.cachedInput;
    acc.output = u.output;
    acc.seen = true;
  }
}

type Upstreams = Record<string, Partial<PlanUpstreamConfig> & {vaultKey?:string;networkId?:string}>;
function upstreams(env: NodeJS.ProcessEnv): Upstreams {
  try { return JSON.parse(env.ANET_PLAN_UPSTREAMS_JSON || "{}") ?? {}; }
  catch { return {}; }
}

function loadUpstreamConfig(upstreamId: string, env: NodeJS.ProcessEnv, networkId: string, employee: boolean): PlanUpstreamConfig | null {
  try {
    const cfg = upstreams(env)[upstreamId];
    // Only the operator can pin the credential source and HTTPS destination.
    if (cfg?.vaultKey !== undefined) {
      if (!employee || cfg.networkId !== networkId || typeof cfg.vaultKey !== "string" || !cfg.vaultKey || cfg.apiKey !== undefined) return null;
      cfg.apiKey = vaultGet(networkId,cfg.vaultKey) ?? "";
    }
    if (!cfg || typeof cfg.baseUrl !== "string" || !cfg.baseUrl.trim() || typeof cfg.apiKey !== "string" || !cfg.apiKey.trim()) return null;
    return { baseUrl: cfg.baseUrl.trim().replace(/\/+$/, ""), apiKey: cfg.apiKey.trim(), headers: cfg.headers };
  } catch {
    return null;
  }
}

function acquireRateSlot(accountId: string, rpmLimit: number, nowMs: number): { ok: true; release: () => void } | { ok: false; retryAfterSec: number } {
  const maxRpm = Math.max(1, rpmLimit);
  const maxConcurrent = Math.max(4, Math.ceil(maxRpm / 4));
  const active = inFlightCounts.get(accountId) ?? 0;
  if (active >= maxConcurrent) return { ok: false, retryAfterSec: 2 };
  const cutoff = nowMs - 60_000;
  const recent = (rpmWindows.get(accountId) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= maxRpm) {
    rpmWindows.set(accountId, recent);
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((recent[0]! + 60_000 - nowMs) / 1000)) };
  }
  recent.push(nowMs);
  rpmWindows.set(accountId, recent);
  inFlightCounts.set(accountId, active + 1);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      const cur = inFlightCounts.get(accountId) ?? 0;
      if (cur <= 1) inFlightCounts.delete(accountId);
      else inFlightCounts.set(accountId, cur - 1);
    },
  };
}

const ROUTE_PROTOCOL: Record<string, PlanGatewayProtocol> = {
  "/api/plan/v1/chat/completions": "openai-chat-completions",
  "/api/plan/v1/responses": "openai-responses",
  "/api/plan/v1/messages": "anthropic-messages",
};

export async function handlePlanGatewayRequest(args: {
  req: Request; url: URL; env?: NodeJS.ProcessEnv; nowMs?: number;
}): Promise<Response> {
  const { req, url, env = process.env } = args;
  const nowMs = args.nowMs ?? Date.now();
  if (!isPlanEnabled(env)) return Response.json({ ok: false, error: "plan_disabled" }, { status: 404, headers: NO_STORE });

  const protocol: PlanGatewayProtocol | "generic" = ROUTE_PROTOCOL[url.pathname] ?? "generic";
  const rawToken = extractVirtualToken(req);
  const standard = rawToken ? verifyPlanToken(rawToken, nowMs) : null;
  const employee = !standard && rawToken && isEnterpriseModelEnabled(env) ? verifyEmployeeLease(rawToken, nowMs) : null;
  const verified = standard ?? employee;
  if (!verified) return gatewayError(protocol, 401, "invalid_api_key", "Invalid, expired, or revoked ANet Plan token");

  const acc = db.get<{ tier_id: string; status: string }>("SELECT tier_id, status FROM plan_accounts WHERE account_id = ?1", verified.account_id);
  if (!acc || acc.status !== "active") return gatewayError(protocol, 403, "account_inactive", "ANet Plan account is inactive");
  const tier = db.get<{ rpm_limit: number | string; allowed_models_json: string }>("SELECT rpm_limit, allowed_models_json FROM plan_tiers WHERE tier_id = ?1", acc.tier_id);
  if (!tier) return gatewayError(protocol, 403, "tier_not_found", "ANet Plan tier configuration is missing");

  if (url.pathname === "/api/plan/v1/models" && req.method === "GET") {
    // General Plan credentials cannot discover or use employee-only Vault routes.
    const providers = upstreams(env);
    const rows = db.all<{ model_id: string; upstream_id: string; protocol: string; max_output_tokens: number | string }>(
      "SELECT model_id, upstream_id, protocol, max_output_tokens FROM plan_pricing WHERE enabled = 1 ORDER BY model_id",
    ).filter((r) => {
      const cfg = providers[r.upstream_id];
      if (cfg?.vaultKey !== undefined && (!employee || cfg.networkId !== verified.network_id)) return false;
      return isModelAllowedByTier(tier.allowed_models_json, r.model_id) && (!employee || employee.models.includes(r.model_id));
    });
    return Response.json(
      { object: "list", data: rows.map((r) => ({ id: r.model_id, object: "model", owned_by: "anet-plan", protocol: r.protocol, max_output_tokens: Number(r.max_output_tokens) })) },
      { status: 200, headers: NO_STORE },
    );
  }

  const routeProtocol = ROUTE_PROTOCOL[url.pathname];
  if (!routeProtocol) return gatewayError("generic", 404, "not_found", "Unknown ANet Plan gateway endpoint");
  if (req.method !== "POST") return gatewayError(routeProtocol, 405, "method_not_allowed", "POST required");

  const parsed = await readBoundedJsonBody(req, MAX_GATEWAY_BODY_BYTES);
  if (!parsed.ok) return gatewayError(routeProtocol, parsed.status, parsed.error, parsed.error);
  const body = parsed.data;
  const modelId = typeof body.model === "string" ? body.model.trim() : "";
  if (!modelId) return gatewayError(routeProtocol, 400, "invalid_model", "Field 'model' is required");

  if (employee && !employee.models.includes(modelId)) return gatewayError(routeProtocol,403,"model_not_allowed","Model not granted");
  if (employee && ((body.n !== undefined && body.n !== 1) || (body.max_completion_tokens !== undefined &&
      (body.max_tokens !== undefined || routeProtocol !== "openai-chat-completions"))))
    return gatewayError(routeProtocol,400,"invalid_request","Use one completion and one output limit");

  const pricing = db.get<{
    model_id: string; upstream_id: string; upstream_model: string; protocol: string;
    input_per_1m_micro_usd: number | string; cached_input_per_1m_micro_usd: number | string;
    output_per_1m_micro_usd: number | string; upstream_in_per_1m_micro_usd: number | string;
    upstream_out_per_1m_micro_usd: number | string; max_output_tokens: number | string;
  }>("SELECT * FROM plan_pricing WHERE model_id = ?1 AND enabled = 1", modelId);
  if (!pricing) return gatewayError(routeProtocol, 404, "model_not_found", `Model '${modelId}' is not available`);
  if (pricing.protocol !== routeProtocol) return gatewayError(routeProtocol, 400, "protocol_mismatch", `Model '${modelId}' requires protocol '${pricing.protocol}'`);
  if (!isModelAllowedByTier(tier?.allowed_models_json, modelId)) return gatewayError(routeProtocol, 403, "model_not_allowed", `Model '${modelId}' is not enabled on your current plan tier`);

  const upstream = loadUpstreamConfig(pricing.upstream_id, env, verified.network_id, !!employee);
  if (!upstream) return gatewayError(routeProtocol, 503, "upstream_not_configured", "Upstream provider is not configured");
  const upstreamPath = routeProtocol === "openai-chat-completions" ? "/chat/completions"
    : routeProtocol === "openai-responses" ? "/responses"
      : (/\/v1$/i.test(upstream.baseUrl) ? "/messages" : "/v1/messages");
  const checked = await validateGatewayUpstreamUrl(`${upstream.baseUrl}${upstreamPath}`, testTransportOverride?.lookup);
  if (!checked.ok) return gatewayError(routeProtocol, 502, checked.error, "Upstream endpoint rejected by security policy");

  const rate = acquireRateSlot(verified.account_id, Number(tier?.rpm_limit ?? 20), nowMs);
  if (!rate.ok) return gatewayError(routeProtocol, 429, "rate_limit_exceeded", "Too many requests; retry later", {}, { "Retry-After": String(rate.retryAfterSec) });

  const maxAllowedOut = Math.max(1, Number(pricing.max_output_tokens));
  const rawMaxOut = routeProtocol === "openai-responses" ? body.max_output_tokens : (body.max_completion_tokens ?? body.max_tokens);
  const reqMaxOut = typeof rawMaxOut === "number" && Number.isFinite(rawMaxOut) && rawMaxOut > 0 ? Math.min(Math.floor(rawMaxOut), maxAllowedOut) : Math.min(DEFAULT_MAX_OUT_ESTIMATE, maxAllowedOut);
  // Employee admission uses UTF-8 bytes as a conservative text estimate.
  const estInputTokens = employee ? parsed.bytes : Math.max(1, Math.ceil(parsed.bytes / 3.5));
  const inRate = Number(pricing.input_per_1m_micro_usd), cacheRate = Number(pricing.cached_input_per_1m_micro_usd), outRate = Number(pricing.output_per_1m_micro_usd);
  const upInRate = Number(pricing.upstream_in_per_1m_micro_usd), upOutRate = Number(pricing.upstream_out_per_1m_micro_usd);
  const holdMicroUsd = Math.max(1, computeUsageCostMicroUsd({ uncachedInputTokens: estInputTokens, cachedInputTokens: 0, outputTokens: reqMaxOut, inputPer1MMicroUsd: employee ? Math.max(inRate,cacheRate) : inRate, cachedInputPer1MMicroUsd: 0, outputPer1MMicroUsd: outRate }));

  const requestId = `pgw_${randomUUID()}`;
  const reservation = {requestId,accountId:verified.account_id,tokenId:verified.token_id,modelId,holdMicroUsd,nowMs};
  const hold = employee ? reserveEmployee(rawToken,reservation) : holdCredits(reservation);
  if (!hold.ok) {
    rate.release();
    if (hold.error === "employee_limit") return gatewayError(routeProtocol,402,hold.error,"Monthly employee allowance insufficient");
    if (hold.error === "insufficient_balance" || hold.error === "daily_cap_exceeded") {
      return gatewayError(routeProtocol, 402, "payment_required", `ANet Token Plan ${hold.error}: please top up or upgrade your plan`, {
        anet_code: "anet_plan_insufficient_balance", reason: hold.error,
        balance_micro_usd: hold.balanceMicroUsd ?? 0, required_micro_usd: hold.requiredMicroUsd ?? holdMicroUsd,
      });
    }
    return gatewayError(routeProtocol, 403, hold.error, "Unable to reserve credits");
  }

  const forwardPayload: Record<string, unknown> = { ...body, model: pricing.upstream_model };
  if (employee) {
    const field = routeProtocol === "openai-responses" ? "max_output_tokens"
      : body.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
    forwardPayload[field] = Math.max(1,reqMaxOut);
  } else if (typeof rawMaxOut === "number" && rawMaxOut > maxAllowedOut) {
    if (routeProtocol === "openai-responses") forwardPayload.max_output_tokens = maxAllowedOut;
    else if (body.max_completion_tokens !== undefined) forwardPayload.max_completion_tokens = maxAllowedOut;
    else forwardPayload.max_tokens = maxAllowedOut;
  }
  const isStream = forwardPayload.stream === true;
  if (isStream && routeProtocol === "openai-chat-completions") {
    const prevOpts = forwardPayload.stream_options && typeof forwardPayload.stream_options === "object" && !Array.isArray(forwardPayload.stream_options)
      ? (forwardPayload.stream_options as Record<string, unknown>) : {};
    forwardPayload.stream_options = { ...prevOpts, include_usage: true };
  }

  const upstreamHeaders: Record<string, string> = {
    ...(upstream.headers ?? {}), "Content-Type": "application/json", Accept: isStream ? "text/event-stream" : "application/json",
    ...(routeProtocol === "anthropic-messages"
      ? { "x-api-key": upstream.apiKey, "anthropic-version": req.headers.get("anthropic-version") || "2023-06-01" }
      : { Authorization: `Bearer ${upstream.apiKey}` }),
  };
  const secretsToScrub = [upstream.apiKey, rawToken];
  let finalized = false;
  const finalize = (opts: { usage?: ParsedTokenUsage; outputBytes?: number; refundReason?: string }): number => {
    if (finalized) return 0;
    finalized = true;
    rate.release();
    if (opts.refundReason) {
      settleHold({ requestId, actualCostMicroUsd: 0, upstreamCostMicroUsd: 0, metaJson: JSON.stringify({ refunded: true, reason: opts.refundReason }) });
      return 0;
    }
    const u = opts.usage?.seen ? opts.usage : { uncachedInput: estInputTokens, cachedInput: 0, output: Math.max(1, Math.ceil((opts.outputBytes ?? 0) / 3.5)), seen: false };
    const actual = computeUsageCostMicroUsd({ uncachedInputTokens: u.uncachedInput, cachedInputTokens: u.cachedInput, outputTokens: u.output, inputPer1MMicroUsd: inRate, cachedInputPer1MMicroUsd: cacheRate, outputPer1MMicroUsd: outRate });
    const upCost = computeUsageCostMicroUsd({ uncachedInputTokens: u.uncachedInput, cachedInputTokens: u.cachedInput, outputTokens: u.output, inputPer1MMicroUsd: upInRate, cachedInputPer1MMicroUsd: upInRate, outputPer1MMicroUsd: upOutRate });
    settleHold({
      requestId, actualCostMicroUsd: actual, upstreamCostMicroUsd: upCost,
      inputTokens: u.uncachedInput, cachedInputTokens: u.cachedInput, outputTokens: u.output,
      metaJson: JSON.stringify({ stream: isStream, ...(u.seen ? {} : { estimated: true, output_bytes: opts.outputBytes ?? 0 }) }),
    });
    return actual;
  };

  let upResp: PlanGatewayUpstreamResponse;
  try {
    const sendFn = testTransportOverride?.send ?? sendPinnedStreamingHttps;
    upResp = await sendFn({ url: checked.url, headers: upstreamHeaders, body: JSON.stringify(forwardPayload), pinnedAddress: checked.pinnedAddress, signal: req.signal });
  } catch {
    finalize({ refundReason: "upstream_network_error" });
    return gatewayError(routeProtocol, 502, "upstream_unavailable", "Upstream provider request failed");
  }

  const safeHeaders: Record<string, string> = { ...NO_STORE };
  for (const [k, v] of Object.entries(upResp.headers)) {
    if (FORWARD_HEADERS.has(k.toLowerCase())) safeHeaders[k.toLowerCase()] = scrubPlanSecrets(v, secretsToScrub);
  }

  if (upResp.status < 200 || upResp.status >= 300) {
    const errText = await new Response(upResp.bodyStream).text().catch(() => "");
    finalize({ refundReason: `upstream_http_${upResp.status}` });
    return new Response(scrubPlanSecrets(errText, secretsToScrub), { status: upResp.status, headers: safeHeaders });
  }

  if (!isStream) {
    let rawText = "";
    try {
      rawText = await new Response(upResp.bodyStream).text();
    } catch {
      finalize({ refundReason: "upstream_body_read_error" });
      return gatewayError(routeProtocol, 502, "upstream_read_failed", "Failed to read upstream response body");
    }
    let parsedResp: unknown = null;
    try { parsedResp = JSON.parse(rawText); } catch {}
    const usage = extractPlanUsage(routeProtocol, parsedResp);
    const billed = finalize({ usage, outputBytes: Buffer.byteLength(rawText, "utf8") });
    safeHeaders["x-anet-plan-cost-micro-usd"] = String(billed);
    return new Response(scrubPlanSecrets(rawText, secretsToScrub), { status: upResp.status, headers: safeHeaders });
  }

  const sseUsage: ParsedTokenUsage = { uncachedInput: 0, cachedInput: 0, output: 0, seen: false };
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const upReader = upResp.bodyStream.getReader();
  let lineBuf = "";
  let outputBytes = 0;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await upReader.read();
        if (done) {
          if (lineBuf.startsWith("data:")) accumulateSseUsage(routeProtocol, lineBuf.slice(5), sseUsage);
          if (sseUsage.seen || outputBytes > 0) finalize({ usage: sseUsage, outputBytes });
          else finalize({ refundReason: "empty_stream" });
          controller.close();
          return;
        }
        const chunkText = decoder.decode(value, { stream: true });
        outputBytes += value.byteLength;
        lineBuf += chunkText;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? "";
        for (const ln of lines) {
          if (ln.startsWith("data:")) accumulateSseUsage(routeProtocol, ln.slice(5), sseUsage);
        }
        const scrubbed = scrubPlanSecrets(chunkText, secretsToScrub);
        controller.enqueue(scrubbed === chunkText ? value : encoder.encode(scrubbed));
      } catch (err) {
        if (sseUsage.seen || outputBytes > 0) finalize({ usage: sseUsage, outputBytes });
        else finalize({ refundReason: "stream_error" });
        await upReader.cancel().catch(() => {});
        controller.error(err);
      }
    },
    async cancel() {
      if (sseUsage.seen || outputBytes > 0) finalize({ usage: sseUsage, outputBytes });
      else finalize({ refundReason: "client_cancelled_early" });
      await upReader.cancel().catch(() => {});
    },
  });
  safeHeaders["content-type"] = safeHeaders["content-type"] || "text/event-stream; charset=utf-8";
  return new Response(stream, { status: upResp.status, headers: safeHeaders });
}
