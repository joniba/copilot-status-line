import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEdits, modify, parseTree } from 'jsonc-parser';
import { copilotHome, defaults, installDir, readConfig, requireCanonical } from './protocol.mjs';
import { withWriteLock } from './write-lock.mjs';

const source = dirname(dirname(fileURLToPath(import.meta.url)));
const files = ['src/presentation.mjs', 'src/protocol.mjs', 'src/render.mjs', 'bin/render.mjs'];
const receiptName = 'previous-command.json';
const decode = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

function property(node, key) {
  const matches = node.children.filter(child => child.children[0].value === key);
  if (matches.length > 1) throw new Error(`Duplicate setting: ${key}.`);
  return matches[0]?.children[1];
}

function settingsTree(text) {
  const bom = text.startsWith('\ufeff') ? '\ufeff' : '';
  const raw = text.slice(bom.length);
  const errors = [];
  const tree = parseTree(raw, errors, { allowTrailingComma: true });
  if (errors.length || tree?.type !== 'object') throw new Error('Settings must be a valid JSONC object.');
  const group = property(tree, 'statusLine');
  const current = group?.type === 'object' ? property(group, 'command') : undefined;
  return { bom, raw, group, current };
}

export function patchSettings(text, command, { expectedCommand, commandToken = JSON.stringify(command) } = {}) {
  const { bom, raw, group, current } = settingsTree(text);
  if (expectedCommand !== undefined && (current?.type !== 'string' || current.value !== expectedCommand)) {
    throw new Error('The saved status-line command does not match the expected command.');
  }
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: raw.includes('\r\n') ? '\r\n' : '\n' };
  if (!group || group.type === 'null') {
    const config = group ? { command } : { command, refreshInterval: 60 };
    return bom + applyEdits(raw, modify(raw, ['statusLine'], config, { formattingOptions }));
  }
  if (group.type !== 'object') throw new Error('statusLine must be an object or null.');
  if (current && !['null', 'string'].includes(current.type)) throw new Error('Invalid statusLine.command.');
  const type = property(group, 'type');
  if (type && type.type !== 'null' && type.value !== 'command') throw new Error('Invalid statusLine.type.');
  const refresh = property(group, 'refreshInterval');
  if (refresh && refresh.type !== 'null'
    && (!Number.isInteger(refresh.value) || refresh.value < 1 || refresh.value > 2_147_483)) {
    throw new Error('Invalid statusLine.refreshInterval.');
  }
  if (current?.value === command) return text;
  if (expectedCommand === undefined && current?.type === 'string' && current.value.trim()) {
    throw new Error('Another status-line command is configured; it was not replaced.');
  }
  if (current) return bom + raw.slice(0, current.offset) + commandToken + raw.slice(current.offset + current.length);
  return bom + applyEdits(raw, modify(raw, ['statusLine', 'command'], command, { formattingOptions }));
}

export function statusCommand(executable, renderer, home, platform = process.platform) {
  if ([executable, renderer, home].some(value => /[\u0000\r\n"%!$`]/.test(value))) {
    throw new Error('Install paths contain a character expanded by the host or shell.');
  }
  const quote = platform === 'win32' ? value => `"${value}"` : value => `'${value.replaceAll("'", "'\\''")}'`;
  return `${quote(executable)} ${quote(renderer)} --copilot-home ${quote(home)}`;
}

async function snapshot(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error('Installation expected a regular file.');
    return { bytes: await readFile(path), mode: info.mode & 0o777 };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function checkDirectory(path) {
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error('Installation expected a real directory, not a file or link.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function checkedDirectory(home) {
  const directory = installDir(home);
  for (const path of [home, dirname(directory), directory, join(directory, 'bin'), join(directory, 'src')]) {
    await checkDirectory(path);
  }
  return directory;
}

async function replace(path, before, bytes) {
  if (before?.bytes.equals(bytes)) return;
  const stage = `${path}.${randomUUID()}.tmp`;
  await writeFile(stage, bytes, { flag: 'wx', mode: before?.mode ?? 0o600 });
  try {
    const current = await snapshot(path);
    if (Boolean(current) !== Boolean(before) || (current && !current.bytes.equals(before.bytes))) {
      throw new Error('Concurrent change detected; leaving the existing file intact.');
    }
    await rename(stage, path);
  } catch (error) {
    throw new Error(`Installation stopped; staged file retained at ${stage}.`, { cause: error });
  }
}

function installedCommand(executable, directory, home) {
  return statusCommand(executable, join(directory, 'bin', 'render.mjs'), home);
}

function pointsAtRuntime(command, directory) {
  if (typeof command !== 'string') return false;
  const normalize = value => process.platform === 'win32' ? value.replaceAll('/', '\\').toLowerCase() : value;
  return normalize(command).includes(normalize(join(directory, 'bin', 'render.mjs')));
}

function ownsCommand(command, directory, home) {
  if (typeof command !== 'string') return false;
  const suffix = installedCommand('node', directory, home).slice('"node"'.length);
  if (!command.endsWith(suffix)) return false;
  const first = command.slice(0, -suffix.length);
  return process.platform === 'win32' ? /^"[^"\r\n]+"$/.test(first)
    : /^'(?:[^'\r\n]|'\\'')+'$/.test(first);
}

function requireClosedProfile(closed) {
  if (!closed) throw new Error('Close Copilot processes and settings editors for this profile, then pass --profile-closed.');
}

async function underInstallerGuard(home, work) {
  await checkDirectory(home);
  await mkdir(home, { recursive: true, mode: 0o700 });
  await requireCanonical(home);
  return withWriteLock(join(home, '.copilot-status-line-install.lock'), work);
}

function parseReceipt(bytes, directory, home) {
  const receipt = JSON.parse(decode(bytes));
  if (receipt?.version !== 1 || !ownsCommand(receipt.installed, directory, home)
    || typeof receipt.previous !== 'string' || !receipt.previous.trim() || receipt.previous === receipt.installed
    || typeof receipt.previousToken !== 'string' || JSON.parse(receipt.previousToken) !== receipt.previous) {
    throw new Error('Invalid command replacement receipt.');
  }
  return receipt;
}

export async function install({
  home, update = false, stage = false, expectedCommand, profileClosed = false, executable = process.execPath,
} = {}) {
  const target = copilotHome(home);
  return underInstallerGuard(target, () => installInto(target, { update, stage, expectedCommand, profileClosed, executable }));
}

async function installInto(home, { update, stage, expectedCommand, profileClosed, executable }) {
  const directory = await checkedDirectory(home);
  const settings = join(home, 'settings.json');
  const saved = await snapshot(settings);
  const command = installedCommand(executable, directory, home);
  const original = saved ? decode(saved.bytes) : '{}';
  const { current, raw } = settingsTree(original);
  const active = pointsAtRuntime(current?.value, directory);
  // An ordinary update is not a request to change a saved Node executable.
  const selectedCommand = expectedCommand === undefined && ownsCommand(current?.value, directory, home) ? current.value : command;
  const patched = stage ? null : patchSettings(original, selectedCommand, { expectedCommand });
  const entries = await Promise.all(files.map(async name => {
    const path = join(directory, name);
    const [before, bytes] = await Promise.all([snapshot(path), readFile(join(source, name))]);
    if (before && !before.bytes.equals(bytes) && !update) {
      throw new Error('Installed runtime differs. Use --update to replace managed runtime files.');
    }
    return { path, before, bytes };
  }));
  const runtimeChanges = entries.some(({ before, bytes }) => !before?.bytes.equals(bytes));
  if (stage && active && runtimeChanges) throw new Error('Cannot stage over the runtime used by the saved status-line command.');
  if (!stage && (!saved || patched !== original || (active && runtimeChanges))) requireClosedProfile(profileClosed);
  const config = join(directory, 'config.json');
  if (!(await snapshot(config))) {
    entries.push({ path: config, before: null, bytes: Buffer.from(`${JSON.stringify(defaults, null, 2)}\n`) });
  }
  if (!stage && expectedCommand !== undefined && expectedCommand !== selectedCommand) {
    const path = join(directory, receiptName);
    const receipt = {
      version: 1, previous: expectedCommand, installed: selectedCommand,
      previousToken: raw.slice(current.offset, current.offset + current.length),
    };
    const bytes = Buffer.from(`${JSON.stringify(receipt)}\n`);
    const before = await snapshot(path);
    if (before && parseReceipt(before.bytes, directory, home).installed === current.value) {
      throw new Error('Roll back the active replacement before replacing the command again.');
    }
    entries.push({ path, before, bytes });
  }
  for (const { path, before, bytes } of entries) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await replace(path, before, bytes);
  }
  await verifyRuntime(home, directory);
  if (!stage) await replace(settings, saved, Buffer.from(patched));
  return directory;
}

async function verifyRuntime(home, directory) {
  for (const name of files) {
    const [actual, expected] = await Promise.all([snapshot(join(directory, name)), readFile(join(source, name))]);
    if (!actual?.bytes.equals(expected)) throw new Error(`Installed runtime does not match the package: ${name}.`);
  }
  await readConfig(home, { allowMissing: false });
}

export async function doctor({ home } = {}) {
  home = copilotHome(home);
  const directory = await checkedDirectory(home);
  await verifyRuntime(home, directory);
  const settings = await snapshot(join(home, 'settings.json'));
  if (!settings) return { directory, active: false };
  const { current } = settingsTree(decode(settings.bytes));
  const active = ownsCommand(current?.value, directory, home);
  return { directory, active };
}

export async function rollback({ home, profileClosed = false } = {}) {
  requireClosedProfile(profileClosed);
  const target = copilotHome(home);
  return underInstallerGuard(target, () => restoreCommand(target));
}

async function restoreCommand(home) {
  const directory = await checkedDirectory(home);
  const saved = await snapshot(join(directory, receiptName));
  if (!saved) throw new Error('No command replacement receipt exists.');
  const receipt = parseReceipt(saved.bytes, directory, home);
  const path = join(home, 'settings.json');
  const before = await snapshot(path);
  if (!before) throw new Error('Settings are missing; nothing was restored.');
  const patched = patchSettings(decode(before.bytes), receipt.previous, {
    expectedCommand: receipt.installed, commandToken: receipt.previousToken,
  });
  await replace(path, before, Buffer.from(patched));
  return directory;
}
