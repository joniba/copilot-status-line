#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { doctor, install, rollback } from '../src/install.mjs';

try {
  const { values } = parseArgs({
    options: {
      install: { type: 'boolean' },
      update: { type: 'boolean' },
      stage: { type: 'boolean' },
      doctor: { type: 'boolean' },
      rollback: { type: 'boolean' },
      'replace-command': { type: 'string' },
      'copilot-home': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const maintenance = values.doctor || values.rollback;
  const expectedCommand = values['replace-command'];
  const home = values['copilot-home'];
  if ((values.doctor && values.rollback) || ((values.install || values.update || values.stage || expectedCommand !== undefined) && maintenance)
    || (values.stage && (values.install || expectedCommand !== undefined))
    || (expectedCommand !== undefined && (!(values.install || values.update) || !expectedCommand.trim()))) {
    throw new Error('Choose one operation. A replacement requires --install or --update and the exact existing command.');
  }
  if (values.help || !(values.install || values.update || values.stage || maintenance)) {
    console.log('Usage: copilot-status-line --install | --update | --stage | --doctor | --rollback [--copilot-home ABSOLUTE_PATH]');
    console.log('A fresh setup defaults to 60 seconds. Replacing an existing command requires --replace-command.');
  } else if (values.doctor) {
    const { directory, active } = await doctor({ home });
    console.log(`Verified ${directory}. Command is ${active ? 'configured' : 'staged but not configured'} in saved settings.`);
  } else if (values.rollback) {
    await rollback({ home });
    console.log('Restored the previous saved command; contributor mode is unchanged.');
  } else {
    const directory = await install({ home, update: values.update, stage: values.stage, expectedCommand });
    console.log(`Status line ${values.stage ? 'staged' : 'installed'} at ${directory}`);
  }
} catch (error) {
  console.error(`copilot-status-line: ${error.message}`);
  if (error.cause) console.error(error.cause.message);
  process.exitCode = 1;
}
