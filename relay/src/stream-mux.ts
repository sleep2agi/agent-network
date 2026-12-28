// #6935 (parent #6926 / #6925, Track 1 PR3) — Binary multiplexed stream engine for *.h.anet.sh
// reverse-tunnel relay (HTTP/1.1, zero-buffer SSE with 256 KiB WINDOW_UPDATE backpressure, WS).
import {
  TUNNEL_FRAME_HEADER_BYTES, TUNNEL_MAX_FRAME_PAYLOAD_BYTES, TUNNEL_MAX_STREAM_WINDOW_BYTES,
  TUNNEL_SSE_WINDOW_BYTES, TunnelFrameType, createTunnelFrameDecoder, decodeJsonPayload,
  encodeJsonFrame, encodeTunnelFrame, encodeWindowUpdateFrame, type TunnelFrame,
} from "../../server/src/tunnel-protocol.js";

// Double-full-frame headroom (#4668 review #95295): avoids overflow when two 1 MiB frames coalesce.
export const RELAY_DEFRAMER_BUFFER_BYTES = TUNNEL_MAX_FRAME_PAYLOAD_BYTES * 2 + TUNNEL_FRAME_HEADER_BYTES * 2 + 1024;
export const WS_DATA_OPCODE_TEXT = 0x01;
export const WS_DATA_OPCODE_BINARY = 0x02;
const UTF8_ENC = new TextEncoder(), UTF8_DEC = new TextDecoder("utf-8"), BODY_CHUNK_BYTES = 64 * 1024;
const HOP_BY_HOP_RES = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "trailers", "transfer-encoding", "upgrade", "content-length"]);

export interface RelaySocketLike { send(data: Uint8Array | string): unknown; close(code?: number, reason?: string): void; }
export interface HttpStreamResponse { status: number; headers: Headers; body: ReadableStream<Uint8Array>; }
interface PendingHttp {
  resolveHead: (r: HttpStreamResponse) => void; rejectHead: (e: Error) => void; headSettled: boolean;
  timer: ReturnType<typeof setTimeout>; controller: ReadableStreamDefaultController<Uint8Array> | null;
  enqueued: number; granted: number; overflow: number; closed: boolean;
}
interface PendingWs { clientWs: RelaySocketLike; acked: boolean; queued: Uint8Array[]; closed: boolean; ackTimer: ReturnType<typeof setTimeout> | null; }
export interface TunnelStreamMuxOptions {
  tunnelId: string; slug: string; connEpoch: number; ws: RelaySocketLike; tier?: "free" | "pro";
  maxConcurrentStreams?: number; wsAckTimeoutMs?: number; maxWsPreAckQueue?: number;
  sseWindowBytes?: number; headerTimeoutMs?: number; onGoaway?: () => void; onProtocolError?: (reason: string) => void;
}

export function sanitizeResponseHeaders(raw: Record<string, string> | undefined): Headers {
  const headers = new Headers(), conn = new Set<string>();
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (k.toLowerCase() === "connection" && typeof v === "string") for (const t of v.split(",").map((p) => p.trim().toLowerCase())) if (t) conn.add(t);
  }
  for (const [k, v] of Object.entries(raw ?? {})) {
    const key = k.toLowerCase();
    if (typeof v === "string" && !HOP_BY_HOP_RES.has(key) && !conn.has(key)) { try { headers.append(key, v); } catch {} }
  }
  if ((headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
    headers.set("x-accel-buffering", "no");
    if (!headers.has("cache-control")) headers.set("cache-control", "no-cache, no-transform");
  }
  return headers;
}

export class TunnelStreamMux {
  readonly tunnelId: string; readonly slug: string; readonly connEpoch: number; readonly tier: "free" | "pro";
  readonly maxConcurrentStreams: number;
  lastPongAt = Date.now(); lastPingSentAt = Date.now();
  private readonly decoder = createTunnelFrameDecoder(TUNNEL_MAX_FRAME_PAYLOAD_BYTES, RELAY_DEFRAMER_BUFFER_BYTES);
  private readonly httpStreams = new Map<number, PendingHttp>();
  private readonly wsStreams = new Map<number, PendingWs>();
  private readonly sseWindowBytes: number; private readonly headerTimeoutMs: number;
  private readonly wsAckTimeoutMs: number; private readonly maxWsPreAckQueue: number;
  private nextStreamId = 1; private closed = false;

  constructor(private readonly opts: TunnelStreamMuxOptions) {
    this.tunnelId = opts.tunnelId; this.slug = opts.slug; this.connEpoch = opts.connEpoch;
    this.tier = opts.tier === "pro" ? "pro" : "free";
    this.maxConcurrentStreams = Math.max(1, opts.maxConcurrentStreams ?? (this.tier === "pro" ? 100 : 20));
    this.wsAckTimeoutMs = Math.max(50, opts.wsAckTimeoutMs ?? 10_000);
    this.maxWsPreAckQueue = Math.max(1, opts.maxWsPreAckQueue ?? 16);
    this.sseWindowBytes = Math.max(1024, Math.min(opts.sseWindowBytes ?? TUNNEL_SSE_WINDOW_BYTES, TUNNEL_MAX_STREAM_WINDOW_BYTES));
    this.headerTimeoutMs = opts.headerTimeoutMs ?? 60_000;
  }

  get isClosed(): boolean { return this.closed; }
  get activeStreamCount(): number { return this.httpStreams.size + this.wsStreams.size; }
  private allocId(): number {
    for (let i = 0; i < 65536; i++) {
      const id = this.nextStreamId; this.nextStreamId = id >= 0x7fffffff ? 1 : id + 1;
      if (!this.httpStreams.has(id) && !this.wsStreams.has(id)) return id;
    }
    throw new Error("stream_id_exhausted");
  }
  sendRaw(bytes: Uint8Array): boolean { if (this.closed) return false; try { this.opts.ws.send(bytes); return true; } catch { return false; } }
  sendPing(): boolean { this.lastPingSentAt = Date.now(); return this.sendRaw(encodeTunnelFrame({ streamId: 0, type: TunnelFrameType.PING, payload: new Uint8Array(0) })); }
  private sendReset(id: number): void { this.sendRaw(encodeTunnelFrame({ streamId: id, type: TunnelFrameType.RESET, payload: new Uint8Array(0) })); }

  handleIncomingChunk(chunk: Uint8Array): void {
    if (this.closed) return;
    const res = this.decoder.push(chunk);
    if (!res.ok) { this.opts.onProtocolError?.(res.error); this.destroy(res.error, true); return; }
    for (const f of res.frames) { if (!this.closed) this.dispatch(f); }
  }

  private dispatch(f: TunnelFrame): void {
    if (f.type === TunnelFrameType.PING) { this.lastPongAt = Date.now(); this.sendRaw(encodeTunnelFrame({ streamId: 0, type: TunnelFrameType.PONG, payload: new Uint8Array(0) })); return; }
    if (f.type === TunnelFrameType.PONG) { this.lastPongAt = Date.now(); return; }
    if (f.type === TunnelFrameType.GOAWAY) { this.opts.onGoaway?.(); this.destroy("tunnel_goaway", false); return; }
    if (f.type === TunnelFrameType.RES_HEAD) { this.onResHead(f); return; }
    if (f.type === TunnelFrameType.RES_BODY) { this.onResBody(f); return; }
    if (f.type === TunnelFrameType.RES_END) {
      const st = this.httpStreams.get(f.streamId); if (!st || st.closed) return;
      st.closed = true; clearTimeout(st.timer); this.httpStreams.delete(f.streamId);
      if (!st.headSettled) { st.headSettled = true; st.rejectHead(new Error("tunnel_disconnected")); return; }
      try { st.controller?.close(); } catch {} return;
    }
    if (f.type === TunnelFrameType.RESET) { this.abortHttp(f.streamId, "tunnel_disconnected"); return; }
    const ws = this.wsStreams.get(f.streamId); if (!ws || ws.closed) return;
    if (f.type === TunnelFrameType.WS_OPEN_ACK) {
      if (ws.ackTimer) { clearTimeout(ws.ackTimer); ws.ackTimer = null; }
      const ack = decodeJsonPayload<{ ok?: boolean; error?: string }>(f.payload);
      if (!ack?.ok) { ws.closed = true; this.wsStreams.delete(f.streamId); try { ws.clientWs.close(1011, ack?.error ?? "ws_open_rejected"); } catch {} return; }
      ws.acked = true; for (const q of ws.queued.splice(0)) this.sendRaw(q);
    } else if (f.type === TunnelFrameType.WS_DATA && f.payload.byteLength >= 1) {
      try { ws.clientWs.send(f.payload[0] === WS_DATA_OPCODE_TEXT ? UTF8_DEC.decode(f.payload.subarray(1)) : f.payload.subarray(1)); }
      catch { this.closeClientWs(f.streamId, 1011, "client_send_failed"); }
    } else if (f.type === TunnelFrameType.WS_CLOSE) {
      if (ws.ackTimer) { clearTimeout(ws.ackTimer); ws.ackTimer = null; }
      ws.closed = true; this.wsStreams.delete(f.streamId);
      const p = f.payload.byteLength > 0 ? decodeJsonPayload<{ code?: number; reason?: string }>(f.payload) : null;
      const code = typeof p?.code === "number" && p.code >= 1000 && p.code <= 4999 ? p.code : 1000;
      try { ws.clientWs.close(code, typeof p?.reason === "string" ? p.reason.slice(0, 120) : ""); } catch {}
    }
  }

  async openHttpStream(req: { method: string; path: string; headers: Record<string, string>; body: ReadableStream<Uint8Array> | null; maxBodyBytes: number }): Promise<HttpStreamResponse> {
    if (this.closed) throw new Error("tunnel_disconnected");
    if (this.activeStreamCount >= this.maxConcurrentStreams) throw new Error("tunnel_capacity_exceeded");
    const id = this.allocId();
    const headPromise = new Promise<HttpStreamResponse>((resolveHead, rejectHead) => {
      const timer = setTimeout(() => { this.sendReset(id); this.abortHttp(id, "tunnel_timeout"); }, this.headerTimeoutMs);
      this.httpStreams.set(id, { resolveHead, rejectHead, headSettled: false, timer, controller: null, enqueued: 0, granted: 0, overflow: 0, closed: false });
    });
    if (!this.sendRaw(encodeJsonFrame(id, TunnelFrameType.OPEN_REQ, { method: req.method, path: req.path, headers: req.headers }))) { this.abortHttp(id, "tunnel_disconnected"); return headPromise; }
    void this.pumpReqBody(id, req.body, req.maxBodyBytes);
    return headPromise;
  }

  private async pumpReqBody(id: number, body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<void> {
    let total = 0, reader: ReadableStreamDefaultReader<Uint8Array> | null = null, finished = false;
    try {
      if (body) {
        reader = body.getReader();
        while (true) {
          const { done, value } = await reader.read(); if (done) { finished = true; break; }
          if (!value || value.byteLength === 0) continue;
          if ((total += value.byteLength) > maxBytes) { this.sendReset(id); this.abortHttp(id, "payload_too_large"); return; }
          for (let off = 0; off < value.byteLength; off += BODY_CHUNK_BYTES) {
            if (this.closed || !this.httpStreams.has(id)) return;
            if (!this.sendRaw(encodeTunnelFrame({ streamId: id, type: TunnelFrameType.REQ_BODY, payload: value.subarray(off, Math.min(off + BODY_CHUNK_BYTES, value.byteLength)) }))) { this.abortHttp(id, "tunnel_disconnected"); return; }
          }
        }
      }
      if (!this.closed && this.httpStreams.has(id)) this.sendRaw(encodeTunnelFrame({ streamId: id, type: TunnelFrameType.REQ_END, payload: new Uint8Array(0) }));
    } catch { this.sendReset(id); this.abortHttp(id, "tunnel_disconnected"); }
    finally { if (reader && !finished) { reader.cancel().catch(() => {}); } }
  }

  private grantCredit(id: number, st: PendingHttp, minGrant: number): void {
    if (st.closed || !st.controller) return;
    const queued = Math.max(0, this.sseWindowBytes - (st.controller.desiredSize ?? 0));
    const grantable = Math.max(0, st.enqueued - queued) - st.granted;
    if (grantable < minGrant || grantable <= 0) return;
    const grant = Math.min(grantable, TUNNEL_MAX_STREAM_WINDOW_BYTES);
    st.granted += grant; st.overflow = 0; this.sendRaw(encodeWindowUpdateFrame(id, grant));
  }

  private onResHead(f: TunnelFrame): void {
    const st = this.httpStreams.get(f.streamId); if (!st || st.headSettled || st.closed) return;
    const p = decodeJsonPayload<{ status?: number; headers?: Record<string, string> }>(f.payload);
    const status = typeof p?.status === "number" && Number.isInteger(p.status) && p.status >= 100 && p.status <= 599 ? p.status : 502;
    const id = f.streamId;
    const body = new ReadableStream<Uint8Array>({
      start: (c) => { st.controller = c; }, pull: () => { this.grantCredit(id, st, 1); },
      cancel: () => { if (!st.closed) { st.closed = true; this.httpStreams.delete(id); this.sendReset(id); } },
    }, new ByteLengthQueuingStrategy({ highWaterMark: this.sseWindowBytes }));
    clearTimeout(st.timer); st.headSettled = true; st.resolveHead({ status, headers: sanitizeResponseHeaders(p?.headers), body });
  }

  private onResBody(f: TunnelFrame): void {
    const st = this.httpStreams.get(f.streamId); if (!st || st.closed || !st.controller || f.payload.byteLength === 0) return;
    if ((st.controller.desiredSize ?? 0) <= 0 && (st.overflow += f.payload.byteLength) > TUNNEL_MAX_STREAM_WINDOW_BYTES) { this.sendReset(f.streamId); this.abortHttp(f.streamId, "window_overflow"); return; }
    try { st.controller.enqueue(f.payload); } catch { this.sendReset(f.streamId); this.abortHttp(f.streamId, "tunnel_disconnected"); return; }
    st.enqueued += f.payload.byteLength; this.grantCredit(f.streamId, st, Math.max(1, Math.floor(this.sseWindowBytes / 4)));
  }

  private abortHttp(id: number, code: string): void {
    const st = this.httpStreams.get(id); if (!st || st.closed) return;
    st.closed = true; clearTimeout(st.timer); this.httpStreams.delete(id);
    if (!st.headSettled) { st.headSettled = true; st.rejectHead(new Error(code)); return; }
    try { st.controller?.error(new Error(code)); } catch {}
  }

  openWsStream(clientWs: RelaySocketLike, req: { path: string; headers: Record<string, string>; protocols?: string[] }): number | null {
    if (this.closed) return null;
    if (this.activeStreamCount >= this.maxConcurrentStreams) { try { clientWs.close(1013, "tunnel_capacity_exceeded"); } catch {} return null; }
    const id = this.allocId();
    const ackTimer = setTimeout(() => {
      const st = this.wsStreams.get(id); if (!st || st.acked || st.closed) return;
      st.closed = true; st.ackTimer = null; this.wsStreams.delete(id);
      this.sendRaw(encodeJsonFrame(id, TunnelFrameType.WS_CLOSE, { code: 1011, reason: "ws_open_timeout" }));
      try { st.clientWs.close(1011, "ws_open_timeout"); } catch {}
    }, this.wsAckTimeoutMs);
    ackTimer.unref?.();
    this.wsStreams.set(id, { clientWs, acked: false, queued: [], closed: false, ackTimer });
    if (!this.sendRaw(encodeJsonFrame(id, TunnelFrameType.WS_OPEN, req))) { clearTimeout(ackTimer); this.wsStreams.delete(id); return null; }
    return id;
  }

  sendClientWsData(id: number, data: string | Uint8Array): void {
    const st = this.wsStreams.get(id); if (!st || st.closed || this.closed) return;
    const isText = typeof data === "string", body = isText ? UTF8_ENC.encode(data) : data;
    if (body.byteLength + 1 > TUNNEL_MAX_FRAME_PAYLOAD_BYTES) { this.closeClientWs(id, 1009, "message_too_large"); return; }
    const payload = new Uint8Array(body.byteLength + 1); payload[0] = isText ? WS_DATA_OPCODE_TEXT : WS_DATA_OPCODE_BINARY; payload.set(body, 1);
    const frame = encodeTunnelFrame({ streamId: id, type: TunnelFrameType.WS_DATA, payload });
    if (!st.acked) {
      if (st.queued.length >= this.maxWsPreAckQueue) {
        this.closeClientWs(id, 1008, "ws_queue_overflow");
        try { st.clientWs.close(1008, "ws_queue_overflow"); } catch {}
        return;
      }
      st.queued.push(frame); return;
    }
    this.sendRaw(frame);
  }

  closeClientWs(id: number, code = 1000, reason = ""): void {
    const st = this.wsStreams.get(id); if (!st || st.closed) return;
    if (st.ackTimer) { clearTimeout(st.ackTimer); st.ackTimer = null; }
    st.closed = true; this.wsStreams.delete(id); this.sendRaw(encodeJsonFrame(id, TunnelFrameType.WS_CLOSE, { code, reason }));
  }

  destroy(reason: string, sendGoaway: boolean): void {
    if (this.closed) return;
    if (sendGoaway) { try { this.opts.ws.send(encodeJsonFrame(0, TunnelFrameType.GOAWAY, { reason })); } catch {} }
    this.closed = true;
    for (const id of Array.from(this.httpStreams.keys())) this.abortHttp(id, "tunnel_disconnected");
    for (const [id, st] of Array.from(this.wsStreams.entries())) { if (st.ackTimer) clearTimeout(st.ackTimer); st.closed = true; this.wsStreams.delete(id); try { st.clientWs.close(1011, "tunnel_disconnected"); } catch {} }
    try { this.opts.ws.close(1001, reason.slice(0, 120)); } catch {}
  }
}
