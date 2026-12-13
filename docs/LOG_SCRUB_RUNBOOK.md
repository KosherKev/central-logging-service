# Runbook: scrubbing credentials from already-stored logs

Context: before ingestion-time redaction (`src/utils/redact.js`), clients on
`@bevingh/telemetry` 0.2.0 and the old `client/log-shipper.js` 1.x shipped raw
`Authorization`/`Cookie` headers, request bodies (passwords) and response bodies
(access/refresh tokens), and the collector stored them as-is. This runbook
cleans what is already in MongoDB. **Nothing here has been run.** Kevin runs it.

## First: how much is left?

`logs` has a TTL index on `timestamp` (`HOT_STORAGE_DAYS`, default 7). Raw
entries from the leaky period age out on their own within ~7 days of the last
stale-client write. Scrub only if that wait is not acceptable, or if
`HOT_STORAGE_DAYS` was raised in production. Also check backups/snapshots of the
Atlas cluster: they keep the old data until they expire.

Tokens that were stored are compromised regardless of scrubbing; rotating
secrets/sessions is a separate decision (not covered here).

## Script

`scripts/scrub-logs.js` — re-applies the ingestion redaction rules to stored
documents and updates only documents that would change.

- Dry run by default. Writes only with `--apply --confirm-i-have-a-backup`.
- Output is counts only (scanned / needing scrub / updated). It never prints
  log contents, headers, ids or values. Errors print the message only.
- Requires a date range and either `--service <name>` or `--all-services`.
- `--unset-bodies` removes request/response bodies instead of redacting inside
  them (use for a service whose bodies you do not trust).
- Fields touched: `path`, `request`, `response`, `metadata`, `error`.

## Steps

1. Take a backup/snapshot of the cluster (Atlas) or export the affected range.
2. Dry run, one service at a time, with a bounded range:
   ```bash
   MONGODB_URI='<prod uri>' node scripts/scrub-logs.js --service academicx --from 2026-09-01 --to 2026-09-26
   ```
   Read the counts: `Needing scrub` should be plausible against the leak window.
3. Apply:
   ```bash
   MONGODB_URI='<prod uri>' node scripts/scrub-logs.js --service academicx --from 2026-09-01 --to 2026-09-26 --apply --confirm-i-have-a-backup
   ```
4. Re-run the dry run: `Needing scrub` should be `0`.
5. Repeat per service (`pharma`, others). `--all-services` covers the lot.

The `service` value is the `service` field on the log (what clients send as
`appId`/serviceName). `--to` is exclusive.

## Limits

- Redaction is key- and pattern-based (credential-named keys, credential
  headers, sensitive URL params, JWT-shaped strings, `Bearer`/`Basic` tokens).
  A secret under an innocuous key name (e.g. `data.x = "hunter2"`) is not
  detected. For services where that is a risk use `--unset-bodies`, or delete
  the range yourself.
- Deleting is deliberately not offered here.
