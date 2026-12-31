import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createOwnedPublisher, createPublisher } from '../src/publish.mjs';
import { fileName, MAX_RECORD_BYTES, recordsDir } from '../src/protocol.mjs';
import { render } from '../src/render.mjs';

const sessionId = 'sample-session';
const provider = 'example.account';
const settings = { sessionId, provider, section: 'identity' };
const homeFor = async t => {
  const home = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'status-provider-test-'));
  t.after(() => fs.rm(home, { recursive: true }));
  return home;
};
const label = async home => (await render({ session_id: sessionId }, { home, timeout: 5000 })).line;
const open = (home, options = {}) => createOwnedPublisher({ home, ...settings, ...options });
const pathFor = (home, owned = true) => join(recordsDir(home, sessionId), fileName(provider, owned));
const ownedTest = (description, run) => test(description, { skip: process.platform !== 'win32' }, run);

ownedTest('unknown replacement stays passive; confirmed empty fences late renewals and clears', async t => {
  const home = await homeFor(t);
  const first = await open(home);
  assert.equal(await first.publish('Previous operation', { expiresAt: Date.now() + 30_000 }), 'published');
  const second = await open(home);
  assert.equal(await second.withdraw(), 'not-owner');
  assert.equal(await label(home), 'Previous operation');
  assert.equal(await first.publish('Still working', { expiresAt: Date.now() + 30_000 }), 'published');
  assert.equal(await second.publishEmpty(), 'empty');
  assert.equal(await first.publish('Late renewal'), 'superseded');
  assert.equal(await first.retire(), 'superseded');
  assert.equal(await label(home), '');
  assert.equal(await second.publish('New operation'), 'published');
  assert.equal(await second.withdraw(), 'empty');
  assert.equal(await second.publish('Starts again'), 'published');
  assert.equal(await label(home), 'Starts again');
});

ownedTest('the latest confirmed generation wins both commit orders', async t => {
  for (const newestFirst of [false, true]) {
    const home = await homeFor(t);
    const older = await open(home);
    const newer = await open(home);
    if (newestFirst) {
      assert.equal(await newer.publish('New name'), 'published');
      assert.equal(await older.publishEmpty(), 'superseded');
    } else {
      assert.equal(await older.publish('Old name'), 'published');
      assert.equal(await label(home), 'Old name');
      assert.equal(await newer.publish('New name'), 'published');
    }
    assert.equal(await older.withdraw(), 'superseded');
    assert.equal(await label(home), 'New name');
  }
});

ownedTest('competing reservation and publication operations preserve a single authoritative generation', async t => {
  const home = await homeFor(t);
  const handles = await Promise.all([open(home), open(home), open(home)]);
  const outcomes = await Promise.all(handles.map((handle, i) => handle.publish(`Generation from worker ${i}`)));
  assert.ok(outcomes.every(outcome => ['published', 'superseded'].includes(outcome)));
  const snapshot = JSON.parse(await fs.readFile(pathFor(home), 'utf8'));
  assert.equal(snapshot.ownership.issued, 3);
  assert.equal(snapshot.ownership.visible, 3);
  assert.match(await label(home), /^Generation from worker [0-2]$/);
});

ownedTest('retiring skips queued writes and cannot erase a different owner', async t => {
  const home = await homeFor(t);
  const first = await open(home);
  await first.publish('Registered');
  const replacement = await open(home);
  const queued = replacement.publish('Never promoted');
  const closed = replacement.retire();
  assert.equal(await queued, 'closed');
  assert.equal(await closed, 'not-owner');
  assert.equal(await label(home), 'Registered');

  const changed = first.publish('Never visible');
  const retirement = first.retire();
  assert.equal(await changed, 'closed');
  assert.equal(await retirement, 'empty');
  assert.equal(await first.publish('Late callback'), 'closed');
  assert.equal(await label(home), '');
});

ownedTest('retirement follows an already-submitted write and leaves the slot empty', async t => {
  const home = await homeFor(t);
  const publisher = await open(home);
  const rename = fs.rename;
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  let blocked = false;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === pathFor(home) && !blocked) {
      blocked = true;
      entered.resolve();
      await proceed.promise;
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const writing = publisher.publish('In flight');
    await Promise.race([entered.promise, writing]);
    const closing = publisher.retire();
    const late = publisher.publish('Too late');
    proceed.resolve();
    assert.equal(await writing, 'published');
    assert.equal(await late, 'closed');
    assert.equal(await closing, 'empty');
    assert.equal(await label(home), '');
  } finally {
    proceed.resolve();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

ownedTest('a failed confirmed replacement can suppress a stale display, then recover on a later event', async t => {
  const home = await homeFor(t);
  const first = await open(home, { suppressOnFailedWrite: true });
  await first.publish('Original name');
  const rename = fs.rename;
  let remaining = 1;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === pathFor(home) && remaining-- > 0) throw Object.assign(new Error('Synthetic disk failure.'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(first.publish('New name'), { code: 'ENOSPC' });
    assert.equal(await label(home), '');
    assert.equal(await first.publish('New name'), 'published');
    assert.equal(await label(home), 'New name');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

ownedTest('failed retirement can be retried without reopening the publisher', async t => {
  const home = await homeFor(t);
  const publisher = await open(home);
  await publisher.publish('Visible until retired');
  const rename = fs.rename;
  let remaining = 1;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === pathFor(home) && remaining-- > 0) throw Object.assign(new Error('Synthetic disk failure.'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(publisher.retire(), { code: 'ENOSPC' });
    assert.equal(await publisher.publish('Late callback'), 'closed');
    assert.equal(await label(home), 'Visible until retired');
    assert.equal(await publisher.retire(), 'empty');
    assert.equal(await label(home), '');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

ownedTest('plain records still render and cannot accidentally share a fenced slot', async t => {
  const home = await homeFor(t);
  const plain = createPublisher({ home, ...settings });
  await plain.publish('Plain contribution');
  await assert.rejects(open(home), /plain publisher/);
  assert.equal(await label(home), 'Plain contribution');
  const owned = await open(home, { provider: 'example.owned' });
  await owned.publish('Owned contribution');
  const conflicting = createPublisher({ home, ...settings, provider: 'example.owned' });
  await assert.rejects(conflicting.clear(), /owner-aware publisher/);
  assert.equal(await label(home), 'Plain contribution | Owned contribution');
});

test('a BOM-prefixed v1 contribution can be read, updated, and cleared by a plain publisher', async t => {
  const home = await homeFor(t);
  const path = pathFor(home, false);
  await fs.mkdir(recordsDir(home, sessionId), { recursive: true });
  await fs.writeFile(path, `\ufeff${JSON.stringify({ version: 1, ...settings, text: 'Original', expiresAt: null })}`);
  assert.equal(await label(home), 'Original');
  const publisher = createPublisher({ home, ...settings });
  await publisher.publish('Updated');
  assert.equal(await label(home), 'Updated');
  await publisher.clear();
  assert.equal(await label(home), '');
});

test('a damaged v1 record and a removed session directory do not strand a plain publisher', async t => {
  const home = await homeFor(t);
  const path = pathFor(home, false);
  const publisher = createPublisher({ home, ...settings });
  await publisher.publish('Initial');
  await fs.writeFile(path, Buffer.from([255]));
  await publisher.clear();
  assert.equal(await label(home), '');
  await fs.rm(recordsDir(home, sessionId), { recursive: true });
  await publisher.publish('Recreated');
  assert.equal(await label(home), 'Recreated');
});

ownedTest('large owned values leave room for an additional digit in a successor reservation', async t => {
  const home = await homeFor(t);
  for (let i = 0; i < 8; i++) await open(home);
  const ninth = await open(home);
  const sample = t => ({
    version: 1, ...settings, text: null, expiresAt: null, presentation: t,
    ownership: { issued: 9, visible: 9 },
  });
  const tail = { text: 'a', minTokens: 0 };
  const options = { cases: [...Array.from({ length: 31 }, (_, i) => ({
    text: '\u20ac'.repeat(160), minTokens: 0, ...(i < 4 ? { atOrAfter: 0 } : {}),
  })), tail] };
  const size = () => Buffer.byteLength(`${JSON.stringify(sample(options))}\n`);
  const missing = MAX_RECORD_BYTES - size();
  tail.text += '\u20ac'.repeat(Math.floor(missing / 3)) + 'a'.repeat(missing % 3);
  assert.equal(size(), MAX_RECORD_BYTES);
  await assert.rejects(ninth.publish(null, { presentation: options }), /limit reserved/);
  options.cases.splice(-1);
  assert.equal(await ninth.publish(null, { presentation: options }), 'published');
  const successor = await open(home);
  assert.equal(await successor.publish('New result'), 'published');
  assert.equal(await label(home), 'New result');
});

test('ordered presentation evaluates stable input facts without needing a provider update', async t => {
  const home = await homeFor(t);
  const publisher = createPublisher({ home, ...settings, section: 'activity' });
  const input = { session_id: sessionId, context_window: { displayed_context_limit: 1000 } };
  const draw = async (tokens, now, limit = 1000) => (await render({
    ...input, context_window: { current_context_tokens: tokens, displayed_context_limit: limit },
  }, { home, now: () => now, timeout: 5000 })).line;
  const activity = createPublisher({ home, ...settings, provider: 'example.build', section: 'activity' });
  await publisher.publish(null, { presentation: { requireUsage: true, cases: [
    { minTokens: 100, maxTokensExclusive: 200, before: 50, text: 'Wait until 09:30' },
    { minTokens: 200, before: 50, text: 'Threshold passed first' },
    { minTokens: 100, atOrAfter: 50, text: 'Ready' },
    { text: 'Target: 100' },
  ] } });
  assert.equal(await draw(undefined, 40), '');
  assert.equal(await draw(99, 40), 'tokens: 99 (\u001b[37m10%\u001b[39m) | Target: 100');
  assert.equal(await draw(100, 49), 'tokens: 100 (\u001b[37m10%\u001b[39m) | Wait until 09:30');
  assert.equal(await draw(200, 49), 'tokens: 200 (\u001b[37m20%\u001b[39m) | Threshold passed first');
  assert.equal(await draw(200, 50), 'tokens: 200 (\u001b[37m20%\u001b[39m) | Ready');
  assert.throws(() => publisher.publish(null, { presentation: { cases: [{ minTokens: 2, maxTokensExclusive: 2, text: 'Invalid' }] } }), /Invalid contributor/);
  const sparse = [{ text: 'Valid' }];
  sparse.length = 2;
  assert.throws(() => publisher.publish(null, { presentation: { cases: sparse } }), /Invalid contributor/);
  await activity.publish('Building');
  assert.equal(await draw(200, 50, null), 'Building');
});
