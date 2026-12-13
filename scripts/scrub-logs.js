#!/usr/bin/env node
/**
 * Scrub credentials out of ALREADY-STORED logs (written before ingestion-time
 * redaction existed). Run by Kevin, by hand — see docs/LOG_SCRUB_RUNBOOK.md.
 *
 * - DRY RUN by default: reads, counts, writes nothing.
 * - Writes only with BOTH --apply and --confirm-i-have-a-backup.
 * - Prints COUNTS ONLY. Never prints log contents, headers, ids or values.
 * - Re-applies the same rules as ingestion (src/utils/redact.js) to each
 *   matching document and updates only documents that would change.
 *
 * Usage:
 *   MONGODB_URI=... node scripts/scrub-logs.js --service academicx --from 2026-09-01 --to 2026-09-25
 *   ... add --apply --confirm-i-have-a-backup to actually write
 *   ... add --unset-bodies to remove request/response bodies instead of redacting inside them
 *   ... --all-services is required if --service is omitted
 */
const { redactLogEntry } = require('../src/utils/redact');

const FIELDS = ['path', 'request', 'response', 'metadata', 'error'];

function parseArgs(argv) {
  const args = { apply: false, confirm: false, unsetBodies: false, allServices: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') args.apply = true;
    else if (a === '--confirm-i-have-a-backup') args.confirm = true;
    else if (a === '--unset-bodies') args.unsetBodies = true;
    else if (a === '--all-services') args.allServices = true;
    else if (a === '--service') args.service = argv[++i];
    else if (a === '--from') args.from = argv[++i];
    else if (a === '--to') args.to = argv[++i];
    else if (a === '--batch') args.batch = parseInt(argv[++i], 10);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

function validate(args) {
  if (!args.service && !args.allServices) throw new Error('Give --service <name> (the logs "service" field / appId) or --all-services.');
  if (!args.from || !args.to) throw new Error('Give a date range: --from <ISO date> --to <ISO date>.');
  const from = new Date(args.from);
  const to = new Date(args.to);
  if (isNaN(from) || isNaN(to) || from >= to) throw new Error('--from/--to must be valid dates with from < to.');
  if (args.apply && !args.confirm) throw new Error('--apply also needs --confirm-i-have-a-backup.');
  return { from, to };
}

/** Pure: returns the $set that would scrub this stored document, or null if it is already clean. */
function scrubPatch(doc, { unsetBodies = false } = {}) {
  const input = {};
  for (const f of FIELDS) if (doc[f] !== undefined) input[f] = doc[f];
  const redacted = redactLogEntry(input, { dropBodies: unsetBodies });
  const set = {};
  for (const f of FIELDS) {
    if (input[f] === undefined) continue;
    if (JSON.stringify(redacted[f]) !== JSON.stringify(input[f])) set[f] = redacted[f];
  }
  return Object.keys(set).length ? set : null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { from, to } = validate(args);
  const mongoose = require('mongoose');
  const Log = require('../src/models/Log');
  const config = require('../src/config');

  const query = { timestamp: { $gte: from, $lt: to } };
  if (args.service) query.service = args.service;

  console.log(`Mode: ${args.apply ? 'APPLY (writes)' : 'DRY RUN (no writes)'}${args.unsetBodies ? ', unset bodies' : ', redact in place'}`);
  console.log(`Filter: service=${args.service || '(all)'} timestamp ${from.toISOString()} .. ${to.toISOString()}`);

  await mongoose.connect(config.mongodb.uri, config.mongodb.options);
  const batchSize = args.batch > 0 ? args.batch : 500;
  let scanned = 0;
  let needScrub = 0;
  let updated = 0;
  let ops = [];

  const flush = async () => {
    if (!ops.length) return;
    const res = await Log.collection.bulkWrite(ops, { ordered: false });
    updated += res.modifiedCount || 0;
    ops = [];
  };

  const cursor = Log.collection.find(query, { projection: Object.fromEntries(FIELDS.map((f) => [f, 1])) });
  for await (const doc of cursor) {
    scanned++;
    const set = scrubPatch(doc, { unsetBodies: args.unsetBodies });
    if (!set) continue;
    needScrub++;
    if (args.apply) {
      ops.push({ updateOne: { filter: { _id: doc._id }, update: { $set: set } } });
      if (ops.length >= batchSize) await flush();
    }
  }
  if (args.apply) await flush();

  console.log(`Scanned: ${scanned}`);
  console.log(`Needing scrub: ${needScrub}`);
  console.log(args.apply ? `Updated: ${updated}` : 'Updated: 0 (dry run; re-run with --apply --confirm-i-have-a-backup to write)');
  await mongoose.connection.close();
}

if (require.main === module) {
  main().catch((err) => {
    console.error('scrub-logs failed:', err.message); // message only; never document contents
    process.exit(1);
  });
}

module.exports = { parseArgs, validate, scrubPatch };
