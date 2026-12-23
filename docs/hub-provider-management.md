# Hub Provider — implementation slice, not a published release

`daemon_provider_snapshot` now has network-scoped `hub_read`, `hub_put` and
`hub_bind` actions. `hub_read` uses `id=hub` plus `network_id`; `hub_put` uses
`id=provider.id`, CAS `revision`, and the configuration in `provider`;
`hub_bind` uses the source `id`/`revision` and
`provider={daemon_node_id,daemon_revision,confirm:true}`. Existing daemon actions
keep their wire contract. This shares the transport, not the ownership scope.
The catalog contains redacted metadata. Credentials remain in the Hub vault.

## New-user guide

In the client's first step, choose a saved provider and model or a preset.
To add a provider, open **Provider management**. To save or rotate a vault
credential, open **Key vault**. Return to the guide to reload the catalog.
Users without a key can start with a template and assign the task to an agent.

The guide opts in to `hub_read` with `provider.include_guided_setup=true`.
For network owners and human Hub admins, `guided_setup_provider_ids` lists
eligible enabled providers. Use only entries with `credential_present=true`.
Older Hubs omit the field. The guide can then fill in an endpoint and model,
but the user must verify the host and supply their own key for a direct call.

On explicit generation, the client sends `POST /api/providers/:id/guided-setup?network_id=…`
with `kind` (plan or draft), `revision`, `model`, `language` and `goal`.
Drafts also include `steps` and `previous`. The Hub rechecks access, model and
revision, resolves the primary endpoint and loads the credential at request
time. It sends only the guide data to the provider and returns visible text.
No node is created or rebound. Writing a task remains a separate user action.

The request uses the same exact host allowlist, public-address pinning and
HTTPS checks as provider tests. The [MiniMax China endpoint](https://platform.minimaxi.com/docs/api-reference/text-anthropic-api)
uses `api.minimax.cn`. Custom hosts outside the allowlist cannot use the vault
for generation. Stale revisions or revoked access require reselection.

This uses the current Hub process, proxy and vault. There is no database
migration or extra environment variable. For rollback, restore the previous
Hub package. Clients that see no support flag keep offering presets and
templates. Run the isolated provider engineering HTTP suite to verify all
three protocols with a simulated upstream.

## Catalog permissions

- `read`: any authenticated network member reads redacted current-network
  metadata, configured models, protocol and revision. Node tokens are refused.
- `put`: the network owner supplies `revision` and `provider` containing id,
  label, enabled, protocol, HTTP/HTTPS baseUrl, models and optionally key. Revision0
  creates. Later revisions require CAS. A missing key preserves an existing key
  only when endpoint and protocol are unchanged. No secret is echoed.
- `bind`: owner/admin explicitly confirms an id + source revision, one daemon
  identity and the daemon catalog revision. The response queues encrypted work;
  it is not proof of synchronization. Read the returned request_id using the
  existing `daemon_provider_snapshot` read tool and verify the exact receipt.

The key uses the existing AES-GCM network vault with an opaque network/id-scoped
reference. SQLite saves catalog revision and ciphertext atomically. The existing
short-lived daemon write queue delivers a selected profile over the configured HTTP/HTTPS Hub connection,
never through a command-line argument. The daemon's pinned CLI writes its private
store and returns redacted metadata. Other daemon profiles remain present.

The first adapter is Codex TUI with OpenAI Responses: configured profiles are
managed as `hub_<opaque-id>` / `hub_key`. Chat Completions and Anthropic metadata
can be saved but dispatch is refused until the corresponding adapter lands.
No conversion to Responses, model access test, ChatGPT account copying, automatic
node restart or background distribution is performed. After distribution, use
the existing Daemon Provider selection/apply flow explicitly for an owned node.

## Transport advice (#1045, source change; not yet released)

HTTPS is recommended, not mandatory. Explicit HTTP Hub and Provider API URLs are
accepted with a visible client advisory: keys, account-related messages and model
requests can travel unencrypted. Use HTTP only on a trusted network; storage in
the AES-GCM vault does not encrypt HTTP traffic. No automatic address conversion,
TLS downgrade, save, dispatch or node switch is introduced. Existing explicit
confirmation, scope/role/CAS checks, redaction and no-redirect secret writes remain.
Non-HTTP schemes and embedded URL credentials remain refused. This does not
relax vendor probe target policy or the official HTTPS OAuth verification URL.
Client, Hub, CLI and daemon runtime need the matching implementation before HTTP
endpoints can be saved, dispatched and read back across the whole chain; old
versions may reject them. Do not recommend an unpublished version as available.

Editing, rotating or disabling a source cancels still-pending queued bindings.
This cannot recall a recipient which already fetched the request or remove
installed copies. Revoke a compromised key at its actual provider, then rotate
and explicitly redistribute. Bindings record source revision and target;
installed configurations are not represented as live continuously inherited
references. Full runtime adapters and continuous inheritance remain follow-ups
on #907; this slice does not complete the whole requirement.

## OpenCode V2 routing

When applying a Hub profile to an OpenCode V2 node, the node uses the primary
protocol. One application selects one adapter. Switching protocols requires a
new application. Verify the selected model with a short request on that node.

| Hub protocol | OpenCode adapter below @opencode/ai/providers/ | Example path at the gateway |
| --- | --- | --- |
| OpenAI Chat Completions | openai-compatible | /v1/chat/completions |
| OpenAI Responses | openai/responses | /v1/responses |
| Anthropic Messages | anthropic | /v1/messages |

For OpenAI, include the gateway's version prefix in the Hub base URL when
required. For Anthropic, both a service root and a root ending in /v1 work.
The node adds the version segment once when applying the Hub profile. Custom
OpenCode files use the literal base URL. For a custom Messages gateway, include
the version segment if the service requires it.

After updating the node, apply any older Hub Messages profile with a missing
version segment again and restart the affected node when prompted. For older
Responses profiles, the launcher maps openai-compatible/responses to the native
adapter in memory at the next start. The standalone OpenCode 2.0.22 binary can
load the native adapter directly. Startup leaves the stored profile unchanged.

## Operations / six recovery coordinates

1. **Startup:** no new service. The checked-in Hub launcher authority is
   `deploy/hub/` (including `hub-provider906.sh` and its README); Daemon startup
   remains `deploy/daemon/` and `docs-site/docs/deploy/daemon.md`.
2. **Topology:** no new port, reverse proxy or tunnel. Existing /mcp uses the
   deployment's authenticated routing. HTTPS is recommended; explicitly configured
   HTTP is allowed with the plaintext-risk advisory above, not called encrypted.
3. **Secrets:** supply `ANET_HUB_SECRET_VAULT_KEY` from the deployment's secret
   source described in `deploy/hub/README.md`, not Git. Provider keys are owner
   input. No clone or anonymous fixture supplies production credentials.
4. **Upgrade and proof:** only main-built exact-SHA releases may be deployed.
   Inspect actual process/package version, call the real tool, then verify a
   chosen daemon's exact source revision and its catalog receipt. This branch
   creates TEST-ONLY evidence, not a supported published-version claim.
5. **Rollback:** retain the prior software pair and SQLite data backup using
   the existing Hub deployment procedure. Tables are additive; older software
   will not serve this feature. Do not delete catalog/vault data as a rollback
   shortcut. Already distributed keys are not revoked by software rollback.
   Older strict readers may reject newly stored HTTP endpoints; retain the data
   and use compatible software or explicitly replace that endpoint, not erase it.
6. **Data:** encrypted backups must include SQLite catalog, bindings, vault
   ciphertext and its separately protected master key. Each daemon's private
   Provider state requires its own identity-matched encrypted backup. Git
   reconstructs schema/software, not these secrets or data. Backup retention
   and restoration follow the existing deployment authority; no new backup
   service or full empty-machine recovery exercise is claimed here.

Core evidence: `tests/test907-hub-provider/`,
`docs/tests/report-test907-hub-provider.txt`. These use isolated synthetic
credentials/database and the real handlers/CLI, not production inference.

## Saved Hub key references (#1020, implementation continuation)

`hub_put` accepts `provider.secretKeyRef` instead of `provider.key`. The reference
is an existing current-network vault name (`[A-Z][A-Z0-9_]{0,63}`), not an identity
token or a secret value. Supplying both fields or a missing name is refused.
Owner-only saving and explicit per-Daemon distribution are unchanged.

New clients opt into reference metadata with
`hub_read` / `provider={include_secret_refs:true}`. The receipt adds
`secret_reference_supported:true` and each Provider's `secret_key_ref` name,
never its value. Old readers receive the original metadata shape. A client must
not treat an older Hub's successful catalog read as support for reference writes;
Hub `0.9.0-preview.125` is the required release target, not yet a published claim.

Selecting a different reference updates the stored reference atomically with
the configuration revision. Entering a new plaintext key instead detaches to
the Provider's private vault name; it never overwrites a separately named key.
Rotating a named key changes what a **future confirmed bind** reads. It does not
automatically rotate installed Daemons, cancel already fetched writes, apply to
nodes, or revoke a vendor key. Explicitly redistribute as needed.

No new service, port, environment variable or database migration is introduced.
Startup/routing/master-key/backup sources remain the six coordinates above.
Software rollback keeps vault and catalog data; previous Hub catalog/bind code
can read stored references but cannot author this new input. Restore encrypted
database and master key together through the existing backup procedure. The
isolated core fixture checks exact synthetic key bytes in the Daemon's local
application callback, without network inference or production changes.

For the dependent native node-apply proof, run the existing
`tests/test906-daemon-provider-management/Dockerfile.native` image with
`TEST1020_HUB_REFERENCE_CORE=1`, `--network none` and
`--add-host chatgpt.com:127.0.0.1`. It checks the named-key reference through a
confirmed Daemon bind, explicit node apply and same-thread real Codex resume
against container-local synthetic HTTPS endpoints. The default fixture still
runs its full account lifecycle assertions. Neither mode validates vendor
entitlements or production accounts; see `docs/tests/report-test1020-hub-provider-ref.txt`.

## Checking the route from a daemon (ANet 6363, unreleased)

The existing `POST /api/providers/:id/test` runs on the Hub. Its verification
state belongs to the Hub. A separate, explicit `POST /api/providers/:id/daemon-test`
takes only `daemon_node_id`, `revision` and `protocol` in the request body.
It requires a human owner or admin in the selected network and a visible,
credentialed host supervisor. Neither a model nor an arbitrary URL can be supplied.

The Hub resolves the saved protocol to an approved HTTPS origin without doing
a DNS lookup, fetching a key or changing verification. A fresh daemon with an
active node event stream must report `provider_reachability_v1`. The existing
`probe_provider` event carries only an opaque request ID. The matching daemon
claims it once through `get_probe_request`. Its local resolver and TLS client
check the origin with a single keyless HEAD request to the root, no redirects.
The daemon returns only a bounded status, elapsed milliseconds and optional HTTP
code through `ack_probe_request`. Receipt of HTTP 401 or 403 is useful network
evidence. It provides no verdict on credentials, model access or billing.
Runtime-specific proxies, paths and custom endpoints outside the approved list
remain out of scope.

`ok: true` on the REST response means the selected daemon reported an observation
for the current configuration. Check `status` and `http_status` for the outcome.
Offline, unsupported, busy, unanswered and stale requests have distinct errors.
An isolated timeout or a missing daemon reply does not establish a provider outage.

The six operating procedures above still apply. No additional service, port,
credential, environment variable or database table is required. Use an exact
main release of the Hub first, then upgrade the target daemons and client.
On a fresh host use the existing registration and credential recovery process.
Check the daemon capability in the supervisor list, test one saved configuration,
and verify the returned source, IDs, protocol and revision. Rolling any component
back leaves the Hub test available. Outstanding requests are in memory for at most
12 seconds and are lost on Hub restart. A disconnected daemon cannot receive a test.
See `docs/tests/report-test6363.txt` for the isolated checks.
