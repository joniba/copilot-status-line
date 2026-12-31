import { mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { keepText, updateTextFile } from 'copilot-extension-utils/files/atomic';
import { fileName, MAX_RECORD_BYTES, recordsDir, requireCanonical, validateRecord } from './protocol.mjs';
import { sharingError, withWriteLock } from './write-lock.mjs';

const guard = process.platform === 'win32' ? withWriteLock : (_lock, work) => work();

async function prepare(home, sessionId) {
  const directory = recordsDir(home, sessionId);
  // Walk outward from the trusted profile, not through redirected child directories.
  await mkdir(home, { recursive: true, mode: 0o700 });
  await requireCanonical(home);
  let current = home;
  for (const segment of ['statusline', 'copilot-status-line', 'data', 'v1', `session-${sessionId}`]) {
    current = join(current, segment);
    await mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    await requireCanonical(current);
  }
  return directory;
}

export function createRecordStore(home, { sessionId, provider }) {
  let preparing;
  return async change => {
    preparing ??= prepare(home, sessionId).catch(error => { preparing = undefined; throw error; });
    const directory = await preparing;
    const path = join(directory, fileName(provider));
    await requireCanonical(directory);
    for (const wait of [0, 25, 75]) {
      if (wait) await delay(wait);
      let outcome;
      try {
        await updateTextFile(path, text => {
          const before = text === null ? null : validateRecord(JSON.parse(text.replace(/^\ufeff/, '')), sessionId, provider);
          const next = change(before);
          outcome = next.outcome;
          return next.record === before ? keepText : `${JSON.stringify(validateRecord(next.record, sessionId, provider))}\n`;
        }, { guard, maxBytes: MAX_RECORD_BYTES });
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
