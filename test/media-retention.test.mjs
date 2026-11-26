import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MediaStore } from '../adapters/media.mjs';
import { mediaStatus } from '../core/media-retention.mjs';

const day = 86_400_000;
const sample = value => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, value]);
const event = (id, conversationId, ...media) => ({ platform: 'qq', id, conversationId, media });

async function fixture(t, options = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'ds-media-retention-'));
  const directory = join(folder, 'media');
  const stateFile = join(folder, 'media.sqlite');
  let now = Date.now();
  const logEntries = [];
  let subject;
  t.after(async () => {
    subject?.close();
    await rm(folder, { force: true, recursive: true });
  });
  return {
    directory, stateFile, logEntries, clock: () => now,
    advance: delta => { now += delta; },
    open(legacy) {
      subject?.close();
      subject = new MediaStore(directory, { retention: { stateFile, retentionDays: 1,
        conversationBytes: 60, globalBytes: 72, pendingMs: 2000, now: () => now,
        log: (...record) => logEntries.push(record), ...options } });
      subject.initialize(legacy);
      return subject;
    }
  };
}

test('media expiry preserves later independent references to shared content and does not revive an expired event', async t => {
  const local = await fixture(t);
  let store = local.open();
  const retained = await store.put(sample(1));
  const earlier = event('first', 'private:11111', retained);
  store.retain(earlier);
  local.advance(day / 2);
  const later = event('second', 'private:22222', await store.put(sample(1)));
  store.retain(later);
  assert.equal(store.status().files, 1);
  local.advance(day / 2 + 1);
  await store.sweep();
  assert.deepEqual(store.scopeAvailable(earlier), []);
  assert.deepEqual(store.scopeAvailable(later), [retained]);
  store = local.open([earlier, later]);
  assert.deepEqual(store.scopeAvailable(earlier), []);
  assert.deepEqual(store.scopeAvailable(later), [retained]);
  local.advance(day);
  await store.sweep();
  await assert.rejects(store.read(retained.id), { code: 'media.not-found' });
  assert.equal(mediaStatus(local.stateFile).removedFiles, 1);
  assert.doesNotMatch(JSON.stringify(local.logEntries), /private:|first|second|[a-f0-9]{64}/);
});

test('per-conversation quota evicts oldest logical content while preserving other conversation copies', async t => {
  const local = await fixture(t, { conversationBytes: 9 });
  const store = local.open();
  const one = await store.put(sample(1));
  const named = event('older', 'private:11111', one);
  const elsewhere = event('different', 'private:22222', one);
  store.retain(named);
  store.retain(elsewhere);
  local.advance(1);
  const two = await store.put(sample(2));
  const recent = event('newer', 'private:11111', two);
  store.retain(recent);
  assert.deepEqual(store.scopeAvailable(named), []);
  assert.deepEqual(store.scopeAvailable(elsewhere), [one]);
  assert.deepEqual(store.scopeAvailable(recent), [two]);
  assert.equal(store.status().bytes, 18);
  assert.ok(local.logEntries.some(([name, record]) => name === 'media_evicted' && record.reason === 'conversation_quota'));
});

test('global quota removes least-referenced content and bounds transient unassigned bytes', async t => {
  const local = await fixture(t, { conversationBytes: 18, globalBytes: 18, pendingBytes: 18 });
  const store = local.open();
  const frequent = await store.put(sample(1));
  const low = await store.put(sample(2));
  await assert.rejects(store.put(sample(3)), { code: 'MEDIA_QUOTA_PENDING' });
  const a = event('earlier', 'room:a', frequent);
  const b = event('also', 'room:b', frequent);
  const c = event('single', 'room:c', low);
  for (const item of [a, b, c]) store.retain(item);
  const latest = await store.put(sample(3));
  assert.equal(store.status().bytes, 18);
  assert.deepEqual(store.scopeAvailable(a), [frequent]);
  assert.deepEqual(store.scopeAvailable(c), []);
  assert.equal(store.status().pendingFiles, 1);
  local.advance(2001);
  await store.sweep();
  assert.equal(store.status().bytes, 9);
  await assert.rejects(store.read(latest.id), { code: 'media.not-found' });
});

test('legacy content-addressed files are adopted into existing event scopes before cleanup', async t => {
  const local = await fixture(t);
  const legacy = new MediaStore(local.directory);
  const image = await legacy.put(sample(1));
  const recent = { ...event('legacy', 'group:33333', image), recordedAt: new Date(local.clock() - day / 2).toISOString() };
  const store = local.open([recent]);
  assert.deepEqual(store.scopeAvailable(recent), [image]);
  assert.deepEqual(store.scopeAvailable({ ...recent, conversationId: 'group:77777' }), []);
  assert.deepEqual((await store.read(image.id)).bytes, sample(1));
});
