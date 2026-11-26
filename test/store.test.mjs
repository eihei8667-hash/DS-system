import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Memory } from '../core/memory.mjs';
import { Sessions } from '../core/sessions.mjs';
import { Store } from '../core/store.mjs';

const start = Date.parse('2025-01-02T00:00:00.000Z');

function makeEvent(id, overrides = {}) {
  return {
    platform: 'qq',
    id,
    conversationId: 'room-example',
    actorId: 'actor-example',
    occurredAt: new Date(start).toISOString(),
    text: '原文内容',
    media: [],
    ...overrides,
  };
}

function temporaryStore(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ds-store-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'brain.sqlite');
}

test('event deduplication preserves exact original input and persists across restart', t => {
  const filename = temporaryStore(t);
  const input = makeEvent('event-example', { text: '保留空格  \r\n\n换行\u0000末尾🙂  ', metadata: { example: true } });
  let store = new Store(filename);
  const original = store.ingest(input);
  assert.ok(original.accepted);
  assert.deepEqual(store.ingest({ ...input, text: 'edited' }), { ...original, accepted: false });
  assert.ok(store.ingest({ ...input, platform: 'bili' }).accepted);
  assert.ok(store.ingest({ ...input, conversationId: 'example-other-room' }).accepted);
  store.close();

  store = new Store(filename);
  try {
    assert.deepEqual(store.ingest(input), { ...original, accepted: false });
    assert.deepEqual(store.claim().event, input);
    const scope = { platform: input.platform, conversationId: input.conversationId };
    assert.equal(store.operatorRecall({ scopes: [scope] })[0].text, input.text);
    assert.equal(store.status().planning, 1);
    assert.equal(store.status().queued, 2);
    assert.doesNotMatch(JSON.stringify(store.exportEpisodes()), /room-example|actor-example|event-example|原文/u);
  } finally {
    store.close();
  }
});

test('known retry and scheduling deferral keep FIFO per conversation without burning deferral attempts', () => {
  let now = start;
  const store = new Store(':memory:', { now: () => now });
  try {
    const one = store.ingest(makeEvent('one')).episodeId;
    const two = store.ingest(makeEvent('two')).episodeId;
    const outside = store.ingest(makeEvent('other', { conversationId: 'room-other' })).episodeId;
    assert.equal(store.claim().attempts, 1);
    assert.ok(store.defer(one, 30_000));
    assert.equal(store.claim().episodeId, outside);
    assert.ok(store.skip(outside, 'QUIET'));
    assert.equal(store.claim(), null);
    now += 30_000;
    assert.equal(store.claim().attempts, 1);
    const reply = { text: '原样\n回复' };
    assert.ok(store.prepare(one, reply));
    assert.equal(store.claim().sendAttempts, 1);
    assert.ok(store.defer(one, 60_000));
    assert.equal(store.claim(), null);
    now += 60_000;
    const reopened = store.claim();
    assert.equal(reopened.episodeId, one);
    assert.deepEqual(reopened.reply, reply);
    assert.equal(reopened.sendAttempts, 1);
    assert.ok(store.fail(one, 'OVERLOAD', { retryMs: 2_000 }));
    assert.equal(store.claim(), null);
    now += 2_000;
    assert.equal(store.claim().sendAttempts, 2);
    assert.ok(store.sent(one, { id: 'receipt-example', other: 'not-persisted' }));
    assert.equal(store.claim().episodeId, two);
    assert.ok(store.prepare(two, { text: 'policy will change before send' }));
    assert.equal(store.claim().stage, 'sending');
    assert.ok(store.skip(two, 'DELIVERY_DISABLED_OR_EXPIRED'));
    assert.equal(store.status().sending, 0);
    assert.equal(store.sent(one, 'another'), false);
  } finally {
    store.close();
  }
});

test('crash recovery resumes planning and quarantines ambiguous sends until reconciliation', t => {
  const filename = temporaryStore(t);
  let store = new Store(filename);
  const sentMaybe = store.ingest(makeEvent('maybe-delivered')).episodeId;
  const next = store.ingest(makeEvent('next')).episodeId;
  const planning = store.ingest(makeEvent('other', { conversationId: 'room-other' })).episodeId;
  assert.equal(store.claim().episodeId, sentMaybe);
  assert.ok(store.prepare(sentMaybe, { text: 'original planned reply' }));
  assert.equal(store.claim().stage, 'sending');
  assert.equal(store.claim().episodeId, planning);
  store.close();

  store = new Store(filename);
  try {
    assert.deepEqual(store.recover(), { resumed: 1, quarantined: 1 });
    assert.deepEqual(store.deliveryIssues(), [{ episodeId: sentMaybe, stage: 'ambiguous', attempts: 1, sendAttempts: 1 }]);
    assert.equal(store.claim().episodeId, planning);
    assert.ok(store.skip(planning));
    assert.equal(store.claim(), null);
    assert.equal(store.recentEpisodes(makeEvent('query'), next, 1)[0].reply, null);
    assert.ok(store.resolve(sentMaybe, 'sent'));
    assert.equal(store.status().sent, 1);
    assert.equal(store.recentEpisodes(makeEvent('query'), next, 1)[0].reply.text, 'original planned reply');
    assert.equal(store.claim().episodeId, next);
  } finally {
    store.close();
  }
});

test('Chinese keyword and vector recall combine with scoped raw memories and facts', () => {
  const store = new Store(':memory:', { now: () => start });
  try {
    const old = store.ingest(makeEvent('old', { text: '他上次点了桂花乌龙', occurredAt: '2024-12-01T00:00:00.000Z' }), { historical: true, reply: { text: '玫瑰蜜酒也不错' } }).episodeId;
    const recent = store.ingest(makeEvent('recent', { text: '他刚刚提到另一件事' }), { historical: true }).episodeId;
    store.ingest(makeEvent('private-qq', { conversationId: 'private-example', text: '桂花乌龙与玫瑰蜜酒' }), { historical: true });
    store.ingest(makeEvent('private-bili', { platform: 'bili', text: '桂花乌龙与玫瑰蜜酒' }), { historical: true });
    store.putFact({ platform: 'qq', conversationId: 'room-example', key: 'room-fact', value: '这里喜欢茶' });
    store.putFact({ platform: 'bili', conversationId: 'room-example', key: 'private-fact', value: '另一平台的私事' });
    store.putFact({ global: true, key: 'safe-global', value: '已批准的公共事实' });
    const query = makeEvent('new', { text: '今天要喝桂花乌龙。' });
    const next = store.ingest(query).episodeId;
    const memory = new Memory(store, { recentLimit: 1, now: () => start });
    const recall = memory.recall(query, { beforeId: next });
    assert.deepEqual(recall.recent.map(episode => episode.episodeId), [recent]);
    assert.deepEqual(recall.related.map(episode => episode.episodeId), [old]);
    assert.deepEqual(recall.facts.map(fact => fact.key), ['room-fact', 'safe-global']);
    assert.equal(recall.related[0].reply.text, '玫瑰蜜酒也不错');
    memory.recordUse(recall.related);
    const replyQuery = memory.recall({ ...query, text: '玫瑰蜜酒' }, { beforeId: next });
    assert.equal(replyQuery.related[0].episodeId, old);
    assert.equal(replyQuery.related[0].recallCount, 1);
    assert.ok(new Memory(store, { recentLimit: 0 }).recall({ ...query, text: '桂花' }, { beforeId: next }).related.length);
    assert.equal(store.status().queued, 1);
  } finally {
    store.close();
  }
});

test('session rollover preserves sealed raw turns and only includes scoped, budgeted context', () => {
  const store = new Store(':memory:');
  try {
    const memory = new Memory(store);
    const sessions = new Sessions(store, { tokenBudget: 700, maxReplyTokens: 80, openingRecent: 2 });
    const originalUser = 'line of history\n'.repeat(27) + '末尾原样  ';
    const originalReply = 'long historical response\n'.repeat(10) + '\n';
    const event = makeEvent('original', { text: originalUser });
    const old = store.ingest(event).episodeId;
    store.claim();
    const first = sessions.plan(event, { episodeId: old, systemPrompt: 'personality' });
    assert.equal(first.messages.at(-1).content, originalUser);
    store.prepare(old, { text: originalReply }, first.sessionId);
    store.claim();
    store.sent(old, 'receipt');

    store.ingest(makeEvent('historical-opener', { text: '上次原话\n第三行' }), { historical: true });
    const nextEvent = makeEvent('new', {
      text: '新消息，还是继续。',
      mentions: [{ actorId: 'account-secret-example', isSelf: true }],
      segments: [{ type: 'image', url: 'https://example.invalid/credential-example' }],
    });
    const next = store.ingest(nextEvent).episodeId;
    store.claim();
    const second = sessions.plan(nextEvent, { episodeId: next, systemPrompt: 'personality', recall: memory.recall(nextEvent, { beforeId: next }) });
    assert.notEqual(second.sessionId, first.sessionId);
    assert.equal(second.rotated, true);
    assert.equal(second.messages.at(-1).content, nextEvent.text);
    assert.ok(second.estimatedTokens + 80 <= 700);
    assert.match(second.messages[1].content, /上次原话\\n第三行/u);
    assert.match(second.messages[1].content, /"mentionedBot":true/u);
    assert.doesNotMatch(JSON.stringify(second.messages), /account-secret-example|credential-example|room-example|actor-example/u);
    const archived = store.sessionTurns(event, first.sessionId);
    assert.equal(archived[0].event.text, originalUser);
    assert.equal(archived[0].reply.text, originalReply);
    assert.throws(() => store.prepare(next, { text: 'attempted old session modification' }, first.sessionId), /Session is unavailable/);
    assert.equal(store.status().planning, 1);
    assert.throws(
      () => sessions.plan({ ...nextEvent, text: '超'.repeat(500) }, { episodeId: next, systemPrompt: 'personality' }),
      { code: 'INPUT_OVER_BUDGET' },
    );
    assert.throws(
      () => sessions.plan(nextEvent, { episodeId: next, systemPrompt: 'personality', visionReserve: 600 }),
      { code: 'INPUT_OVER_BUDGET' },
    );
  } finally {
    store.close();
  }
});

test('image-only events retain empty originals and use a neutral nonempty model prompt', () => {
  const store = new Store(':memory:');
  try {
    const event = makeEvent('image-only', { text: '', segments: [{ type: 'image' }] });
    const { episodeId } = store.ingest(event);
    assert.equal(store.claim().event.text, '');
    const plan = new Sessions(store).plan(event, { episodeId, systemPrompt: 'test persona', visionReserve: 1_500 });
    assert.equal(plan.messages.at(-1).content, '（这条消息没有文字。）');
    assert.match(plan.messages[1].content, /"image":1/u);
    assert.ok(plan.estimatedTokens > 1_500);
  } finally {
    store.close();
  }
});

test('operator retry after sealing adds confirmed reply to memory without changing sealed windows', () => {
  const store = new Store(':memory:');
  try {
    const event = makeEvent('retry-old');
    const oldSession = store.openSession(event, null);
    const { episodeId } = store.ingest(event);
    store.claim();
    store.prepare(episodeId, { text: '原样回复' }, oldSession);
    store.claim();
    store.fail(episodeId, 'REJECTED');
    const newSession = store.openSession(event, oldSession);
    assert.ok(store.retry(episodeId));
    assert.equal(store.claim().stage, 'sending');
    assert.ok(store.sent(episodeId));
    assert.deepEqual(store.sessionTurns(event, oldSession), []);
    assert.deepEqual(store.sessionTurns(event, newSession), []);
    assert.equal(store.recentEpisodes(event, undefined, 1)[0].reply.text, '原样回复');
  } finally {
    store.close();
  }
});
