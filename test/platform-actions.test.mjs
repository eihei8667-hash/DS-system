import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BiliAdapter } from '../adapters/bili.mjs';
import { MediaStore } from '../adapters/media.mjs';
import { WeChatPersonalAdapter } from '../adapters/wechat-personal.mjs';
import { BiliDiscovery } from '../core/bili-tasks.mjs';
import { operationError } from '../core/errors.mjs';

const video = 'BVabcdefgh12';
const creator = '22223';
const own = '11112';
const dynamic = '111122223333444455';
const oid = '111122223333444456';
const aid = '7200';
const cid = '7300';
const room = '7400';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/EsAAAAASUVORK5CYII=', 'base64');
const nav = { isLogin: true, mid: own, wbi_img: {
  img_url: 'https://static.example/' + '1'.repeat(32) + '.png',
  sub_url: 'https://static.example/' + '2'.repeat(32) + '.png'
} };

test('Bilibili adapter reads video and live danmaku and verifies exact dynamic write coordinates', async () => {
  const outgoing = [];
  const ok = data => Response.json({ code: 0, data });
  const adapter = new BiliAdapter({
    selfId: own, cookie: 'SESSDATA=fixture-session; bili_jct=' + 'a'.repeat(32),
    allowWrites: true, allowDynamicReplies: true, allowDanmaku: true,
    fetchImpl: async (value, options) => {
      const url = new URL(value);
      const form = options.body && new URLSearchParams(options.body);
      if (form) outgoing.push([url.pathname, form]);
      switch (url.pathname) {
        case '/x/web-interface/nav': return ok(nav);
        case '/x/web-interface/view': return ok({ aid, bvid: video, title: '合成视频', pages: [{ page: 1, cid, duration: 180 }] });
        case '/x/v1/dm/list.so':
          assert.equal(options.headers?.cookie, undefined);
          assert.equal(url.searchParams.get('oid'), cid);
          return new Response('<i><d p="1.50,1,25,16777215,1000,0,abc123,778">甲 &amp; 乙</d>' +
            '<d p="150.00,1,25,16777215,1000,0,abc123,779">  &#x9C7C;&#10;&amp;lt; </d></i>');
        case '/room/v1/Room/get_info': return ok({ room_id: room, live_status: 1, title: '合成直播' });
        case '/xlive/web-room/v1/dM/gethistory': return ok({ room: [{ text: '看到一只鱼', timeline: '12:20' }] });
        case '/x/polymer/web-dynamic/v1/detail':
          return ok({ item: { id_str: dynamic, basic: { comment_type: 17, comment_id_str: oid },
            modules: { module_author: { mid: creator }, module_dynamic: { desc: { text: '动态原文' } } } } });
        case '/x/v2/reply/add': return ok({ rpid_str: '7410' });
        case '/x/v2/dm/post': return ok({ dmid_str: '7420' });
        case '/msg/send': return ok(null);
        default: throw new Error('Unexpected fixture ' + url.pathname);
      }
    }
  });
  assert.deepEqual((await adapter.danmaku(video, { limit: 1 })).messages, [{ atMs: 1500, text: '甲 & 乙' }]);
  assert.deepEqual((await adapter.danmaku(video, { limit: 1, fromMs: 142000, toMs: 158000 })).messages,
    [{ atMs: 150000, text: '  鱼\n&lt; ' }]);
  assert.equal((await adapter.liveDanmaku(room)).messages[0].text, '看到一只鱼');
  const event = (kind, id, target) => ({ platform: 'bili', id, actorId: creator, target: { kind, ...target } });
  await adapter.send(event('dynamic-root', 'dynamic-root:' + dynamic, { id: dynamic, oid, type: 17 }), '意见原样');
  await adapter.send(event('video-danmaku', 'video-danmaku:' + cid + ':1500', { bvid: video, page: 1, cid, progress: 1500 }), '看到了');
  await adapter.send(event('live-danmaku', 'live-danmaku:' + room + ':100', { room }), '晚上好');
  assert.deepEqual(outgoing.map(row => row[0]), ['/x/v2/reply/add', '/x/v2/dm/post', '/msg/send']);
  assert.equal(outgoing[0][1].get('oid'), oid);
  assert.equal(outgoing[0][1].get('root'), '0');
  assert.equal(outgoing[1][1].get('progress'), '1500');
  assert.equal(outgoing[2][1].get('roomid'), room);
  await assert.rejects(adapter.send(event('dynamic-root', 'dynamic-root:' + dynamic, {
    id: dynamic, oid: '999999', type: 17
  }), '不应发出'), { code: 'BILI_DYNAMIC_TARGET_CHANGED' });
  assert.equal(outgoing.length, 3);
});

test('pending Bilibili shares are delivered once per configured QQ group within the scheduler grant', async () => {
  const discovery = new BiliDiscovery({ filename: ':memory:' });
  const sent = [];
  try {
    discovery.db.prepare(`INSERT INTO bili_candidates
      (bvid,aid,title,first_seen,first_day,topic,duration,described,score)
      VALUES (?,?,?,1,'2026-11-26','',120,1,5)`).run(video, aid, '合成标题');
    discovery.db.prepare("INSERT INTO bili_shares VALUES (?,'2026-11-26',1)").run(video);
    const grant = {
      beforeSend() {},
      send: async (group, text) => sent.push({ group, text })
    };
    const job = (group, key) => ({ idempotencyKey: key, payload: { group } });
    await assert.rejects(discovery.deliverShare(job('group:3311', 'slot1'), {
      ...grant, send: async () => { throw operationError('QQ_NOT_REACHED', 'retryable'); }
    }), { delivery: 'retryable' });
    await discovery.deliverShare(job('group:3311', 'slot1'), grant);
    assert.deepEqual(await discovery.deliverShare(job('group:3311', 'slot1'), grant), { sent: 0 });
    await discovery.deliverShare(job('group:3311', 'slot2'), grant);
    await discovery.deliverShare(job('group:3322', 'slot3'), grant);
    assert.deepEqual(sent.map(item => item.group), ['group:3311', 'group:3322']);
    assert.equal(sent[0].text, '合成标题\nhttps://www.bilibili.com/video/' + video);
    await assert.rejects(discovery.deliverShare(job('group:3333', 'slot4'), {
      ...grant, send: async (...args) => {
        await grant.send(...args);
        throw operationError('QQ_RESPONSE_LOST', 'ambiguous');
      }
    }), { delivery: 'ambiguous' });
    await assert.rejects(discovery.deliverShare(job('group:3333', 'slot4'), grant), { code: 'BILI_SHARE_RECONCILE' });
    assert.deepEqual(await discovery.deliverShare(job('group:3333', 'slot5'), grant), { sent: 0 });
    assert.equal(sent.filter(item => item.group === 'group:3333').length, 1);
  } finally { discovery.close(); }
});

test('personal WeChat reads scoped original audio and screen crops without changing message words', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'ds-personal-asset-'));
  const store = new MediaStore(folder);
  try {
    const baseline = { fingerprint: 'a'.repeat(64), direction: 'incoming', kind: 'text', text: '旧消息' };
    const image = { fingerprint: 'b'.repeat(64), direction: 'incoming', kind: 'image', text: '' };
    const voice = { fingerprint: 'c'.repeat(64), direction: 'incoming', kind: 'voice', text: '' };
    const wav = Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVEabcd');
    let fresh = false;
    const chats = [{ id: 'local-chat', kind: 'private' }, { id: 'other-chat', kind: 'private' }];
    const invalid = { fingerprint: 'd'.repeat(64), direction: 'incoming', kind: 'image', text: '' };
    const adapter = new WeChatPersonalAdapter({ endpoint: 'http://127.0.0.1:6201', token: 'fixture-wechat-adapter-media-token',
      chats, captureMedia: true, mediaStore: store, mediaTextScopes: ['local-chat'],
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        const scoped = body.chat === 'local-chat';
        const valid = { protocol: 'wechat-personal-atspi-v1', chat: body.chat, verified: true, ok: true };
        if (url.pathname === '/v1/snapshot') {
          return Response.json({ ...valid, rows: fresh ? [baseline, scoped ? image : invalid, voice] : [baseline] });
        }
        assert.equal(body.includeText, scoped && body.fingerprint === voice.fingerprint ? true : undefined);
        if (body.fingerprint === invalid.fingerprint) return Response.json({ ...valid, ok: false, postAction: false,
          code: 'MEDIA_ROW_UNVERIFIED' }, { status: 409 });
        const asset = body.fingerprint === image.fingerprint
          ? { kind: 'image', source: 'screen-crop', data: png.toString('base64') }
          : { kind: 'voice', source: 'original', note: '本地转写示例', data: wav.toString('base64') };
        return Response.json({ ...valid, asset });
      } });
    await adapter.poll();
    adapter.ackPoll();
    fresh = true;
    const [pictureEvent, voiceEvent, unverifiedImage, unscopedVoice] = await adapter.poll();
    assert.equal(pictureEvent.text, '');
    assert.equal(pictureEvent.segments[0].source, 'screen-crop');
    assert.equal(voiceEvent.segments[0].source, 'original');
    assert.equal(voiceEvent.media[0].mime, 'audio/wav');
    assert.equal(voiceEvent.mediaNotes[0].text, '本地转写示例');
    assert.deepEqual(unverifiedImage.segments, [{ type: 'image', unavailable: 'MEDIA_ROW_UNVERIFIED' }]);
    assert.equal(unscopedVoice.media[0].mime, 'audio/wav');
    assert.equal(unscopedVoice.mediaNotes, undefined);
    assert.deepEqual((await store.read(voiceEvent.media[0].id, { kind: 'voice' })).bytes, wav);
    await assert.rejects(store.read(voiceEvent.media[0].id), { code: 'media.unsupported-image' });
  } finally {
    store.close();
    await rm(folder, { recursive: true, force: true });
  }
});
