# ANet Official Push Relay (`push-relay`)

Lightweight Apple APNs HTTP/2 push relay designed for official and self-hosted ANet Hubs (`#5966`).

## Data Boundary & Privacy Guarantee

Self-hosted Hubs cannot hold the official iOS App (`top.vansin.agentnetwork`) APNs `.p8` key, so iOS background push notifications route through this relay.

**What passes through the relay (and NOTHING else):**
- Sender display name (`sender_name`, max 40 chars)
- Unread badge count (`unread`)
- Routing identifiers (`network_id`, `conversation_id`, `message_id`, optional `task_id`, `collapse_id`, `thread_id`)
- Target iOS APNs device token (`device_token`, `apns_env`)

**What NEVER leaves the Hub:**
- **Message body / text content / attachments NEVER leave the Hub.** The relay enforces a strict field whitelist and rejects any payload containing `body`, `content`, `message`, `preview`, or unknown fields (`HTTP 400`).
- Relay logs **never** record plaintext `device_token`, `sender_name`, or `conversation_id` — all three are hashed to an 8-character SHA-256 prefix (`sha256(...).slice(0, 8)`).

## One-Click Disable for Self-Hosted Hub Administrators

Any self-hosted Hub administrator can disable outbound push notifications completely with a single environment variable:

```bash
ANET_PUSH_ENABLED=0
```

When disabled (or when `ANET_PUSH_RELAY_URL` is unset), the Hub makes **zero** outbound requests to the push relay and all messaging / SSE behavior remains 100% unchanged.

## Deployment & Secret Handling

- **Never** deploy this service on the production Hub host; run it as an isolated service with its own secret store.
- APNs credentials must **only** be injected via environment variables / secret manager (never committed to git, never logged):
  - `APNS_KEY_P8` (PEM contents) or `APNS_KEY_P8_PATH` (path to `.p8` file)
  - `APNS_KEY_ID` (10-char Apple Key ID)
  - `APNS_TEAM_ID` (10-char Apple Team ID)
  - `APNS_BUNDLE_ID` (defaults to `top.vansin.agentnetwork`)
- **Zero-key auto-degradation**: if any APNs credential is missing, `/v1/apns/send` returns `503 push_not_configured` cleanly without crashing.

## Endpoints

- `GET /health` — liveness & configuration status (`configured: true | false`)
- `POST /v1/hubs/register` — self-hosted Hub Ed25519 public key registration (per-IP rate-limited, no PoW)
- `POST /v1/apns/send` — Ed25519-signed push dispatch (per-IP, per-`hub_id`, per-`device_token` rate limits + `invalid_token > 30%` circuit breaker)
