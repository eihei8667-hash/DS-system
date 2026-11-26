import assert from 'node:assert/strict';
import test from 'node:test';
import { QQAdapter } from '../adapters/qq.mjs';
import { Brain } from '../core/brain.mjs';
import { loadConfig } from '../core/config.mjs';
import { callsForReply } from '../core/conversation-policy.mjs';
import { parseDerived } from '../core/derived-memory.mjs';
import { Memory } from '../core/memory.mjs';
import { Sessions } from '../core/sessions.mjs';
import { Store } from '../core/store.mjs';

const start = Date.parse('2026-11-26T12:00:00Z');
const minute = 60_000;

test('default budgets distinguish private, group and task contexts and use the measured daily targets', () => {
  const config = loadConfig({ env: {} });
  const sessions = new Sessions(null, config.sessions);
  assert.equal(sessions.budgetFor({ platform: 'qq', conversationId: 'private:42' }), 16000);
  assert.equal(sessions.budgetFor({ platform: 'qq', conversationId: 'group:42' }), 8000);
  assert.equal(sessions.budgetFor({ platform: 'wechat-personal', conversationId: 'alias', chatKind: 'group' }), 8000);
  assert.equal(sessions.budgetFor({ platform: 'bili', conversationId: 'comment:1:2:3' }), 8000);
  assert.equal(sessions.budgetFor({}, 'task'), 12000);
  assert.deepEqual(Object.values(config.automation).slice(-4), [300, 6000000, 200, 24]);
  assert.equal(config.qq.endpoint, 'http://127.0.0.1:3000');
  assert.equal(config.qq.eventWebSocket, 'ws://127.0.0.1:3001');
});

test('continuous replies can rotate without extraction and only one idle extraction covers both windows', async () => {
  let time = start;
  const now = () => time;
  const store = new Store(':memory:', { now });
  let extracts = 0;
  let replies = 0;
  const charges = [];
  const brain = new Brain({
    store, sessions: new Sessions(store, { tokenBudget: 750, maxReplyTokens: 80 }), memory: new Memory(store, { now }),
    adapters: { qq: { send: async () => ({ id: '1234' }) } }, clock: now, persona: '同一人格', deriveOnIdle: true,
    automation: { isPaused: () => false, quietDelay: () => 0, reserve: reservation => charges.push(reservation) },
    model: { async generate(messages, options) {
      options.beforeRequest();
      if (!options.json) { replies += 1; return { text: '同一个我' }; }
      extracts += 1;
      const { evidence } = JSON.parse(messages.at(-1).content);
      assert.equal(evidence.length, 2);
      return { text: JSON.stringify({ entries: [{
        kind: 'pending', title: '核对计划', value: '等确认下一步', sources: evidence.map(row => row.source)
      }] }) };
    } }
  });
  try {
    const scope = { platform: 'qq', conversationId: 'private:1122', actorId: '1122', media: [] };
    brain.receive({ ...scope, id: '1', occurredAt: new Date(time).toISOString(), text: 'a'.repeat(550) });
    await brain.step();
    await brain.step();
    const first = store.activeSession(scope);
    time += minute;
    brain.receive({ ...scope, id: '2', occurredAt: new Date(time).toISOString(), text: 'b'.repeat(550) });
    await brain.step();
    await brain.step();
    assert.notEqual(store.activeSession(scope), first);
    time += 29 * minute;
    await brain.step();
    assert.equal(extracts, 0);
    assert.equal(replies, 2);
    time += minute;
    await brain.step();
    assert.equal(extracts, 1);
    assert.equal(store.activeSession(scope), null);
    assert.equal(store.derivedFor(scope).pending[0].title, '核对计划');
    time += 31 * minute;
    await brain.step();
    assert.equal(extracts, 1);
    assert.equal(charges.filter(charge => charge.requests).length, 3);
  } finally { store.close(); }
});

test('new queued activity during idle extraction keeps the current window open', async () => {
  let time = start;
  const now = () => time;
  const store = new Store(':memory:', { now });
  try {
    const scope = { platform: 'qq', conversationId: 'private:1234', actorId: '1234', media: [] };
    const event = (id, text) => ({ ...scope, id, text, occurredAt: new Date(time).toISOString() });
    const brain = new Brain({
      store, sessions: new Sessions(store), memory: new Memory(store, { now }), clock: now, persona: '同一人格',
      deriveOnIdle: true, adapters: { qq: { send: async () => ({ id: '123' }) } },
      automation: { isPaused: () => false, quietDelay: () => 0, reserve() {} },
      model: { async generate(_messages, options) {
        options.beforeRequest();
        if (!options.json) return { text: '已经记下' };
        brain.receive(event('2', '刚才还有一件事'));
        return { text: '{"entries":[]}' };
      } }
    });
    brain.receive(event('1', '你好'));
    await brain.step();
    await brain.step();
    const current = store.activeSession(scope);
    time += 30 * minute;
    await brain.step();
    assert.equal(store.activeSession(scope), current);
    assert.equal(store.status().queued, 1);
  } finally { store.close(); }
});

test('semantic match can close a pending item with a different title and never updates other scopes', () => {
  let time = start;
  const store = new Store(':memory:', { now: () => time });
  try {
    const scope = { platform: 'qq', conversationId: 'private:1234', actorId: '1234', media: [] };
    const first = store.ingest({ ...scope, id: '1', occurredAt: new Date(time).toISOString(), text: '晚上把回执给我' }, { observe: true });
    store.openSession(scope, null);
    assert.equal(store.finishIdle(store.idleWindow(0, ['qq']), [{
      kind: 'pending', title: '晚间凭据', value: '等确认回执', state: 'open', sources: [first.episodeId]
    }], 1), true);
    time += minute;
    const second = store.ingest({ ...scope, id: '2', occurredAt: new Date(time).toISOString(), text: '按约交接已完成' }, { observe: true });
    const candidate = store.idleMemoryCandidates(scope);
    const entry = { kind: 'pending', title: '交接流程收尾', value: '已收到回执', state: 'closed',
      sources: [second.episodeId], match: candidate[0].id };
    const reply = JSON.stringify({ entries: [entry] });
    const parsed = parseDerived(reply, new Set([second.episodeId]), candidate);
    store.openSession(scope, null);
    assert.equal(store.finishIdle(store.idleWindow(0, ['qq']), parsed, 1), true);
    assert.deepEqual(store.derivedFor(scope).pending, []);
    assert.equal(store.idleMemoryCandidates(scope).length, 1);
    assert.equal(parseDerived(reply, new Set([second.episodeId]), [])[0].match, undefined);
    assert.deepEqual(store.idleMemoryCandidates({ ...scope, conversationId: 'private:9999' }), []);
  } finally { store.close(); }
});

test('SnowLuma array preserves large IDs, spacing, media type and reference without keeping a signed URL', async () => {
  const text = '\n第一行\n  第二行\n\n**Markdown** 和 `行内代码`\n';
  const url = 'https://multimedia.nt.qq.com.cn/download?rkey=fixture-only';
  let downloads = 0;
  const adapter = new QQAdapter({ endpoint: 'http://127.0.0.1:3000', selfId: '100001', accessToken: 'fixture-token',
    mediaOrigins: ['https://multimedia.nt.qq.com.cn'],
    mediaStore: { async download() { downloads += 1; return { id: 'a'.repeat(64), mime: 'image/png', size: 20 }; } }
  });
  const image = { type: 'image', data: { url, sub_type: 0, file_size: '123456', summary: '[图像说明]' } };
  const event = await adapter.normalize({
    time: 1794657000, self_id: 100001, post_type: 'message', message_type: 'group', message_id: 4000000001,
    real_id: 4000000001, message_seq: 12345, user_id: 200002, group_id: 900000001, raw_message: '不用于拼提示',
    message: [{ type: 'reply', data: { id: '4000000000' } }, { type: 'at', data: { qq: '100001' } },
      { type: 'text', data: { text } }, image, image]
  });
  assert.equal(event.text, text);
  assert.equal(event.replyTo, '4000000000');
  assert.equal(event.id, '4000000001');
  assert.equal(event.messageSequence, '12345');
  assert.deepEqual(event.segments.map(segment => segment.type), ['reply', 'at', 'text', 'image', 'image']);
  assert.equal(event.segments[3].subType, 0);
  assert.equal(event.segments[3].declaredBytes, 123456);
  assert.equal(event.media.length, 1);
  assert.equal(downloads, 1);
  assert.doesNotMatch(JSON.stringify(event), /rkey|不用于拼提示|图像说明/);
});

test('personal WeChat group wake policy is decided centrally without mutating the event', () => {
  const policy = { personalChats: new Map([['demo', ['小鱼']]]), quotedBotMessage: () => false };
  const event = { platform: 'wechat-personal', conversationId: 'demo', chatKind: 'group', text: '  @小鱼，来看' };
  assert.equal(callsForReply(event, policy), true);
  assert.equal(callsForReply({ ...event, text: '小鱼儿来了' }, policy), false);
  assert.equal(event.text, '  @小鱼，来看');
});
