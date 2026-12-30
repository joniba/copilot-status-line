#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { install } from '../src/install.mjs';

try {
  const { values } = parseArgs({
    options: {
      install: { type: 'boolean' },
      update: { type: 'boolean' },
      'copilot-home': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !(values.install || values.update)) {
    console.log('Usage: copilot-status-line --install | --update [--copilot-home ABSOLUTE_PATH]');
    console.log('Other commands are never replaced. A fresh setup defaults to 60 seconds.');
  } else {
    const directory = await install({ home: values['copilot-home'], update: values.update });
    console.log(`Status line installed at ${directory}`);
  }
} catch (error) {
  console.error(`copilot-status-line: ${error.message}`);
  if (error.cause) console.error(error.cause.message);
  process.exitCode = 1;
}
