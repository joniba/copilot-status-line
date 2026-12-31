#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { doctor, install, rollback } from '../src/install.mjs';

async function expectedCommandFromInput() {
  if (process.stdin.isTTY) throw new Error('Pipe the existing command as a JSON string on standard input.');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 65536) throw new Error('The previous command exceeded the input limit.');
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new Error('The previous command must be a JSON string on standard input.');
  }
  if (typeof value !== 'string' || !value.trim()) throw new Error('The previous command must be a nonempty JSON string.');
  return value;
}

try {
  const { values } = parseArgs({
    options: {
      install: { type: 'boolean' },
      update: { type: 'boolean' },
      stage: { type: 'boolean' },
      doctor: { type: 'boolean' },
      rollback: { type: 'boolean' },
      'replace-command': { type: 'boolean' },
      'profile-closed': { type: 'boolean' },
      'copilot-home': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const maintenance = values.doctor || values.rollback;
  const replaceCommand = values['replace-command'];
  const profileClosed = values['profile-closed'];
  const home = values['copilot-home'];
  if ((values.doctor && values.rollback) || ((values.install || values.update || values.stage || replaceCommand) && maintenance)
    || (values.stage && (values.install || replaceCommand))
    || (replaceCommand && (!(values.install || values.update) || !profileClosed))) {
    throw new Error('Choose one operation. Replacement requires --install or --update, --profile-closed, and the previous command on standard input.');
  }
  if (values.help || !(values.install || values.update || values.stage || maintenance)) {
    console.log('Usage: copilot-status-line --install | --update | --stage | --doctor | --rollback [--copilot-home ABSOLUTE_PATH]');
    console.log('A fresh setup defaults to 60 seconds. For --replace-command, pass the previous command as JSON on standard input.');
  } else if (values.doctor) {
    const { directory, active } = await doctor({ home });
    console.log(`Verified ${directory}. Command is ${active ? 'configured' : 'staged but not configured'} in saved settings.`);
  } else if (values.rollback) {
    await rollback({ home, profileClosed });
    console.log('Restored the previous saved command; contributor mode is unchanged.');
  } else {
    const expectedCommand = replaceCommand ? await expectedCommandFromInput() : undefined;
    const directory = await install({ home, update: values.update, stage: values.stage, expectedCommand, profileClosed });
    console.log(`Status line ${values.stage ? 'staged' : 'installed'} at ${directory}`);
  }
} catch (error) {
  console.error(`copilot-status-line: ${error.message}`);
  if (error.cause) console.error(error.cause.message);
  process.exitCode = 1;
}
