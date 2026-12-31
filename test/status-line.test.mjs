import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { chmod, lstat, mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { createPublisher } from '../src/publish.mjs';
import { defaults, fileName, installDir, recordsDir } from '../src/protocol.mjs';
import { render } from '../src/render.mjs';
import { doctor, install, patchSettings, rollback, statusCommand } from '../src/install.mjs';

const sessionId = 'example-session-42';
const status = { session_id: sessionId, context_window: { current_context_tokens: 8100, displayed_context_limit: 10000 } };
const badge = 'tokens: 8K (\u001b[31m81% \u2014 compaction imminent\u001b[39m)';
const makeHome = async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'copilot-status-line-test-'));
  t.after(() => rm(home, { recursive: true }));
  return home;
};

test('independent providers publish sections for the owning session only', async t => {
  const home = await makeHome(t);
  const identity = createPublisher({ home, sessionId, provider: 'example.name', section: 'identity' });
  const activity = createPublisher({ home, sessionId, provider: 'example.build', section: 'activity' });
  const unrelated = createPublisher({ home, sessionId: 'other-session', provider: 'example.name', section: 'identity' });
  await Promise.all([
    identity.publish('Original label'),
    activity.publish('Building example', { expiresAt: 1234 }),
    unrelated.publish('Wrong session'),
  ]);
  assert.equal((await render(status, { home, now: () => 1200, timeout: 5000 })).line, `Original label | ${badge} | Building example`);
  assert.equal((await render(status, { home, now: () => 1234, timeout: 5000 })).line, `Original label | ${badge}`);
  await identity.publish('Confirmed label');
  assert.equal((await render(status, { home, now: () => 1234, timeout: 5000 })).line, `Confirmed label | ${badge}`);
  await identity.clear();
  assert.equal((await render(status, { home, now: () => 1234, timeout: 5000 })).line, badge);
});

test('user config can reorder, move and disable generic providers', async t => {
  const home = await makeHome(t);
  const a = createPublisher({ home, sessionId, provider: 'example.a', section: 'quiet' });
  const b = createPublisher({ home, sessionId, provider: 'example.b', section: 'quiet' });
  await Promise.all([a.publish('First'), b.publish('Second')]);
  await writeFile(join(installDir(home), 'config.json'), JSON.stringify({
    sections: ['details', 'context'],
    providers: { 'example.a': { section: 'details' }, 'example.b': { enabled: false } },
  }));
  assert.equal((await render(status, { home, timeout: 5000 })).line, `First | ${badge}`);
});

test('bad records and unsafe display text do not leak into the footer', async t => {
  const home = await makeHome(t);
  const publisher = createPublisher({ home, sessionId, provider: 'example.build' });
  assert.throws(() => publisher.publish('\u001b[31mred'), /Invalid contributor/);
  assert.throws(() => createPublisher({ home, sessionId: '../other', provider: 'example.build' }), /Invalid contributor/);
  const dir = recordsDir(home, sessionId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, fileName('example.other')), JSON.stringify({
    version: 1, sessionId: 'other-session', provider: 'example.other', section: 'identity', text: 'Wrong session', expiresAt: null,
  }));
  await writeFile(join(dir, fileName('example.oversize')), 'x'.repeat(16_385));
  const diagnostics = [];
  assert.equal((await render(status, { home, timeout: 5000, report: code => diagnostics.push(code) })).line, badge);
  assert.deepEqual(diagnostics, ['invalid-provider-record', 'invalid-provider-record']);
});

test('a provider deadline keeps the token warning and records already available', async t => {
  const home = await makeHome(t);
  const notices = [];
  const result = await render(status, {
    home, readConfig: async () => defaults, timeout: 100, report: code => notices.push(code),
    async readProviders(_home, _id, accept) {
      accept({ provider: 'example.ready', section: 'activity', text: 'Available', expiresAt: null });
      await new Promise(() => {});
    },
  });
  assert.deepEqual(result, { line: `${badge} | Available`, timedOut: true });
  assert.deepEqual(notices, ['read-deadline']);
});

test('the renderer flushes its warning and exits despite a pending filesystem read', async t => {
  const home = await makeHome(t);
  const expected = recordsDir(home, sessionId);
  await mkdir(expected, { recursive: true });
  const preload = `data:text/javascript;base64,${Buffer.from(`
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const original = fs.lstat;
    fs.lstat = async (path, ...args) => {
      if (path === ${JSON.stringify(expected)}) {
        setInterval(() => {}, 1000);
        return new Promise(() => {});
      }
      return original(path, ...args);
    };
    syncBuiltinESMExports();
  `).toString('base64')}`;
  const source = fileURLToPath(new URL('../bin/render.mjs', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', preload, source, '--copilot-home', home], {
    input: JSON.stringify(status), encoding: 'utf8', timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${badge}\n`);
  assert.match(result.stderr, /read-deadline/);
});

test('warning thresholds use the rounded displayed limit and do not substitute another token count', async t => {
  const home = await makeHome(t);
  const draw = async (count, limit) => (await render({ context_window: {
    current_context_tokens: count, displayed_context_limit: limit, context_window_size: 5000,
  } }, { home })).line;
  assert.equal(await draw(595, 1000), 'tokens: 595 (\u001b[33m60% \u2014 nearing compaction\u001b[39m)');
  assert.equal(await draw(695, 1000), 'tokens: 695 (\u001b[31m70% \u2014 compaction imminent\u001b[39m)');
  assert.equal(await draw(695, undefined), '');
});

test('renderer exits when the host leaves its input open', async t => {
  const home = await makeHome(t);
  const source = fileURLToPath(new URL('../bin/render.mjs', import.meta.url));
  const child = spawn(process.execPath, [source, '--copilot-home', home], { timeout: 15_000 });
  let error = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
  child.stdout.resume();
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.match(error, /input-deadline/);
});

test('fresh install persists a standalone runtime and a 60-second default', async t => {
  const home = await makeHome(t);
  const root = await install({ home, profileClosed: true });
  const renderer = join(root, 'bin', 'render.mjs');
  const readSettings = async () => parse(await readFile(join(home, 'settings.json'), 'utf8'));
  assert.equal((await readSettings()).statusLine.refreshInterval, 60);
  assert.equal((await readSettings()).statusLine.command, statusCommand(process.execPath, renderer, home));
  const provider = createPublisher({ home, sessionId, provider: 'example.build' });
  await provider.publish('Sample contribution');
  const result = spawnSync(process.execPath, [renderer, '--copilot-home', home], {
    input: JSON.stringify(status), encoding: 'utf8', timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${badge} | Sample contribution\n`);
  const config = join(installDir(home), 'config.json');
  await writeFile(config, JSON.stringify({ sections: ['context'], providers: {} }));
  const settings = join(home, 'settings.json');
  const saved = (await readFile(settings, 'utf8')).replace('"refreshInterval": 60', '"refreshInterval": 7');
  await writeFile(settings, saved);
  await install({ home, update: true });
  assert.equal(await readFile(settings, 'utf8'), saved);
  assert.equal((await readSettings()).statusLine.refreshInterval, 7);
  assert.deepEqual(JSON.parse(await readFile(config, 'utf8')).sections, ['context']);
});

test('installer preserves event-only settings and refuses other footer commands before writing', async t => {
  const raw = '\ufeff{\r\n  // user preference\r\n  "theme":"dark",\r\n  "statusLine":{"padding":3,},\r\n}';
  const patched = patchSettings(raw, 'example-renderer');
  assert.ok(patched.startsWith('\ufeff{\r\n  // user preference\r\n'));
  const parsed = parse(patched.slice(1), [], { allowTrailingComma: true });
  assert.deepEqual(parsed, { theme: 'dark', statusLine: { padding: 3, command: 'example-renderer' } });
  assert.equal(patchSettings(patched, 'example-renderer'), patched);
  assert.throws(() => patchSettings('{"statusLine":{},"statusLine":{}}', 'example-renderer'), /Duplicate/);

  const home = await makeHome(t);
  const previous = '{"statusLine":{"command":"another-footer","refreshInterval":2}}';
  const path = join(home, 'settings.json');
  await writeFile(path, previous);
  await assert.rejects(install({ home }), /Another status-line command/);
  assert.equal(await readFile(path, 'utf8'), previous);
  assert.deepEqual(await readdir(home), ['settings.json']);
});

test('installer refuses to follow a linked runtime directory', async t => {
  const home = await makeHome(t);
  const other = await makeHome(t);
  const target = installDir(home);
  await mkdir(dirname(target));
  await symlink(other, target, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(install({ home }), /real directory/);
  assert.deepEqual(await readdir(other), []);
});

test('staging does not activate; explicit cutover and rollback preserve the original command and preferences', async t => {
  const home = await makeHome(t);
  const settings = join(home, 'settings.json');
  const original = '\ufeff{\r\n  // User setting\r\n  "statusLine":{"command":"node\\u0020old","refreshInterval":60,"padding":2},\r\n  "theme":"old"\r\n}\r\n';
  await writeFile(settings, original);
  await install({ home, stage: true });
  assert.equal((await doctor({ home })).active, false);
  assert.equal(await readFile(settings, 'utf8'), original);
  await assert.rejects(install({ home, expectedCommand: 'wrong' }), /expected command/);
  await assert.rejects(install({ home, expectedCommand: 'node old' }), /profile-closed/);
  const firstNode = join(home, 'first-node');
  await install({ home, expectedCommand: 'node old', profileClosed: true, executable: firstNode });
  assert.equal((await doctor({ home, executable: process.execPath })).active, true);
  const migrated = await readFile(settings, 'utf8');
  const userEdit = migrated.replace('"theme":"old"', '"theme":"new"');
  await writeFile(settings, userEdit);
  const receipts = join(installDir(home), 'rollback');
  const files = await readdir(receipts);
  assert.equal(files.length, 1);
  const receipt = JSON.parse(await readFile(join(receipts, files[0]), 'utf8'));
  assert.deepEqual(Object.keys(receipt).sort(), ['previousDigest', 'version']);
  await assert.rejects(rollback({ home, profileClosed: true, previousToken: '"wrong"' }), /does not match/);
  await rollback({ home, profileClosed: true, previousToken: '"node\\u0020old"' });
  assert.equal(await readFile(settings, 'utf8'), original.replace('"theme":"old"', '"theme":"new"'));
  assert.equal((await doctor({ home })).active, false);
  await assert.rejects(rollback({ home, profileClosed: true, previousToken: '"node old"' }), /no longer managed/);
  const newer = original.replace('node\\u0020old', 'node\\u0020new');
  await writeFile(settings, newer);
  await install({ home, expectedCommand: 'node new', profileClosed: true });
  await rollback({ home, profileClosed: true, previousToken: '"node\\u0020new"' });
  assert.equal(await readFile(settings, 'utf8'), newer);
});

test('staging leaves legacy runtime untouched regardless of the saved command spelling', async t => {
  const home = await makeHome(t);
  const legacy = join(installDir(home), 'bin');
  await mkdir(legacy, { recursive: true });
  const installed = join(legacy, 'render.mjs');
  await writeFile(installed, '// Older runtime retained.\n');
  const alternate = `${legacy}${process.platform === 'win32' ? '\\.\\' : '/./'}render.mjs`;
  const settings = join(home, 'settings.json');
  const original = JSON.stringify({ statusLine: { command: statusCommand(process.execPath, alternate, home), refreshInterval: 60 } });
  await writeFile(settings, original);
  const directory = await install({ home, stage: true, update: true });
  assert.notEqual(directory, installDir(home));
  assert.equal(await readFile(settings, 'utf8'), original);
  assert.equal(await readFile(installed, 'utf8'), '// Older runtime retained.\n');
});

test('staging does not replace a damaged immutable revision', async t => {
  const home = await makeHome(t);
  const directory = await install({ home, stage: true });
  const installed = join(directory, 'src', 'render.mjs');
  await writeFile(installed, '// Unexpected bytes.\n');
  await assert.rejects(install({ home, stage: true, update: true }), /damaged/);
  assert.equal(await readFile(installed, 'utf8'), '// Unexpected bytes.\n');
});

test('a late settings edit aborts cutover; an inactive receipt does not block a new explicit cutover', async t => {
  const home = await makeHome(t);
  const path = join(home, 'settings.json');
  const before = '{"statusLine":{"command":"node first","refreshInterval":60}}';
  const intervening = before.replace('node first', 'node second');
  await writeFile(path, before);
  const link = fs.link;
  t.mock.method(fs, 'link', async (from, to) => {
    await link(from, to);
    if (dirname(to) === join(installDir(home), 'rollback')) await writeFile(path, intervening);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(install({ home, expectedCommand: 'node first', profileClosed: true }),
      error => /Concurrent change/.test(error.cause?.message));
    assert.equal(await readFile(path, 'utf8'), intervening);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  await install({ home, expectedCommand: 'node second', profileClosed: true });
  await rollback({ home, profileClosed: true, previousToken: '"node second"' });
  assert.equal(await readFile(path, 'utf8'), intervening);
});

test('a failed attempt to reactivate an installed revision cannot overwrite an earlier rollback receipt', async t => {
  const home = await makeHome(t);
  const path = join(home, 'settings.json');
  const original = '{"statusLine":{"command":"node original","refreshInterval":60}}';
  await writeFile(path, original);
  await install({ home, expectedCommand: 'node original', profileClosed: true });
  const first = await readFile(path, 'utf8');
  const commandA = JSON.parse(first).statusLine.command;
  const commandB = commandA.replace(/ --activation [a-f0-9]{32}$/, ' --activation 11111111111111111111111111111111');
  assert.notEqual(commandA, commandB);
  const fromB = first.replace(JSON.stringify(commandA), JSON.stringify(commandB));
  await writeFile(path, fromB);
  const during = fromB.replace('"refreshInterval":60', '"refreshInterval":7');
  const link = fs.link;
  t.mock.method(fs, 'link', async (from, to) => {
    await link(from, to);
    if (dirname(to) === join(installDir(home), 'rollback')) await writeFile(path, during);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(install({ home, expectedCommand: commandB, profileClosed: true }),
      error => /Concurrent change/.test(error.cause?.message));
    assert.equal(await readFile(path, 'utf8'), during);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  await writeFile(path, first);
  await rollback({ home, profileClosed: true, previousToken: '"node original"' });
  assert.equal(await readFile(path, 'utf8'), original);
});

test('a managed revision upgrade keeps the saved interpreter', async t => {
  const home = await makeHome(t);
  const path = join(home, 'settings.json');
  const olderNode = join(home, 'older Node executable');
  const newerNode = join(home, 'installer Node executable');
  const previous = statusCommand(olderNode, join(installDir(home), 'bin', 'render.mjs'), home);
  await writeFile(path, JSON.stringify({ statusLine: { command: previous, refreshInterval: 60 } }));
  const directory = await install({ home, update: true, profileClosed: true, executable: newerNode });
  const command = JSON.parse(await readFile(path, 'utf8')).statusLine.command;
  const withoutActivation = command.replace(/ --activation [a-f0-9]{32}$/, '');
  assert.equal(withoutActivation, statusCommand(olderNode, join(directory, 'bin', 'render.mjs'), home));
  await rollback({ home, profileClosed: true, previousToken: JSON.stringify(previous) });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).statusLine.command, previous);
});

test('upgrading a legacy command saved through a linked parent keeps its interpreter', async t => {
  const outer = await makeHome(t);
  const linkRoot = await makeHome(t);
  const home = join(outer, 'profile');
  await mkdir(home);
  const alias = join(linkRoot, 'linked-parent');
  await symlink(outer, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const aliasHome = join(alias, 'profile');
  const path = join(home, 'settings.json');
  const olderNode = join(home, 'saved interpreter');
  const oldRenderer = join(installDir(aliasHome), 'bin', 'render.mjs');
  const previous = statusCommand(olderNode, oldRenderer, aliasHome);
  const foreign = statusCommand(olderNode, join(installDir(linkRoot), 'bin', 'render.mjs'), linkRoot);
  const foreignSettings = JSON.stringify({ statusLine: { command: foreign } });
  await writeFile(path, foreignSettings);
  await assert.rejects(install({ home, update: true, profileClosed: true }), /Another status-line command/);
  assert.equal(await readFile(path, 'utf8'), foreignSettings);
  const before = JSON.stringify({ statusLine: { command: previous, refreshInterval: 60 } });
  await writeFile(path, before);
  const directory = await install({ home, update: true, profileClosed: true, executable: process.execPath });
  const saved = JSON.parse(await readFile(path, 'utf8')).statusLine.command;
  assert.equal(saved.replace(/ --activation [a-f0-9]{32}$/, ''),
    statusCommand(olderNode, join(directory, 'bin', 'render.mjs'), home));
  await rollback({ home, profileClosed: true, previousToken: JSON.stringify(previous) });
  assert.equal(await readFile(path, 'utf8'), before);
});

test('case variants are managed only if Windows reports the same profile directory', { skip: process.platform !== 'win32' }, async t => {
  const home = await makeHome(t);
  const alias = home.toUpperCase();
  assert.notEqual(alias, home);
  const command = statusCommand(process.execPath, join(installDir(alias), 'bin', 'render.mjs'), alias);
  const settings = join(home, 'settings.json');
  const before = JSON.stringify({ statusLine: { command, refreshInterval: 60 } });
  await writeFile(settings, before);
  const stat = fs.stat;
  let comparedIdentity = false;
  t.mock.method(fs, 'stat', async (path, options) => {
    const info = await stat(path, options);
    if (path === alias && options?.bigint) {
      comparedIdentity = true;
      info.ino += 1n;
    }
    return info;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(install({ home, update: true, profileClosed: true }), /Another status-line command/);
    assert.ok(comparedIdentity);
    assert.equal(await readFile(settings, 'utf8'), before);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  await install({ home, update: true, profileClosed: true });
  await rollback({ home, profileClosed: true, previousToken: JSON.stringify(command) });
  assert.equal(await readFile(settings, 'utf8'), before);
});

test('an aliased trusted profile shares contributions and the guarded activation state', async t => {
  const home = await makeHome(t);
  const outer = await makeHome(t);
  const alias = join(outer, 'linked-profile');
  await symlink(home, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const path = join(home, 'settings.json');
  const original = '{"statusLine":{"command":"node original","refreshInterval":60}}';
  await writeFile(path, original);
  await install({ home: alias, profileClosed: true, expectedCommand: 'node original' });
  const publisher = createPublisher({ home, sessionId, provider: 'example.build' });
  await publisher.publish('Via canonical profile');
  assert.equal((await render(status, { home: alias, timeout: 5000 })).line, `${badge} | Via canonical profile`);
  assert.equal((await doctor({ home: alias })).active, true);
  await rollback({ home: process.platform === 'win32' ? home.toUpperCase() : alias,
    profileClosed: true, previousToken: '"node original"' });
  assert.equal(await readFile(path, 'utf8'), original);
});

test('POSIX cutover preserves existing settings mode despite umask', { skip: process.platform === 'win32' }, async t => {
  const home = await makeHome(t);
  const path = join(home, 'settings.json');
  await writeFile(path, '{"statusLine":{"command":"node original"}}');
  await chmod(path, 0o660);
  const previousUmask = process.umask(0o022);
  try {
    await install({ home, profileClosed: true, expectedCommand: 'node original' });
    assert.equal((await lstat(path)).mode & 0o777, 0o660);
    await rollback({ home, profileClosed: true, previousToken: '"node original"' });
    assert.equal((await lstat(path)).mode & 0o777, 0o660);
  } finally { process.umask(previousUmask); }
});

test('doctor verifies preferences with the same encoding and limits as the renderer', async t => {
  const home = await makeHome(t);
  await install({ home, profileClosed: true });
  const config = join(installDir(home), 'config.json');
  await writeFile(config, `\ufeff${JSON.stringify(defaults)}`);
  assert.equal((await doctor({ home })).active, true);
  await writeFile(config, `${JSON.stringify(defaults)}${' '.repeat(16_384)}`);
  await assert.rejects(doctor({ home }), /bounded regular file/);
});

test('invalid saved preferences fail before a candidate runtime is staged', async t => {
  const home = await makeHome(t);
  const root = installDir(home);
  await mkdir(root, { recursive: true });
  const config = join(root, 'config.json');
  await writeFile(config, '{}');
  await assert.rejects(install({ home, stage: true }), /configuration/);
  assert.deepEqual(await readdir(root), ['config.json']);
});

test('the installer accepts exact replacement only through the confirmed, private input path', async t => {
  const home = await makeHome(t);
  const saved = join(home, 'settings.json');
  const previous = 'node original';
  await writeFile(saved, JSON.stringify({ statusLine: { command: previous, refreshInterval: 60 } }));
  const executable = fileURLToPath(new URL('../bin/install.mjs', import.meta.url));
  const run = input => spawnSync(process.execPath, [
    executable, '--install', '--profile-closed', '--replace-command', '--copilot-home', home,
  ], { input, encoding: 'utf8', timeout: 15_000 });
  const wrong = run(JSON.stringify('different'));
  assert.equal(wrong.status, 1, wrong.stderr);
  assert.equal(JSON.parse(await readFile(saved, 'utf8')).statusLine.command, previous);
  const correct = run(JSON.stringify(previous));
  assert.equal(correct.status, 0, correct.stderr);
  assert.equal((await doctor({ home })).active, true);
});

test('linked contribution directories do not write or display records', async t => {
  const home = await makeHome(t);
  const other = await makeHome(t);
  const directory = recordsDir(home, sessionId);
  await mkdir(dirname(directory), { recursive: true });
  await writeFile(join(other, fileName('example.build')), JSON.stringify({
    version: 1, sessionId, provider: 'example.build', section: 'activity', text: 'Wrong directory', expiresAt: null,
  }));
  await symlink(other, directory, process.platform === 'win32' ? 'junction' : 'dir');
  const publisher = createPublisher({ home, sessionId, provider: 'example.build' });
  await assert.rejects(publisher.publish('Blocked'), /canonical path/);
  assert.equal((await render(status, { home, timeout: 5000 })).line, badge);
});

test('unavailable user configuration never reveals a provider while retaining host warnings', async t => {
  const home = await makeHome(t);
  const notices = [];
  const result = await render(status, {
    home, timeout: 100, report: code => notices.push(code),
    readConfig: () => new Promise(() => {}),
    async readProviders(_home, _id, accept) { accept({ provider: 'example.hidden', section: 'details', text: 'Hidden', expiresAt: null }); },
  });
  assert.deepEqual(result, { line: badge, timedOut: true });
  assert.deepEqual(notices, ['read-deadline']);
});
