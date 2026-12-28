// #6949 PR-A — Phone SMS OTP primitives: ITU-T E.164 normalization, region allowlist,
// atomic concurrency-safe rate limits, salted SHA-256 single-use OTP, and pluggable SMS senders.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { maskIdentityContact, resolveAllowedSmsRegions } from "./auth-identities.js";

export const OTP_COOLDOWN_MS = 60_000, OTP_TTL_MS = 5 * 60_000, OTP_MAX_ATTEMPTS = 5;
export const OTP_MAX_PER_HOUR = 5, OTP_MAX_PER_DAY = 15, OTP_MAX_IP_PER_HOUR = 20, SMS_FETCH_TIMEOUT_MS = 10_000;
const HOUR_MS = 60 * 60_000, DAY_MS = 24 * HOUR_MS, MAX_MAP_ENTRIES = 50_000;
const E164_RE = /^\+[1-9]\d{7,14}$/, CN_MOBILE_RE = /^\+861[3-9]\d{9}$/;

// Complete prefix-free ITU-T E.164 1/2/3-digit country calling codes (longest-prefix matched).
export const E164_COUNTRY_CODES = new Set<string>([
  "+1", "+7",
  "+20", "+27", "+30", "+31", "+32", "+33", "+34", "+36", "+39", "+40", "+41", "+43", "+44", "+45", "+46", "+47", "+48", "+49",
  "+51", "+52", "+53", "+54", "+55", "+56", "+57", "+58", "+60", "+61", "+62", "+63", "+64", "+65", "+66",
  "+81", "+82", "+84", "+86", "+90", "+91", "+92", "+93", "+94", "+95", "+98",
  "+211", "+212", "+213", "+216", "+218", "+220", "+221", "+222", "+223", "+224", "+225", "+226", "+227", "+228", "+229",
  "+230", "+231", "+232", "+233", "+234", "+235", "+236", "+237", "+238", "+239", "+240", "+241", "+242", "+243", "+244",
  "+245", "+246", "+248", "+249", "+250", "+251", "+252", "+253", "+254", "+255", "+256", "+257", "+258", "+260", "+261",
  "+262", "+263", "+264", "+265", "+266", "+267", "+268", "+269", "+290", "+291", "+297", "+298", "+299",
  "+350", "+351", "+352", "+353", "+354", "+355", "+356", "+357", "+358", "+359", "+370", "+371", "+372", "+373", "+374",
  "+375", "+376", "+377", "+378", "+380", "+381", "+382", "+383", "+385", "+386", "+387", "+389", "+420", "+421", "+423",
  "+500", "+501", "+502", "+503", "+504", "+505", "+506", "+507", "+508", "+509", "+590", "+591", "+592", "+593", "+594",
  "+595", "+596", "+597", "+598", "+599", "+670", "+672", "+673", "+674", "+675", "+676", "+677", "+678", "+679", "+680",
  "+681", "+682", "+683", "+685", "+686", "+687", "+688", "+689", "+690", "+691", "+692", "+850", "+852", "+853", "+855",
  "+856", "+880", "+886", "+960", "+961", "+962", "+963", "+964", "+965", "+966", "+967", "+968", "+970", "+971", "+972",
  "+973", "+974", "+975", "+976", "+977", "+992", "+993", "+994", "+995", "+996", "+998",
]);

export interface NormalizedPhone { e164: string; countryCode: string; nationalNumber: string; }
export interface SmsSendInput { phoneE164: string; code: string; ttlMinutes: number; }
export interface SmsSender { sendOtp(input: SmsSendInput): Promise<{ ok: true; messageId?: string } | { ok: false; error: string }>; }

const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const hmacSha256Hex = (secret: string, data: string) => createHmac("sha256", secret).update(data, "utf8").digest("hex");
const pctEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const capMap = <T>(m: Map<string, T>) => { while (m.size >= MAX_MAP_ENTRIES) { const k = m.keys().next().value; if (k === undefined) break; m.delete(k); } };

function matchE164CountryCode(e164: string): string | null {
  for (const len of [4, 3, 2]) {
    const prefix = e164.slice(0, len);
    if (E164_COUNTRY_CODES.has(prefix)) return prefix;
  }
  return null;
}

export function normalizeE164Phone(phone: string, countryCode = "+86"): ({ ok: true } & NormalizedPhone) | { ok: false; error: "invalid_phone" } {
  if (typeof phone !== "string") return { ok: false, error: "invalid_phone" };
  const cleaned = phone.trim().replace(/[\s\-().]/g, ""), cc = countryCode.trim();
  if (!cleaned) return { ok: false, error: "invalid_phone" };
  let e164: string;
  if (cleaned.startsWith("+")) e164 = cleaned;
  else if (cleaned.startsWith("00") && cleaned.length > 4) e164 = `+${cleaned.slice(2)}`;
  else { if (!E164_COUNTRY_CODES.has(cc) || !/^\d+$/.test(cleaned)) return { ok: false, error: "invalid_phone" }; e164 = `${cc}${cleaned}`; }
  if (!E164_RE.test(e164)) return { ok: false, error: "invalid_phone" };
  const resolvedCc = matchE164CountryCode(e164);
  if (!resolvedCc) return { ok: false, error: "invalid_phone" };
  const nationalNumber = e164.slice(resolvedCc.length);
  if (nationalNumber.length < 4 || (resolvedCc === "+86" && !CN_MOBILE_RE.test(e164))) return { ok: false, error: "invalid_phone" };
  return { ok: true, e164, countryCode: resolvedCc, nationalNumber };
}

export function createWebhookSmsSender(opts: { url: string; token?: string; fetcher?: typeof fetch; timeoutMs?: number }): SmsSender {
  const doFetch = opts.fetcher ?? fetch, timeoutMs = opts.timeoutMs ?? SMS_FETCH_TIMEOUT_MS;
  return {
    async sendOtp({ phoneE164, code, ttlMinutes }) {
      const res = await doFetch(opts.url, {
        method: "POST", signal: AbortSignal.timeout(timeoutMs),
        headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
        body: JSON.stringify({ phone: phoneE164, code, ttl_minutes: ttlMinutes }),
      });
      if (!res.ok) return { ok: false, error: "sms_delivery_failed" };
      const body = await res.json().catch(() => null) as { message_id?: unknown } | null;
      return { ok: true, ...(typeof body?.message_id === "string" ? { messageId: body.message_id } : {}) };
    },
  };
}

export function createAliyunDysmsSender(opts: {
  accessKeyId: string; accessKeySecret: string; signName: string; templateCode: string;
  endpoint?: string; fetcher?: typeof fetch; now?: () => Date; timeoutMs?: number;
}): SmsSender {
  const host = (opts.endpoint ?? "dysmsapi.aliyuncs.com").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const doFetch = opts.fetcher ?? fetch, timeoutMs = opts.timeoutMs ?? SMS_FETCH_TIMEOUT_MS;
  return {
    async sendOtp({ phoneE164, code }) {
      const phoneNumber = phoneE164.startsWith("+86") ? phoneE164.slice(3) : phoneE164.replace(/^\+/, "");
      const queryParams: Array<[string, string]> = [
        ["PhoneNumbers", phoneNumber], ["SignName", opts.signName], ["TemplateCode", opts.templateCode], ["TemplateParam", JSON.stringify({ code })],
      ];
      queryParams.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      const canonicalQuery = queryParams.map(([k, v]) => `${pctEncode(k)}=${pctEncode(v)}`).join("&");
      const isoDate = (opts.now ? opts.now() : new Date()).toISOString().replace(/\.\d{3}Z$/, "Z");
      const nonce = randomBytes(16).toString("hex"), payloadHash = sha256Hex("");
      const hdrPairs: Array<[string, string]> = [
        ["host", host], ["x-acs-action", "SendSms"], ["x-acs-content-sha256", payloadHash],
        ["x-acs-date", isoDate], ["x-acs-signature-nonce", nonce], ["x-acs-version", "2017-05-25"],
      ];
      const canonicalHeaders = hdrPairs.map(([k, v]) => `${k}:${v}\n`).join(""), signedHeaders = hdrPairs.map(([k]) => k).join(";");
      const signature = hmacSha256Hex(opts.accessKeySecret, `ACS3-HMAC-SHA256\n${sha256Hex(`POST\n/\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`)}`);
      const res = await doFetch(`https://${host}/?${canonicalQuery}`, {
        method: "POST", signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "x-acs-action": "SendSms", "x-acs-version": "2017-05-25", "x-acs-date": isoDate,
          "x-acs-signature-nonce": nonce, "x-acs-content-sha256": payloadHash,
          authorization: `ACS3-HMAC-SHA256 Credential=${opts.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`,
        },
      });
      if (!res.ok) return { ok: false, error: "sms_delivery_failed" };
      const body = await res.json().catch(() => null) as { Code?: unknown; BizId?: unknown } | null;
      return body?.Code === "OK" ? { ok: true, ...(typeof body.BizId === "string" ? { messageId: body.BizId } : {}) } : { ok: false, error: "sms_delivery_failed" };
    },
  };
}

export function createSmsSenderFromEnv(env: Record<string, string | undefined> = process.env, fetcher?: typeof fetch): SmsSender | null {
  const webhookUrl = env.SMS_WEBHOOK_URL?.trim();
  if (webhookUrl) return createWebhookSmsSender({ url: webhookUrl, token: env.SMS_WEBHOOK_TOKEN?.trim(), fetcher });
  const ak = env.ALIYUN_SMS_ACCESS_KEY_ID?.trim(), sk = env.ALIYUN_SMS_ACCESS_KEY_SECRET?.trim();
  const signName = env.ALIYUN_SMS_SIGN_NAME?.trim(), templateCode = env.ALIYUN_SMS_TEMPLATE_CODE?.trim();
  return ak && sk && signName && templateCode
    ? createAliyunDysmsSender({ accessKeyId: ak, accessKeySecret: sk, signName, templateCode, endpoint: env.ALIYUN_SMS_ENDPOINT?.trim(), fetcher })
    : null;
}

export function createPhoneOtpService(opts?: {
  sender?: SmsSender | null; env?: Record<string, string | undefined>; fetcher?: typeof fetch; now?: () => number;
  allowedRegions?: readonly string[]; cooldownMs?: number; otpTtlMs?: number; maxAttempts?: number; maxPerHour?: number; maxPerDay?: number; maxIpPerHour?: number;
}) {
  const cooldownMs = opts?.cooldownMs ?? OTP_COOLDOWN_MS, otpTtlMs = opts?.otpTtlMs ?? OTP_TTL_MS, maxAttempts = opts?.maxAttempts ?? OTP_MAX_ATTEMPTS;
  const maxPerHour = opts?.maxPerHour ?? OTP_MAX_PER_HOUR, maxPerDay = opts?.maxPerDay ?? OTP_MAX_PER_DAY, maxIpPerHour = opts?.maxIpPerHour ?? OTP_MAX_IP_PER_HOUR;
  const activeRecords = new Map<string, { salt: string; hash: string; expiresAt: number; attempts: number }>();
  const phoneHistory = new Map<string, number[]>(), ipHistory = new Map<string, number[]>(), inFlightPhones = new Set<string>();
  const resolveSender = () => (opts?.sender !== undefined ? opts.sender : createSmsSenderFromEnv(opts?.env, opts?.fetcher));
  const allowedRegionSet = () => new Set(opts?.allowedRegions ?? resolveAllowedSmsRegions(opts?.env));

  async function sendCode(input: { phone: string; countryCode?: string; clientIp?: string; now?: number }): Promise<
    | { ok: true; phone_masked: string; cooldown_seconds: number; expires_in_seconds: number }
    | { ok: false; status: 400 | 403 | 429 | 502 | 503; error: string; retry_after_ms?: number }
  > {
    const sender = resolveSender();
    if (!sender) return { ok: false, status: 503, error: "sms_not_configured" };
    const norm = normalizeE164Phone(input.phone, input.countryCode);
    if (!norm.ok) return { ok: false, status: 400, error: "invalid_phone" };
    if (!allowedRegionSet().has(norm.countryCode)) return { ok: false, status: 403, error: "region_not_allowed" };

    const ts = input.now ?? opts?.now?.() ?? Date.now(), phoneKey = sha256Hex(norm.e164), ipKey = (input.clientIp ?? "unknown").trim() || "unknown";
    if (inFlightPhones.has(phoneKey)) return { ok: false, status: 429, error: "rate_limited", retry_after_ms: cooldownMs };
    const ipList = (ipHistory.get(ipKey) ?? []).filter((t) => ts - t < HOUR_MS);
    if (ipList.length >= maxIpPerHour) return { ok: false, status: 429, error: "rate_limited", retry_after_ms: Math.max(1, HOUR_MS - (ts - ipList[0]!)) };
    const prevList = (phoneHistory.get(phoneKey) ?? []).filter((t) => ts - t < DAY_MS);
    if (prevList.length > 0) {
      const sinceLast = ts - prevList[prevList.length - 1]!;
      if (sinceLast < cooldownMs) return { ok: false, status: 429, error: "rate_limited", retry_after_ms: Math.max(1, cooldownMs - sinceLast) };
      const inHour = prevList.filter((t) => ts - t < HOUR_MS);
      if (inHour.length >= maxPerHour) return { ok: false, status: 429, error: "rate_limited", retry_after_ms: Math.max(1, HOUR_MS - (ts - inHour[0]!)) };
      if (prevList.length >= maxPerDay) return { ok: false, status: 429, error: "rate_limited", retry_after_ms: Math.max(1, DAY_MS - (ts - prevList[0]!)) };
    }

    // Atomically reserve phone/IP slots & per-phone in-flight lock BEFORE awaiting external SMS delivery.
    capMap(phoneHistory); capMap(ipHistory);
    inFlightPhones.add(phoneKey);
    prevList.push(ts); phoneHistory.set(phoneKey, prevList);
    ipList.push(ts); ipHistory.set(ipKey, ipList);

    const code = String(randomInt(0, 1_000_000)).padStart(6, "0"), salt = randomBytes(16).toString("hex");
    let delivered: { ok: true; messageId?: string } | { ok: false; error: string };
    try {
      delivered = await sender.sendOtp({ phoneE164: norm.e164, code, ttlMinutes: Math.ceil(otpTtlMs / 60_000) });
    } catch {
      delivered = { ok: false, error: "sms_delivery_failed" };
    } finally {
      inFlightPhones.delete(phoneKey);
    }
    if (!delivered.ok) {
      const ph = phoneHistory.get(phoneKey);
      if (ph) { const i = ph.lastIndexOf(ts); if (i >= 0) ph.splice(i, 1); if (ph.length === 0) phoneHistory.delete(phoneKey); }
      const ih = ipHistory.get(ipKey);
      if (ih) { const i = ih.lastIndexOf(ts); if (i >= 0) ih.splice(i, 1); if (ih.length === 0) ipHistory.delete(ipKey); }
      return { ok: false, status: 502, error: delivered.error || "sms_delivery_failed" };
    }

    capMap(activeRecords);
    activeRecords.set(phoneKey, { salt, hash: sha256Hex(`${salt}:${code}`), expiresAt: ts + otpTtlMs, attempts: 0 });
    return { ok: true, phone_masked: maskIdentityContact("phone", norm.e164) ?? "***", cooldown_seconds: Math.ceil(cooldownMs / 1000), expires_in_seconds: Math.ceil(otpTtlMs / 1000) };
  }

  function verifyCode(input: { phone: string; countryCode?: string; code: string; now?: number }):
    | { ok: true; identity: { provider: "phone"; providerSub: string; phoneE164: string; phoneMasked: string } }
    | { ok: false; status: 400 | 401 | 429; error: string; remaining_attempts?: number } {
    const norm = normalizeE164Phone(input.phone, input.countryCode);
    if (!norm.ok) return { ok: false, status: 400, error: "invalid_phone" };
    if (typeof input.code !== "string" || !/^\d{6}$/.test(input.code)) return { ok: false, status: 401, error: "invalid_or_expired_code" };
    const ts = input.now ?? opts?.now?.() ?? Date.now(), phoneKey = sha256Hex(norm.e164), rec = activeRecords.get(phoneKey);
    if (!rec || ts >= rec.expiresAt) { activeRecords.delete(phoneKey); return { ok: false, status: 401, error: "invalid_or_expired_code" }; }
    const expected = Buffer.from(rec.hash, "hex"), actual = Buffer.from(sha256Hex(`${rec.salt}:${input.code}`), "hex");
    if (expected.byteLength !== actual.byteLength || !timingSafeEqual(expected, actual)) {
      rec.attempts += 1;
      if (rec.attempts >= maxAttempts) { activeRecords.delete(phoneKey); return { ok: false, status: 429, error: "otp_attempts_exceeded" }; }
      return { ok: false, status: 401, error: "invalid_or_expired_code", remaining_attempts: maxAttempts - rec.attempts };
    }
    activeRecords.delete(phoneKey);
    return { ok: true, identity: { provider: "phone", providerSub: norm.e164, phoneE164: norm.e164, phoneMasked: maskIdentityContact("phone", norm.e164) ?? "***" } };
  }

  return { sendCode, verifyCode, activeCount: () => activeRecords.size };
}
export type PhoneOtpService = ReturnType<typeof createPhoneOtpService>;
