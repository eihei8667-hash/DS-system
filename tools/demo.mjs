import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Automation } from '../core/automation.mjs';
import { Brain } from '../core/brain.mjs';
import { Memory } from '../core/memory.mjs';
import { Sessions } from '../core/sessions.mjs';
import { Store } from '../core/store.mjs';

const persona = readFileSync(new URL('../core/persona.md', import.meta.url), 'utf8').trim();
const directory = mkdtempSync(join(tmpdir(), 'ds-offline-demo-'));
const now = Date.now();
const prompts = [];
const sent = [];
const answer = '  **收到了。**\n\n这里保留换行。  ';
const adapter = {
  async send(event, reply) {
    sent.push({ platform: event.platform, text: reply.text });
    return { id: 'demo-receipt' };
  }
};

function example(platform, id, text) {
  return {
    platform, id, text, conversationId: 'demo-room', actorId: 'demo-participant',
    occurredAt: new Date(now).toISOString(), media: []
  };
}

let store;
let automation;
try {
  store = new Store(join(directory, 'brain.sqlite'), { now: () => now });
  automation = new Automation(join(directory, 'usage.sqlite'), {
    timezone: 'UTC', quietHours: null, modelRequestsPerDay: 6, estimatedTokensPerDay: 10000, sendsPerDay: 6
  }, () => now);
  const brain = new Brain({
    store, automation, persona,
    memory: new Memory(store, { now: () => now }),
    sessions: new Sessions(store, { tokenBudget: 4000, maxReplyTokens: 128 }),
    model: {
      async generate(messages, { beforeRequest }) {
        await beforeRequest();
        prompts.push(messages);
        return { text: answer, media: [] };
      }
    },
    adapters: { qq: adapter, bili: adapter, wechat: adapter },
    clock: () => now
  });

  const first = example('qq', 'demo-one', '今天把桂花乌龙留到晚上。');
  assert.equal(brain.ingest(first).accepted, true);
  assert.equal(brain.ingest(first).accepted, false);
  const { episodeId } = brain.ingest(example('bili', 'demo-one', '收到一条演示评论。'));
  brain.ingest(example('wechat', 'demo-one', '收到一条演示公众号消息。'));
  brain.ingest(example('qq', 'demo-two', '还记得我们留的茶吗？'));
  for (let step = 0; step < 3; step += 1) assert.equal(await brain.step(), true);
  assert.deepEqual(sent.map(entry => entry.platform), ['qq']);
  assert.deepEqual(store.pendingReviews().map(row => ({ ...row })), [{ episodeId, platform: 'bili' }]);
  assert.equal(store.reviewReply(episodeId, true), true);
  for (let step = 0; step < 5; step += 1) assert.equal(await brain.step(), true);
  assert.equal(await brain.step(), false);

  assert.deepEqual(sent.map(entry => entry.platform), ['qq', 'bili', 'wechat', 'qq']);
  assert.ok(sent.every(entry => entry.text === answer));
  assert.ok(prompts.every(messages => messages[0].content === persona));
  assert.doesNotMatch(JSON.stringify(prompts[1]), /桂花乌龙/u);
  assert.doesNotMatch(JSON.stringify(prompts[2]), /桂花乌龙/u);
  assert.match(JSON.stringify(prompts[3]), /桂花乌龙/u);
  console.log('离线演示通过。三个平台共享同一人格，重复事件只处理一次，会话记忆按授权范围隔离。');
  console.log(JSON.stringify(store.exportEpisodes()));
} finally {
  try {
    automation?.close();
  } finally {
    try {
      store?.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
