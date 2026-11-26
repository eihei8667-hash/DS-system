import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { link, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireWorker } from '../core/automation.mjs';
import { Store } from '../core/store.mjs';
import { migrate } from '../tools/migrate.mjs';

const conversation = 'private:90001';
const actorId = '90001';
const at = '2026-05-10T09:30:00.123Z';
const original = '  迁移示例原文\n\n细节不变 🐟 ';
const reaction = '  示例反应\n保留两行 ';
const inboxRecord = { at, text: original, senderId: actorId, private: true, kind: 'private' };
const cardRecord = { createdAt: at, text: original, speaker: '示例人物', private: true, conversationKey: conversation,
  platform: 'qq', botReply: reaction };
const legacyLine = (...rows) => rows.map(row => JSON.stringify(row)).join('\n');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ds-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, 'state', 'brain.sqlite');
  const source = join(dir, 'archive.jsonl');
  const options = { source, format: 'full-jsonl', platform: 'qq', conversation, db };
  return { dir, source, db, options };
}

test('migration dry run leaves source and destination untouched and skips other scopes and sensitive rows', async (t) => {
  const { source, db, options } = await fixture(t);
  const bytes = Buffer.from(`${legacyLine(cardRecord, { ...cardRecord, platform: 'bili' },
    { ...cardRecord, conversationKey: 'private:90002' }, { ...cardRecord, sensitive: true },
    { ...cardRecord, isSelf: true }, { ...cardRecord, createdAt: 'invalid' })}\n{invalid}\n\n`);
  await writeFile(source, bytes);
  assert.deepEqual(await migrate(options), { mode: 'dry-run', seen: 7, eligible: 1, imported: 0, duplicate: 0,
    invalid: 2, outsideScope: 4, outsideDates: 0, tooLarge: 0 });
  await assert.rejects(stat(db), { code: 'ENOENT' });
  assert.deepEqual(await readFile(source), bytes);
  await assert.rejects(migrate({ ...options, conversation: 'global' }), { migrationCode: 'INVALID_OPTIONS' });
  const utility = fileURLToPath(new URL('../tools/migrate.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [utility, '--source', source, '--format', 'full-jsonl', '--platform', 'qq',
    '--conversation', conversation], { encoding: 'utf8' });
  assert.doesNotMatch(output, /迁移示例原文|示例人物|90001|archive\.jsonl/);
});

test('historical import is idempotent across card and inbox and preserves exact original and reaction', async (t) => {
  const { dir, source, db, options } = await fixture(t);
  const inbox = join(dir, 'memory-inbox.jsonl');
  await writeFile(source, legacyLine(cardRecord, cardRecord));
  await writeFile(inbox, legacyLine(inboxRecord, { ...inboxRecord, senderId: '90002' }));
  const first = await migrate({ ...options, apply: true });
  assert.equal(first.imported, 1);
  assert.equal(first.duplicate, 1);
  const second = await migrate({ ...options, apply: true });
  assert.equal(second.imported, 0);
  assert.equal(second.duplicate, 2);
  const inboxOptions = { ...options, source: inbox, format: 'inbox-jsonl', apply: true };
  assert.equal((await migrate(inboxOptions)).outsideScope, 2);
  const replay = await migrate({ ...inboxOptions, assumeInboxQq: true });
  assert.equal(replay.duplicate, 1);
  assert.equal(replay.outsideScope, 1);
  const store = new Store(db);
  try {
    assert.equal(store.claim(), null);
    assert.equal(store.status().skipped, 1);
    const [episode] = store.recentEpisodes({ platform: 'qq', conversationId: conversation }, null, 3);
    assert.equal(episode.event.text, original);
    assert.equal(episode.event.actorId, actorId);
    assert.equal(episode.event.occurredAt, at);
    assert.deepEqual(episode.reply, { text: reaction, media: [] });
    assert.deepEqual(store.recentEpisodes({ platform: 'qq', conversationId: 'private:90002' }, null, 3), []);
  } finally {
    store.close();
  }
});

test('oversized lines are discarded safely and JSON archive, date filters and public feed have explicit scopes', async (t) => {
  const { dir, source, options } = await fixture(t);
  await writeFile(source, Buffer.concat([Buffer.alloc(2 * 1024 * 1024 + 1, 0x61), Buffer.from(`\n${legacyLine(cardRecord)}`)]));
  const streamed = await migrate(options);
  assert.equal(streamed.tooLarge, 1);
  assert.equal(streamed.eligible, 1);
  const json = join(dir, 'memory-card-full.json');
  await writeFile(json, JSON.stringify({ records: [cardRecord, { ...cardRecord, createdAt: '2026-01-01T00:00:00Z' }] }));
  const full = await migrate({ ...options, format: 'full-json', source: json, since: '2026-05-01T00:00:00Z', before: '2026-06-01T00:00:00Z' });
  assert.equal(full.eligible, 1);
  assert.equal(full.outsideDates, 1);
  const feed = { at, text: original, groupId: '90004', senderId: actorId };
  await writeFile(source, legacyLine(feed, { ...feed, groupId: '90002' }, { ...feed, private: true }));
  const publicFeed = await migrate({ ...options, format: 'qq-public-jsonl', conversation: 'group:90004' });
  assert.equal(publicFeed.eligible, 1);
  assert.equal(publicFeed.outsideScope, 2);
});

test('migration refuses concurrent worker, does not write input, and can resume after the worker stops', async (t) => {
  const { dir, source, db, options } = await fixture(t);
  const lock = join(dir, 'worker.sqlite');
  await writeFile(lock, '', { mode: 0o600 });
  await writeFile(source, legacyLine(cardRecord), { mode: 0o600 });
  const release = acquireWorker(lock);
  try {
    await assert.rejects(migrate({ ...options, db: join(dir, 'brain.sqlite'), apply: true }),
      { migrationCode: 'WORKER_ALREADY_RUNNING' });
  } finally {
    release();
  }
  assert.equal(await readFile(source, 'utf8'), legacyLine(cardRecord));
  assert.equal((await migrate({ ...options, db, apply: true })).imported, 1);

  const aliased = join(dir, 'alias.sqlite');
  await link(source, aliased);
  await assert.rejects(migrate({ ...options, db: aliased, apply: true }), { migrationCode: 'DB_UNSAFE_FILE' });
  assert.equal(await readFile(source, 'utf8'), legacyLine(cardRecord));
});
