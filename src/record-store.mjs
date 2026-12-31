import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { keepText, updateTextFile } from 'copilot-extension-utils/files/atomic';
import { canonicalHome, fileName, MAX_RECORD_BYTES, readBoundedJson, recordsDir, requireCanonical, validateRecord } from './protocol.mjs';
import { sharingError, withWriteLock } from './write-lock.mjs';

async function prepare(home, sessionId) {
  // Walk outward from the trusted profile, not through redirected child directories.
  await mkdir(home, { recursive: true, mode: 0o700 });
  home = await canonicalHome(home);
  await requireCanonical(home);
  let current = home;
  for (const segment of ['statusline', 'copilot-status-line', 'data', 'v1', `session-${sessionId}`]) {
    current = join(current, segment);
    await mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    await requireCanonical(current);
  }
  return { home, directory: recordsDir(home, sessionId) };
}

async function absent(path) {
  try { await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
  return false;
}

async function readPlain(path, sessionId, provider) {
  let record;
  try { record = await readBoundedJson(path); }
  catch (error) {
    if (!['ENOENT', 'ERR_ENCODING_INVALID_ENCODED_DATA'].includes(error.code)
      && !(error instanceof RangeError || error instanceof SyntaxError)) throw error;
    return null;
  }
  if (record?.ownership) throw new Error('Record mode does not match its slot.');
  try { return validateRecord(record, sessionId, provider); }
  catch { return null; }
}

async function updatePlain(path, change, sessionId, provider) {
  const before = await readPlain(path, sessionId, provider);
  const { record, outcome } = change(before);
  if (record === before) return outcome;
  const bytes = encode(record, sessionId, provider);
  if (Buffer.byteLength(bytes) > MAX_RECORD_BYTES) throw new RangeError('Status value exceeds the byte limit.');
  const stage = `${path}.${randomUUID()}.tmp`;
  await writeFile(stage, bytes, { flag: 'wx', mode: 0o600 });
  try { await rename(stage, path); }
  catch (error) { throw Object.assign(new Error('Status replacement failed.', { cause: error }), { code: error.code, temporaryPath: stage }); }
  return outcome;
}

function encode(record, sessionId, provider) {
  validateRecord(record, sessionId, provider);
  if (record.ownership) {
    const largest = Number.MAX_SAFE_INTEGER;
    const largestRecord = { ...record, ownership: { issued: largest, visible: largest } };
    if (Buffer.byteLength(`${JSON.stringify(largestRecord)}\n`) > MAX_RECORD_BYTES) {
      throw new RangeError('Status value exceeds the limit reserved for owner-aware records.');
    }
  }
  return `${JSON.stringify(record)}\n`;
}

export function createRecordStore(home, { sessionId, provider }, owned) {
  let preparing;
  return async change => {
    preparing ??= prepare(home, sessionId).catch(error => { preparing = undefined; throw error; });
    let prepared = await preparing;
    try { await requireCanonical(prepared.directory); }
    catch (error) {
      if (owned || error.code !== 'ENOENT') throw error;
      preparing = prepare(prepared.home, sessionId).catch(failure => { preparing = undefined; throw failure; });
      prepared = await preparing;
    }
    const { directory } = prepared;
    const path = join(directory, fileName(provider, owned));
    const other = join(directory, fileName(provider, !owned));
    const lockPath = join(directory, `.${provider}.lock`);
    const guarded = (lock, work, options) => withWriteLock(lock, async () => {
      if (!await absent(other)) throw new Error(owned ? 'This slot belongs to a plain publisher.' : 'This slot belongs to an owner-aware publisher.');
      return work();
    }, options);
    for (const wait of [0, 25, 75]) {
      if (wait) await delay(wait);
      let outcome;
      try {
        if (!owned) return await guarded(lockPath, () => updatePlain(path, change, sessionId, provider));
        await updateTextFile(path, text => {
          const before = text === null ? null : validateRecord(JSON.parse(text.replace(/^\ufeff/, '')), sessionId, provider);
          const next = change(before);
          outcome = next.outcome;
          return next.record === before ? keepText : encode(next.record, sessionId, provider);
        }, { lockPath, maxBytes: MAX_RECORD_BYTES, guard: guarded });
        return outcome;
      } catch (error) {
        if (error.fileCommitted || !error.temporaryPath || !sharingError(error) || wait === 75) throw error;
        try {
          await unlink(error.temporaryPath);
        } catch (cleanup) {
          if (cleanup.code !== 'ENOENT') throw new AggregateError([error, cleanup], 'Status write and retry cleanup failed.');
        }
      }
    }
  };
}
