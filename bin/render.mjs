#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { render } from '../src/render.mjs';

const maxInput = 1_048_576;
try {
  const { values } = parseArgs({ options: { 'copilot-home': { type: 'string' } } });
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > maxInput) throw new Error('Status-line input exceeded its size limit.');
    chunks.push(chunk);
  }
  const status = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const report = code => process.stderr.write(`copilot-status-line: ${code}\n`);
  const { line, timedOut } = await render(status, { home: values['copilot-home'], report });
  if (line) await new Promise((resolve, reject) => {
    process.stdout.write(`${line}\n`, error => error ? reject(error) : resolve());
  });
  // The host waits for exit, not just output, and a stalled filesystem operation may still be pending.
  if (timedOut) process.exit(0);
} catch {
  process.stderr.write('copilot-status-line: render-failed\n');
  process.exitCode = 1;
}
