---
pageClass: core-guide
description: Export a network, preview the import on a destination Hub and verify records and permissions.
---

# Migrate Hub data

Hub 0.9.23 introduced logical transfers of requirements, organization data and other records between existing networks. Test in an empty network first. Keep separate database and file backups for full server recovery.

## Check access and scope {#access}

Authenticate as a [user](/en/api/rest) on each Hub. You need the owner or admin role on the network, or Hub administrator access. Network and node credentials return `user_token_required`. Record the source and destination network IDs, back up the destination and pause affected writes during migration.

## Export one network {#export}

Send `POST /api/hub/export` to the source Hub with content type `application/json`. Substitute the source network ID.

```json
{
  "scope": "network",
  "network_id": "SOURCE_ID",
  "include_tasks": true,
  "gzip": true
}
```

Save the binary response as a `.anet-hub.json.gz` file. The default task limit is 10,000. The maximum `max_tasks` is 50,000. Set `include_tasks` to `false` to omit task history. Restrict access to the file because it can contain private conversations and project data.

Only Hub administrators can export with `scope: "hub"`. Each import targets one network. For a bundle containing multiple networks, pass `source_network_id` in the import query.

## Preview and commit {#preview}

1. Send this request to the destination Hub. Replace `TARGET_ID` with the destination network ID. Use the original file bytes as the request body with content type `application/gzip`.
2. Check that `dry_run` is `true`. Review `target_network_id`, `plan.to_import`, `plan.to_skip`, `conflicts` and `warnings`. If counts differ from expectations, check network selection and task limits before proceeding.
3. After testing, repeat the dry run with the actual destination ID. Once approved, change only `dry_run=1` to `dry_run=0` and submit the same file. The import commits in a single transaction.

```http
POST /api/hub/import?network_id=TARGET_ID&mode=merge&dry_run=1
Content-Type: application/gzip
```

::: warning Omitting dry_run commits changes
Use the default `merge` mode for routine transfers. The `replace` mode clears requirements, tasks, rules and other data in the target network first. Investigate conflicts before considering replacement.
:::

## Verify and troubleshoot {#verification}

Compare `imported` and `skipped` counts, inspect a requirement and its comments, and check member access. The bundle does not restore password hashes, login tokens or plaintext secrets. Use `secret_keys_to_refill` to [reconfigure credentials](/en/guide/secrets#scope) on the destination. Run a read-only test task before moving the team over.

<dl class="provider-paths" aria-label="Import errors and next steps">
  <div><dt><code>network_id_required</code></dt><dd>Specify the network ID for this operation</dd></div>
  <div><dt><code>source_network_id_required</code></dt><dd>Select one source from <code>available_networks</code></dd></div>
  <div><dt><code>checksum_mismatch</code></dt><dd>Export again and transfer the complete file without editing it</dd></div>
  <div><dt><code>HTTP 413</code></dt><dd>Both compressed and uncompressed data default to a 50 MiB limit. Reduce the export scope</dd></div>
</dl>

[Find another symptom](/en/troubleshooting#quick-checks)
