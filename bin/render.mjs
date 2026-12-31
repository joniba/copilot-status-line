#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { deadlineMs, render } from '../src/render.mjs';

const maxInput = 1_048_576;
try {
  const { values } = parseArgs({ options: {
    'copilot-home': { type: 'string' },
    activation: { type: 'string' },
  } });
  const started = performance.now();
  const inputLimit = setTimeout(() => {
    process.stdin.destroy(Object.assign(new Error('Status input deadline reached.'), { code: 'ERR_STATUS_INPUT_DEADLINE' }));
  }, deadlineMs);
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > maxInput) throw new Error('Status-line input exceeded its size limit.');
      chunks.push(chunk);
    }
  } finally { clearTimeout(inputLimit); }
  const status = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const report = code => process.stderr.write(`copilot-status-line: ${code}\n`);
  const { line, timedOut } = await render(status, { home: values['copilot-home'], timeout: deadlineMs - (performance.now() - started), report });
  if (line) await new Promise((resolve, reject) => {
    process.stdout.write(`${line}\n`, error => error ? reject(error) : resolve());
  });
  // The host waits for exit, not just output, and a stalled filesystem operation may still be pending.
  if (timedOut) process.exit(0);
} catch (error) {
  const reason = error.code === 'ERR_STATUS_INPUT_DEADLINE' ? 'input-deadline' : 'render-failed';
  process.stderr.write(`copilot-status-line: ${reason}\n`);
  process.exitCode = 1;
}
