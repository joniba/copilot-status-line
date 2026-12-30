import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { createPublisher } from '../src/publish.mjs';
import { defaults, fileName, installDir, recordsDir } from '../src/protocol.mjs';
import { render } from '../src/render.mjs';
import { install, patchSettings, statusCommand } from '../src/install.mjs';

const sessionId = 'example-session-42';
const status = { session_id: sessionId, context_window: { current_context_tokens: 8100, displayed_context_limit: 10000 } };
const badge = 'tokens: 8K (81% - compaction imminent)';
const makeHome = async t => {
  const home = await mkdtemp(join(tmpdir(), 'copilot-status-line-test-'));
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

test('fresh install persists a standalone runtime and a 60-second default', async t => {
  const home = await makeHome(t);
  const root = await install({ home });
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
  const config = join(root, 'config.json');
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
