import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { copilotHome, fileName, recordsDir, validateRecord } from './protocol.mjs';

export function createPublisher({ home, sessionId, provider, section = 'details' }) {
  const base = { version: 1, sessionId, provider, section };
  validateRecord({ ...base, text: null, expiresAt: null }, sessionId, provider);
  const directory = recordsDir(copilotHome(home), sessionId);
  const target = join(directory, fileName(provider));
  let pending = Promise.resolve();
  let last;

  function write(text, expiresAt) {
    const record = validateRecord({ ...base, text, expiresAt }, sessionId, provider);
    const encoded = `${JSON.stringify(record)}\n`;
    const operation = pending.then(async () => {
      if (encoded === last) return;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, `.${randomUUID()}.tmp`);
      await writeFile(temporary, encoded, { flag: 'wx', mode: 0o600 });
      await rename(temporary, target);
      last = encoded;
    });
    pending = operation.catch(() => {});
    return operation;
  }

  return {
    publish(text, { expiresAt = null } = {}) {
      if (text === null) throw new TypeError('Use clear() to clear a section.');
      return write(text, expiresAt);
    },
    clear: () => write(null, null),
  };
}
