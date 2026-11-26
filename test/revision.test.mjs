import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { QQOfficialAdapter } from '../adapters/qq-official.mjs';
import { startOneBotEvents } from '../adapters/onebot-events.mjs';
import { WeChatPersonalAdapter } from '../adapters/wechat-personal.mjs';
import { loadConfig } from '../core/config.mjs';
import { operationError } from '../core/errors.mjs';
import { deliver, PlatformSocket, splitText } from '../core/socket.mjs';
import { Store } from '../core/store.mjs';
import { TaskScheduler } from '../core/tasks.mjs';
import { startPanel } from '../panel/server.mjs';
import { migrate } from '../tools/migrate.mjs';
import { migrateBili } from '../tools/migrate-bili.mjs';
import { BiliDiscovery } from '../core/bili-tasks.mjs';

test('official QQ verifies raw webhook bytes and sends exact text directly to the official sandbox', async () => {
  const calls = [];
  const time = Date.now();
  const client = new QQOfficialAdapter({ appId: '199991', secret: 'fixture-official-qq-private-value', sandbox: true,
    clock: () => time, fetchImpl: async (url, headers) => {
      calls.push({ url, ...headers });
      return Response.json(calls.length === 1 ? { access_token: 'fixture-token-approval', expires_in: 7200 } : { id: 'fixture_receipt' });
    } });
  const payload = { op: 0, t: 'C2C_MESSAGE_CREATE', d: {
    id: 'fixture_event', timestamp: new Date(time).toISOString(), author: { user_openid: 'fixture_user' }, content: '首行\n  **二行**'
  } };
  const raw = Buffer.from(JSON.stringify(payload));
  const now = String(Math.floor(time / 1000));
  const header = { 'x-signature-timestamp': now, 'x-signature-ed25519': sign(
    null, Buffer.concat([Buffer.from(now), raw]), client.privateKey).toString('hex') };
  assert.throws(() => client.authenticate(Buffer.concat([raw, Buffer.from(' ')]), header), { code: 'QQ_OFFICIAL_SIGNATURE' });
  const event = await client.normalize(client.authenticate(raw, header).packet, { authorize: () => true });
  assert.equal(event.text, payload.d.content);
  await client.send(event, { text: event.text, media: [] });
  assert.equal(calls[1].url, 'https://sandbox.api.sgroup.qq.com/v2/users/fixture_user/messages');
  assert.equal(JSON.parse(calls[1].body).content, payload.d.content);
});

test('personal QQ can subscribe directly to an authenticated local OneBot WebSocket', { timeout: 4000 }, async () => {
  const server = createServer();
  let peer;
  let stop;
  const secret = 'fixture-local-onebot-ws-secret';
  const raw = Buffer.from(JSON.stringify({ text: '甲\n  **乙**' }));
  let receivedToken;
  server.on('upgrade', (request, socket) => {
    peer = socket;
    receivedToken = request.headers.authorization;
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] +
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' +
      accept + '\r\n\r\n');
    socket.write(Buffer.concat([Buffer.from([0x81, raw.length]), raw]));
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const input = await new Promise(resolve => {
      stop = startOneBotEvents({ endpoint: 'ws://127.0.0.1:' + server.address().port, token: secret, log() {},
        adapter: { normalize: async value => value }, brain: { accepts: () => true, receive: resolve } });
    });
    assert.equal(receivedToken, 'Bearer ' + secret);
    assert.equal(input.text, '甲\n  **乙**');
  } finally {
    await stop?.();
    peer?.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

test('socket splits by UTF-8 with exact reassembly and quarantines a partial send', async () => {
  const text = '甲句。\n乙句！ 👩‍💻\n丙句';
  const parts = splitText(text, 15);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every(part => Buffer.byteLength(part) <= 15));
  let attempts = 0;
  const transport = new PlatformSocket({ send() {
    attempts += 1;
    if (attempts === 2) throw Object.assign(new Error('known reject'), { delivery: 'rejected' });
    return { id: 'one' };
  } }, { textBytes: 15, media: false });
  await assert.rejects(deliver(transport, { conversationId: 'room' }, { text }, count => {
    assert.equal(count, parts.length);
  }), { code: 'OUTPUT_PARTIALLY_DELIVERED', delivery: 'ambiguous' });
  assert.equal(attempts, 2);
});

test('memory closes atomically, scopes derived data, and excludes forgotten evidence', () => {
  const store = new Store(':memory:');
  try {
    const event = { platform: 'qq', conversationId: 'private:1111', actorId: '1111', id: '1',
      occurredAt: new Date().toISOString(), text: '还需要写测试', media: [] };
    const { episodeId } = store.ingest(event, { observe: true });
    const first = store.openSession(event, null);
    const entry = { kind: 'pending', title: '补测试', value: '加一条回归测试', state: 'open' };
    const idle = store.idleWindow(0, ['qq']);
    assert.throws(() => store.finishIdle(idle, [{ ...entry, sources: [9999] }], 0.82));
    assert.equal(store.activeSession(event), first);
    assert.equal(store.finishIdle(idle, [{ ...entry, sources: [episodeId] }], 0.82), true);
    const second = store.openSession(event, null);
    assert.notEqual(first, second);
    assert.equal(store.derivedFor(event).pending[0].value, entry.value);
    assert.deepEqual(store.derivedFor({ ...event, conversationId: 'private:2222' }).pending, []);
    store.setForget(episodeId, true);
    assert.deepEqual(store.derivedFor(event).pending, []);
  } finally { store.close(); }
});

test('linked platform identities share only explicitly granted facts, never a private transcript', () => {
  const store = new Store(':memory:');
  try {
    const first = { platform: 'qq', conversationId: 'private:1111', actorId: '1111',
      id: '1', occurredAt: '2026-03-02T01:00:00Z', text: '私聊内容', media: [] };
    const second = { ...first, platform: 'wechat', conversationId: 'fixture-private', actorId: 'fixture-peer' };
    const scope = event => ({ platform: event.platform, conversationId: event.conversationId });
    store.linkActor({ ...first, personId: 'fixture-person' });
    store.linkActor({ ...second, personId: 'fixture-person' });
    store.ingest(first, { observe: true });
    store.putPersonFact({ personId: 'fixture-person', key: '喜欢的回复方式', value: '回答简短一些', scopes: [scope(second)] });
    assert.equal(store.operatorRecall({ scopes: [scope(first)], personId: 'fixture-person', day: '2026-03-02' }).length, 1);
    assert.deepEqual(store.recentEpisodes(second, 999, 10), []);
    assert.deepEqual(store.getFacts(first, 10), []);
    assert.equal(store.getFacts(second, 10)[0].value, '回答简短一些');
    assert.deepEqual(store.getFacts({ ...second, actorId: 'unknown' }, 10), []);
  } finally { store.close(); }
});

test('Bilibili public replies stay queued for exact operator review', () => {
  const store = new Store(':memory:');
  try {
    const event = { platform: 'bili', conversationId: 'comment:1:1234:10', actorId: '1234', id: '1',
      occurredAt: new Date().toISOString(), text: '这条视频挺好', media: [] };
    const { episodeId } = store.ingest(event);
    assert.equal(store.claim().stage, 'planning');
    store.prepare(episodeId, { text: '谢谢分享' }, null, { requiresReview: true });
    assert.equal(store.claim(), null);
    assert.equal(store.pendingReviews()[0].episodeId, episodeId);
    assert.equal(store.reviewReply(episodeId, true), true);
    assert.equal(store.claim().stage, 'sending');
  } finally { store.close(); }
});

test('personal WeChat baseline is stored only after acknowledge and subsequent rows retain raw text', async () => {
  const store = new Store(':memory:');
  try {
    const first = { fingerprint: 'a'.repeat(64), direction: 'incoming', kind: 'text', text: 'older' };
    const second = { fingerprint: 'b'.repeat(64), direction: 'incoming', kind: 'text', text: '  新消息\n原样' };
    let rows = [first];
    const adapter = new WeChatPersonalAdapter({ endpoint: 'http://127.0.0.1:6201', chats: [{ id: 'demo', kind: 'private' }],
      token: 'fixture-only-local-bridge-token-value', cursorStore: store,
      fetchImpl: async () => Response.json({ protocol: 'wechat-personal-atspi-v1', chat: 'demo', ok: true, verified: true, rows }) });
    assert.deepEqual(await adapter.poll(), []);
    assert.equal(store.getPersonalWeChatCursor('demo'), null);
    adapter.ackPoll();
    rows = [first, second];
    const [inbound] = await adapter.poll();
    assert.equal(inbound.text, second.text);
    assert.equal((await adapter.poll())[0].id, inbound.id);
    adapter.ackPoll();
    assert.deepEqual(await adapter.poll(), []);
  } finally { store.close(); }
});

test('panel requires authentication and CSRF, then applies a persisted pause', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ds-panel-'));
  let panel;
  try {
    const config = loadConfig({ env: { DS_PANEL_TOKEN: 'fixture-panel-local-password-value' } });
    config.runtimeDirectory = directory;
    const taskFile = join(directory, 'tasks.sqlite');
    const scheduler = new TaskScheduler(taskFile);
    try {
      scheduler.register('bili.share-delivery', { write: true, run() {
        throw operationError('BILI_SHARE_DELIVERY_FAILED', 'ambiguous');
      } }).define({ id: 'example-share', type: 'bili.share-delivery', intervalMs: 60_000, dailyLimit: 1,
        payload: { group: 'group:123456' } });
      await scheduler.tick();
    } finally { scheduler.close(); }
    if (process.platform !== 'win32') await chmod(taskFile, 0o600);
    panel = await startPanel(config, { port: 0 });
    const origin = 'http://127.0.0.1:' + panel.server.address().port;
    const auth = 'Basic ' + Buffer.from('operator:' + config.secrets.panelToken).toString('base64');
    assert.equal((await fetch(origin + '/api/status')).status, 401);
    const first = await fetch(origin + '/api/status', { headers: { authorization: auth } });
    assert.equal(first.status, 200);
    const { csrf, tasks } = await first.json();
    assert.deepEqual(tasks.issues, [{ runId: 1, type: 'bili.share-delivery', stage: 'ambiguous',
      attempts: 1, code: 'BILI_SHARE_DELIVERY_FAILED' }]);
    assert.doesNotMatch(JSON.stringify(tasks), /group:123456/);
    const page = await fetch(origin + '/', { headers: { authorization: auth } });
    assert.match(await page.text(), /id="task-issues"/);
    const send = originHeader => fetch(origin + '/api/control', { method: 'POST', headers: {
      authorization: auth, origin: originHeader, 'X-DS-CSRF': csrf, 'Content-Type': 'application/json'
    }, body: JSON.stringify({ kind: 'pause', platform: 'qq-official', paused: true }) });
    assert.equal((await send('https://invalid.example')).status, 403);
    assert.equal((await send(origin)).status, 200);
    const result = await (await fetch(origin + '/api/status', { headers: { authorization: auth } })).json();
    assert.equal(result.pauses['qq-official'], true);
  } finally {
    await panel?.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('actual legacy QQ JSON and dated Markdown shapes import without replays', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ds-state-shape-'));
  try {
    const source = join(directory, 'state.json');
    const db = join(directory, 'brain.sqlite');
    const item = { seq: 1, messageId: '-41', userId: '1234', text: 'rendered [图片]', plain: '  原话\n',
      time: Date.parse('2026-03-02T01:00:00Z'), isSelf: false, media: [{ kind: 'image', url: 'https://private.invalid/' }] };
    await writeFile(source, JSON.stringify({ paused: false, conversations: { 'private:1234': {
      recentMessages: [item], unread: [item], agentToken: 'fixture-ignored-state'
    } } }));
    const opts = { source, format: 'qq-social-state', platform: 'qq', conversation: 'private:1234', db };
    assert.equal((await migrate(opts)).duplicate, 1);
    assert.equal((await migrate({ ...opts, apply: true })).imported, 1);
    const diary = join(directory, 'diary.md');
    await writeFile(diary, '## 2026-03-02 夜\n\n第一段\n\n第二段\n');
    assert.equal((await migrate({ source: diary, format: 'diary-md', platform: 'bili',
      conversation: 'journal:private', diaryKind: 'private', db, apply: true })).imported, 2);
    const store = new Store(db);
    try {
      assert.equal(store.claim(), null);
      const rows = store.operatorRecall({ scopes: [{ platform: 'qq', conversationId: 'private:1234' }] });
      assert.equal(rows[0].text, item.plain);
      assert.equal(store.status().skipped, 3);
      assert.deepEqual(store.operatorRecall({ scopes: [{ platform: 'bili', conversationId: 'journal:private' }] }), []);
    } finally { store.close(); }
  } finally { await rm(directory, { force: true, recursive: true }); }
});

test('Bilibili activity migration retains all kinds and is idempotent without outbound work', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ds-bili-history-'));
  try {
    const db = join(directory, 'bili-discovery.sqlite');
    const formats = ['watch-history-jsonl', 'scored-jsonl', 'favorites-json', 'shares-json', 'comments-jsonl'];
    for (const format of formats) {
      const source = join(directory, format);
      const row = { bvid: 'BV1a2b3c4d5e', at: '2026-03-02T01:00:00Z', note: '合成旧活动' };
      await writeFile(source, format.endsWith('jsonl') ? JSON.stringify(row) + '\n' : JSON.stringify([row]));
      assert.equal((await migrateBili({ format, source, db, apply: true })).imported, 1);
      assert.equal((await migrateBili({ format, source, db, apply: true })).duplicate, 1);
    }
    const archive = new BiliDiscovery({ filename: db });
    try {
      for (const entry of Object.values(archive.legacyActivityCounts())) assert.equal(entry.count, 1);
    } finally { archive.close(); }
  } finally { await rm(directory, { force: true, recursive: true }); }
});
