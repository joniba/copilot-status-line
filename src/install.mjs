import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { applyEdits, modify, parseTree } from 'jsonc-parser';
import { canonicalHome, copilotHome, defaults, installDir, readConfig, requireCanonical } from './protocol.mjs';
import { withWriteLock } from './write-lock.mjs';

const source = dirname(dirname(fileURLToPath(import.meta.url)));
const files = ['src/presentation.mjs', 'src/protocol.mjs', 'src/render.mjs', 'bin/render.mjs'];
const decode = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
const digest = value => createHash('sha256').update(value).digest('hex');
const revisionPattern = /^[a-f0-9]{64}$/;

async function runtime(home) {
  const contents = await Promise.all(files.map(async name => ({ name, bytes: await readFile(join(source, name)) })));
  const revision = digest(JSON.stringify(contents.map(({ name, bytes }) => [name, digest(bytes)])));
  return { directory: join(installDir(home), 'runtime', revision), contents };
}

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

async function checkPath(home, directory) {
  const root = installDir(home);
  for (const path of [home, dirname(root), root, dirname(directory), directory, join(directory, 'bin'), join(directory, 'src')]) {
    await checkDirectory(path);
  }
}

async function createFile(path, bytes) {
  const stage = `${path}.${randomUUID()}.tmp`;
  await writeFile(stage, bytes, { flag: 'wx', mode: 0o600 });
  try {
    await link(stage, path);
  } catch (error) {
    if (error.code !== 'EEXIST' || !(await snapshot(path))?.bytes.equals(bytes)) throw error;
  } finally { await unlink(stage); }
}

const runFile = promisify(execFile);

async function copyWindowsAccess(from, to) {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('Windows system path is unavailable; settings were not changed.');
  const shell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$acl = Get-Acl -LiteralPath $env:STATUS_LINE_ACL_FROM',
    'if ((Get-Acl -LiteralPath $env:STATUS_LINE_ACL_TO).Sddl -cne $acl.Sddl) { Set-Acl -LiteralPath $env:STATUS_LINE_ACL_TO -AclObject $acl }',
    'if ((Get-Acl -LiteralPath $env:STATUS_LINE_ACL_TO).Sddl -cne $acl.Sddl) { exit 1 }',
  ].join('; ');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'));
  try {
    await runFile(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 10000,
      env: { ...env, STATUS_LINE_ACL_FROM: from, STATUS_LINE_ACL_TO: to },
    });
  } catch {
    throw new Error('Could not preserve Windows settings permissions; settings were not changed.');
  }
}

async function replace(path, before, bytes, { preserveAccess = false } = {}) {
  if (before?.bytes.equals(bytes)) return;
  if (!before) return createFile(path, bytes);
  const stage = `${path}.${randomUUID()}.tmp`;
  await writeFile(stage, '', { flag: 'wx', mode: before.mode });
  try {
    if (preserveAccess) {
      if (process.platform === 'win32') await copyWindowsAccess(path, stage);
      else {
        await chmod(stage, before.mode);
        if (((await lstat(stage)).mode & 0o777) !== before.mode) throw new Error('Could not preserve settings file mode.');
      }
    }
    await writeFile(stage, bytes, { flag: 'r+' });
    const current = await snapshot(path);
    if (Boolean(current) !== Boolean(before) || (current && !current.bytes.equals(before.bytes))) {
      throw new Error('Concurrent change detected; leaving the existing file intact.');
    }
    await rename(stage, path);
  } catch (error) {
    throw new Error(`Installation stopped; staged file retained at ${stage}.`, { cause: error });
  }
}

function installedCommand(executable, directory, home, activation) {
  const command = statusCommand(executable, join(directory, 'bin', 'render.mjs'), home);
  return activation ? `${command} --activation ${activation}` : command;
}

function managedExecutable(command, directory, home) {
  if (typeof command !== 'string') return undefined;
  const saved = command.replace(/ --activation [a-f0-9]{32}$/, '');
  const suffix = installedCommand('node', directory, home).slice('"node"'.length);
  if (!saved.endsWith(suffix)) return undefined;
  const first = saved.slice(0, -suffix.length);
  const valid = process.platform === 'win32' ? /^"[^"\r\n]+"$/.test(first)
    : /^'(?:[^'\r\n]|'\\'')+'$/.test(first);
  if (!valid) return undefined;
  const literal = first.slice(1, -1);
  const executable = process.platform === 'win32' ? literal : literal.replaceAll("'\\''", "'");
  return isAbsolute(executable) ? executable : undefined;
}

function executableFromRevisionAt(command, home) {
  if (typeof command !== 'string') return undefined;
  const root = installDir(home);
  const direct = managedExecutable(command, root, home);
  if (direct) return direct;
  for (const [revision] of command.matchAll(/[a-f0-9]{64}/ig)) {
    const executable = managedExecutable(command, join(root, 'runtime', revision), home);
    if (executable) return executable;
  }
  return undefined;
}

async function executableFromRevision(command, home) {
  const direct = executableFromRevisionAt(command, home);
  if (direct || typeof command !== 'string') return direct;
  const word = process.platform === 'win32' ? String.raw`"[^"\r\n]+"` : String.raw`'(?:[^'\r\n]|'\\'')+'`;
  const token = new RegExp(` --copilot-home (${word})(?: --activation [a-f0-9]{32})?$`).exec(command)?.[1];
  if (!token) return undefined;
  const text = token.slice(1, -1);
  const savedHome = process.platform === 'win32' ? text : text.replaceAll("'\\''", "'");
  if (!isAbsolute(savedHome)) return undefined;
  const executable = executableFromRevisionAt(command, savedHome);
  if (!executable) return undefined;
  // Only inspect aliases for commands already matching our generated layout;
  // do not inspect arbitrary commands or execute the saved interpreter here.
  try {
    const [existing, target] = await Promise.all([
      stat(copilotHome(savedHome), { bigint: true }),
      stat(home, { bigint: true }),
    ]);
    return existing.isDirectory() && target.isDirectory() && existing.ino !== 0n
      && existing.dev === target.dev && existing.ino === target.ino ? executable : undefined;
  } catch {
    return undefined;
  }
}

function requireClosedProfile(closed) {
  if (!closed) throw new Error('Close Copilot processes and settings editors for this profile, then pass --profile-closed.');
}

async function underInstallerGuard(home, work) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  home = await canonicalHome(home);
  await requireCanonical(home);
  return withWriteLock(join(home, '.copilot-status-line-install.lock'), () => work(home));
}

function parseReceipt(bytes) {
  const receipt = JSON.parse(decode(bytes));
  if (receipt?.version !== 2 || typeof receipt.previousDigest !== 'string' || !revisionPattern.test(receipt.previousDigest)) {
    throw new Error('Invalid command replacement receipt.');
  }
  return receipt;
}

export async function install({
  home, update = false, stage = false, expectedCommand, profileClosed = false, executable = process.execPath,
} = {}) {
  const target = copilotHome(home);
  return underInstallerGuard(target, location => installInto(location, { update, stage, expectedCommand, profileClosed, executable }));
}

async function installInto(home, { update, stage, expectedCommand, profileClosed, executable }) {
  const { directory, contents } = await runtime(home);
  await checkPath(home, directory);
  const root = installDir(home);
  const settings = join(home, 'settings.json');
  const saved = stage ? null : await snapshot(settings);
  const original = saved ? decode(saved.bytes) : '{}';
  const { current } = settingsTree(original);
  const existing = current?.type === 'string' ? current.value : undefined;
  const savedExecutable = expectedCommand === undefined ? await executableFromRevision(existing, home) : undefined;
  const keepCommand = savedExecutable && managedExecutable(existing, directory, home);
  if (!stage && update && savedExecutable) expectedCommand = existing;
  const activation = expectedCommand === undefined ? undefined : randomUUID().replaceAll('-', '');
  const selectedCommand = keepCommand ? existing : installedCommand(savedExecutable ?? executable, directory, home, activation);
  const patched = stage ? null : patchSettings(original, selectedCommand, { expectedCommand });
  if (!stage && (!saved || patched !== original)) requireClosedProfile(profileClosed);
  const config = join(root, 'config.json');
  const existingConfig = await snapshot(config);
  if (existingConfig) await readConfig(home, { allowMissing: false });
  const entries = await Promise.all(contents.map(async ({ name, bytes }) => {
    const path = join(directory, name);
    const before = await snapshot(path);
    if (before && !before.bytes.equals(bytes)) throw new Error('Installed runtime revision is damaged; it was not overwritten.');
    return { path, before, bytes };
  }));
  if (!existingConfig) {
    entries.push({ path: config, before: null, bytes: Buffer.from(`${JSON.stringify(defaults, null, 2)}\n`) });
  }
  for (const { path, before, bytes } of entries) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await replace(path, before, bytes);
  }
  await verifyRuntime(home, { directory, contents });
  if (!stage && expectedCommand !== undefined && expectedCommand !== selectedCommand) {
    const path = receiptPath(home, selectedCommand);
    await checkDirectory(dirname(path));
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const receipt = JSON.stringify({ version: 2, previousDigest: digest(expectedCommand) });
    await createFile(path, Buffer.from(`${receipt}\n`));
  }
  if (!stage) await replace(settings, saved, Buffer.from(patched), { preserveAccess: true });
  return directory;
}

async function verifyRuntime(home, { directory, contents }) {
  for (const { name, bytes } of contents) {
    const actual = await snapshot(join(directory, name));
    if (!actual?.bytes.equals(bytes)) throw new Error(`Installed runtime does not match the package: ${name}.`);
  }
  await readConfig(home, { allowMissing: false });
}

export async function doctor({ home } = {}) {
  home = await canonicalHome(copilotHome(home));
  const candidate = await runtime(home);
  const { directory } = candidate;
  await checkPath(home, directory);
  await verifyRuntime(home, candidate);
  const settings = await snapshot(join(home, 'settings.json'));
  if (!settings) return { directory, active: false };
  const { current } = settingsTree(decode(settings.bytes));
  const active = Boolean(managedExecutable(current?.value, directory, home));
  return { directory, active };
}

function receiptPath(home, command) {
  return join(installDir(home), 'rollback', `${digest(command)}.json`);
}

export async function rollback({ home, previousToken, profileClosed = false } = {}) {
  requireClosedProfile(profileClosed);
  const target = copilotHome(home);
  return underInstallerGuard(target, location => restoreCommand(location, previousToken));
}

async function restoreCommand(home, previousToken) {
  const previous = commandFromToken(previousToken);
  const path = join(home, 'settings.json');
  const before = await snapshot(path);
  if (!before) throw new Error('Settings are missing; nothing was restored.');
  const original = decode(before.bytes);
  const expectedCommand = settingsTree(original).current?.value;
  if (!await executableFromRevision(expectedCommand, home)) throw new Error('The saved status-line command is no longer managed.');
  const receipt = receiptPath(home, expectedCommand);
  await checkDirectory(dirname(receipt));
  const saved = await snapshot(receipt);
  if (!saved || parseReceipt(saved.bytes).previousDigest !== digest(previous)) {
    throw new Error('The supplied previous command does not match this activation.');
  }
  const patched = patchSettings(original, previous, { expectedCommand, commandToken: previousToken.trim() });
  await replace(path, before, Buffer.from(patched), { preserveAccess: true });
}

export function commandFromToken(token) {
  let command;
  try { command = JSON.parse(token); } catch { /* report only the input contract */ }
  if (typeof command !== 'string' || !command.trim()) throw new Error('The previous command must be a nonempty JSON string.');
  return command;
}
