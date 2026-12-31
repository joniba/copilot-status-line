import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { withFileLock } from 'copilot-extension-utils/files/lock';

export const sharingError = error => process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES'].includes(error?.code);

function listen(server, address) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

async function withWindowsLock(path, work, { timeoutMs, retryMs }) {
  const key = createHash('sha256').update(path.toLowerCase()).digest('hex');
  const address = `\\\\.\\pipe\\copilot-status-line-write-${key}`;
  const deadline = performance.now() + timeoutMs;
  let server;
  for (;;) {
    server = createServer(socket => socket.destroy());
    try {
      await listen(server, address);
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' && !sharingError(error)) throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw Object.assign(new Error('Status file lock acquisition timed out.'), { code: 'ERR_LOCK_TIMEOUT', cause: error });
      }
      await delay(Math.min(retryMs, remaining));
    }
  }
  const outcome = await Promise.resolve().then(work).then(value => ({ value }), error => ({ error }));
  try {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } catch (error) {
    if ('error' in outcome) throw new AggregateError([outcome.error, error], 'Write and lock release both failed.');
    throw error;
  }
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

export const withWriteLock = (path, work, { timeoutMs = 1000, retryMs = 25 } = {}) =>
  process.platform === 'win32' ? withWindowsLock(path, work, { timeoutMs, retryMs })
    : withFileLock(path, work, { timeoutMs, retryMs });
