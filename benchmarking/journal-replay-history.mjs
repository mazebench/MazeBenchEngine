import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { verifyJournal } from './storage/journal.mjs';
import { readCheckpointJson } from './v1/checkpoint-json.mjs';
import { safeOpenFile, safeReadFile } from './v1/safe-files.mjs';

const cache = new Map();
const maxEntryBytes = 32 * 1024 * 1024;
const verificationError = () => new Error('Replay journal verification failed.');

// Read the authenticated state log without materializing its undo history.
export async function readJournalReplayHistory(directory) {
  const head = verifyJournal(directory);
  const folder = `journal/${head.generation}`;
  const prior = cache.get(directory);
  const extending = prior?.generation === head.generation && prior.bytes <= head.bytes && prior.revision <= head.revision;
  if (extending && prior.revision === head.revision && prior.tip === head.tip) return prior.history;

  const source = extending ? prior.history : await readCheckpointJson(directory, `${folder}/base-state.json`);
  const history = { actions: source.actions.slice(), actionCount: source.actionCount, createdAt: source.createdAt };
  await scanReplayEntries(directory, extending ? prior : null, head, entry => {
    const {set = {}, arrays = {}} = entry.state;
    if (Object.hasOwn(set, 'actions')) history.actions = set.actions;
    if (Object.hasOwn(set, 'actionCount')) history.actionCount = set.actionCount;
    if (Object.hasOwn(set, 'createdAt')) history.createdAt = set.createdAt;
    const change = arrays.actions;
    if (change) {
      if (!Number.isSafeInteger(change.keep) || change.keep < 0 || change.keep > history.actions.length) throw verificationError();
      history.actions.length = change.keep;
      for (const action of change.append) history.actions.push(action);
    }
  });
  if (history.actions.length !== history.actionCount) throw verificationError();
  cache.delete(directory);
  cache.set(directory, { generation:head.generation, bytes:head.bytes, revision:head.revision, tip:head.tip, history });
  if (cache.size > 8) cache.delete(cache.keys().next().value);
  return history;
}

// Both endpoints must be authenticated, either by the signed head or by a
// previous scan ending at that head. Never read an uncommitted writer tail.
export async function scanReplayEntries(directory, prior, head, consume) {
  let {bytes = 0, revision = 0, tip = null} = prior || {};
  if (bytes < head.bytes) {
    const key = safeReadFile(directory, 'sandbox-state/integrity-key', null);
    const fd = safeOpenFile(directory, `journal/${head.generation}/entries.jsonl`);
    const input = createReadStream(null, {fd, start:bytes, end:head.bytes - 1, highWaterMark:512 * 1024});
    let pending = Buffer.alloc(0);
    try {
      for await (const chunk of input) {
        const buffer = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        let start = 0, end;
        while ((end = buffer.indexOf(10, start)) !== -1) {
          if (end - start > maxEntryBytes) throw verificationError();
          const line = buffer.subarray(start, end);
          const entry = JSON.parse(line.toString());
          // JournalWriter appends hmac as the last field. Hash its original
          // serialized body directly to avoid re-encoding gigabytes of boards.
          const suffix = ',"hmac":"' + entry.hmac + '"}';
          if (!/^[0-9a-f]{64}$/.test(entry.hmac) || line.subarray(-suffix.length).toString() !== suffix) throw verificationError();
          const expected = createHmac('sha256', key).update(line.subarray(0, -suffix.length)).update('}').digest();
          if (entry.generation !== head.generation || entry.revision !== ++revision || entry.previous !== tip ||
              !timingSafeEqual(Buffer.from(entry.hmac, 'hex'), expected)) throw verificationError();
          consume(entry, bytes);
          bytes += line.length + 1;
          tip = entry.hmac;
          start = end + 1;
        }
        pending = buffer.subarray(start);
        if (pending.length > maxEntryBytes) throw verificationError();
      }
      if (pending.length) throw verificationError();
    } finally { input.destroy(); }
  }
  if (bytes !== head.bytes || tip !== head.tip || revision !== head.revision) throw verificationError();
}
