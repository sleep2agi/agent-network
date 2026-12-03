import crypto from "node:crypto";
import http2 from "node:http2";

export type ApnsEnvironment = "production" | "sandbox";

export type ApnsConfig = {
  keyP8: string;
  keyId: string;
  teamId: string;
  bundleId: string;
  timeoutMs?: number;
};

export type ApnsDeliveryRequest = {
  deviceToken: string;
  env: ApnsEnvironment;
  bundleId: string;
  collapseId?: string;
  expirationUnixSec: number;
  payload: Record<string, unknown>;
};

export type ApnsDeliveryResult = {
  device_token: string;
  status: "sent" | "invalid_token" | "retryable" | "rejected";
  apns_id?: string;
  reason?: string;
  retry_after_sec?: number;
  timestamp?: number;
};

export interface ApnsTransport {
  send(req: ApnsDeliveryRequest): Promise<ApnsDeliveryResult>;
  close(): void;
}

const APNS_HOSTS: Record<ApnsEnvironment, string> = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

const JWT_TTL_MS = 50 * 60 * 1000; // Apple allows up to 60 min; rotate at 50 min.

const INVALID_TOKEN_REASONS = new Set([
  "BadDeviceToken",
  "Unregistered",
  "DeviceTokenNotForTopic",
]);

const RETRYABLE_REASONS = new Set([
  "TooManyRequests",
  "InternalServerError",
  "ServiceUnavailable",
  "Shutdown",
]);

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/**
 * Pure mapping from APNs HTTP/2 response status + JSON body to relay result.
 */
export function mapApnsResponse(
  deviceToken: string,
  httpStatus: number,
  bodyText: string,
  apnsId?: string,
  retryAfterHeader?: string | null,
): ApnsDeliveryResult {
  if (httpStatus === 200) {
    return {
      device_token: deviceToken,
      status: "sent",
      ...(apnsId ? { apns_id: apnsId } : {}),
    };
  }

  let reason = `HTTP_${httpStatus}`;
  let timestamp: number | undefined;
  if (bodyText) {
    try {
      const parsed = JSON.parse(bodyText) as { reason?: unknown; timestamp?: unknown };
      if (typeof parsed.reason === "string" && parsed.reason) reason = parsed.reason;
      if (typeof parsed.timestamp === "number" && Number.isFinite(parsed.timestamp)) {
        timestamp = parsed.timestamp;
      }
    } catch {
      // ignore non-JSON body
    }
  }

  if (httpStatus === 410 || INVALID_TOKEN_REASONS.has(reason)) {
    return {
      device_token: deviceToken,
      status: "invalid_token",
      reason,
      ...(timestamp !== undefined ? { timestamp } : {}),
    };
  }

  if (httpStatus === 429 || httpStatus >= 500 || RETRYABLE_REASONS.has(reason)) {
    const parsedRetry = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
    return {
      device_token: deviceToken,
      status: "retryable",
      reason,
      ...(Number.isFinite(parsedRetry) && parsedRetry > 0 ? { retry_after_sec: parsedRetry } : {}),
    };
  }

  return {
    device_token: deviceToken,
    status: "rejected",
    reason,
  };
}

/**
 * Real Apple APNs HTTP/2 client using persistent connections and cached ES256 provider JWT.
 * Never logs the private key or JWT.
 */
export class Http2ApnsTransport implements ApnsTransport {
  private readonly privateKey: crypto.KeyObject;
  private readonly keyId: string;
  private readonly teamId: string;
  private readonly timeoutMs: number;
  private cachedJwt: { token: string; issuedAtMs: number } | null = null;
  private readonly sessions = new Map<ApnsEnvironment, http2.ClientHttp2Session>();

  constructor(config: ApnsConfig) {
    this.privateKey = crypto.createPrivateKey(config.keyP8);
    this.keyId = config.keyId;
    this.teamId = config.teamId;
    this.timeoutMs = config.timeoutMs ?? 5000;
  }

  private getJwt(nowMs = Date.now()): string {
    if (this.cachedJwt && nowMs - this.cachedJwt.issuedAtMs < JWT_TTL_MS) {
      return this.cachedJwt.token;
    }
    const header = base64Url(JSON.stringify({ alg: "ES256", kid: this.keyId }));
    const claims = base64Url(JSON.stringify({ iss: this.teamId, iat: Math.floor(nowMs / 1000) }));
    const signingInput = `${header}.${claims}`;
    const sig = crypto.sign("sha256", Buffer.from(signingInput), {
      key: this.privateKey,
      dsaEncoding: "ieee-p1363",
    });
    const token = `${signingInput}.${base64Url(sig)}`;
    this.cachedJwt = { token, issuedAtMs: nowMs };
    return token;
  }

  private getSession(env: ApnsEnvironment): http2.ClientHttp2Session {
    const existing = this.sessions.get(env);
    if (existing && !existing.closed && !existing.destroyed) {
      return existing;
    }
    const session = http2.connect(APNS_HOSTS[env]);
    session.on("error", () => {
      this.sessions.delete(env);
    });
    session.on("close", () => {
      if (this.sessions.get(env) === session) {
        this.sessions.delete(env);
      }
    });
    this.sessions.set(env, session);
    return session;
  }

  async send(req: ApnsDeliveryRequest): Promise<ApnsDeliveryResult> {
    const body = JSON.stringify(req.payload);
    const jwt = this.getJwt();
    const session = this.getSession(req.env);

    return new Promise<ApnsDeliveryResult>((resolve) => {
      let settled = false;
      const done = (result: ApnsDeliveryResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      try {
        const headers: http2.OutgoingHttpHeaders = {
          ":method": "POST",
          ":path": `/3/device/${req.deviceToken}`,
          authorization: `bearer ${jwt}`,
          "apns-topic": req.bundleId,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-expiration": String(req.expirationUnixSec),
          "content-type": "application/json",
        };
        if (req.collapseId) {
          headers["apns-collapse-id"] = req.collapseId.slice(0, 64);
        }

        const stream = session.request(headers);
        let status = 0;
        let apnsId: string | undefined;
        let retryAfter: string | null = null;
        const chunks: Buffer[] = [];

        stream.setTimeout(this.timeoutMs, () => {
          stream.close(http2.constants.NGHTTP2_CANCEL);
          done({ device_token: req.deviceToken, status: "retryable", reason: "apns_timeout" });
        });

        stream.on("response", (respHeaders) => {
          const rawStatus = respHeaders[":status"];
          status = typeof rawStatus === "number" ? rawStatus : Number(rawStatus ?? 0);
          const idHdr = respHeaders["apns-id"];
          if (typeof idHdr === "string") apnsId = idHdr;
          const retryHdr = respHeaders["retry-after"];
          if (typeof retryHdr === "string") retryAfter = retryHdr;
        });

        stream.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });

        stream.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          done(mapApnsResponse(req.deviceToken, status, text, apnsId, retryAfter));
        });

        stream.on("error", (err) => {
          done({
            device_token: req.deviceToken,
            status: "retryable",
            reason: err?.message ? `apns_stream_error:${err.message.slice(0, 60)}` : "apns_stream_error",
          });
        });

        stream.end(body);
      } catch (err: any) {
        done({
          device_token: req.deviceToken,
          status: "retryable",
          reason: err?.message ? `apns_connect_error:${err.message.slice(0, 60)}` : "apns_connect_error",
        });
      }
    });
  }

  close(): void {
    for (const session of this.sessions.values()) {
      try {
        session.close();
      } catch {
        // ignore
      }
    }
    this.sessions.clear();
  }
}
