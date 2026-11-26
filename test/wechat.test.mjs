import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MediaStore } from '../adapters/media.mjs';
import { WeChatAdapter } from '../adapters/wechat.mjs';
import { createHttpHandler } from '../server.mjs';

const CLOCK = Date.parse('2026-01-01T12:00:00Z');
const APP = 'wx' + '1'.repeat(16);
const TOKEN = 'syntheticWebhookToken';
const SECRET = 'syntheticFixtureAppSecret';
const ACCESS = 'oneFixtureAccessToken';
const OPEN_ID = 'synthetic-allowed-openid';
const AES_KEY = Buffer.from('0123456789abcdef0123456789abcdef');
const MESSAGE_ID = '900719925474099393';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/wZkAAAAASUVORK5CYII=', 'base64');

function subject(options = {}) {
  return new WeChatAdapter({ appId: APP, token: TOKEN, encodingKey: AES_KEY.toString('base64').slice(0, -1),
    appSecret: SECRET, conversations: [OPEN_ID], clock: () => CLOCK,
    fetchImpl: () => assert.fail('Unexpected request'), ...options });
}

function encrypt(value, appId = APP) {
  const xml = Buffer.from(value, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(xml.length);
  const data = Buffer.concat([Buffer.alloc(16, 7), length, xml, Buffer.from(appId)]);
  const padding = 32 - data.length % 32;
  const cipher = createCipheriv('aes-256-cbc', AES_KEY, AES_KEY.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(Buffer.concat([data, Buffer.alloc(padding, padding)])), cipher.final()]).toString('base64');
}

function signedUrl({ encrypted, time = CLOCK, nonce = 'fixture_nonce' } = {}) {
  const timestamp = String(time / 1000);
  const url = new URL('https://fixture.invalid/events/wechat');
  const signature = createHash('sha1').update([TOKEN, timestamp, nonce, ...(encrypted ? [encrypted] : [])].sort().join('')).digest('hex');
  url.searchParams.set(encrypted ? 'msg_signature' : 'signature', signature);
  url.searchParams.set('timestamp', timestamp);
  url.searchParams.set('nonce', nonce);
  return url;
}

function envelope(encrypted) {
  return `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`;
}

function callback({ openId = OPEN_ID, type = 'text', extra = '<Content><![CDATA[  一行\n第二行 & 原样  ]]></Content>', appId } = {}) {
  const message = `<xml><FromUserName>${openId}</FromUserName><CreateTime>${CLOCK / 1000}</CreateTime>` +
    `<MsgType>${type}</MsgType><MsgId>${MESSAGE_ID}</MsgId>${extra}</xml>`;
  return encrypt(message, appId);
}

const textEvent = {
  platform: 'wechat', id: MESSAGE_ID, conversationId: OPEN_ID, actorId: OPEN_ID,
  occurredAt: new Date(CLOCK).toISOString(), text: '  一行\n第二行 & 原样  ', media: [], mediaUnavailable: 0,
};

test('WeChat acknowledges a valid setup challenge and hands the event to ingest, rejecting HTTP tampering', async (t) => {
  const ingested = [];
  const server = createServer(createHttpHandler({
    brain: { ingest: (event) => { if (event) ingested.push(event); } }, adapters: { wechat: subject() },
  }, { secrets: {} }));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const challenge = signedUrl();
  challenge.searchParams.set('echostr', 'fixtureEcho');
  const echoed = await fetch(origin + challenge.pathname + challenge.search);
  assert.equal(echoed.status, 200);
  assert.equal(await echoed.text(), 'fixtureEcho');

  const cipher = callback();
  const signed = signedUrl({ encrypted: cipher });
  const response = await fetch(origin + signed.pathname + signed.search, { method: 'POST', body: envelope(cipher) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'success');
  assert.deepEqual(ingested, [textEvent]);

  const tampered = cipher.replace(/^./, cipher[0] === 'A' ? 'B' : 'A');
  const rejected = await fetch(origin + signed.pathname + signed.search, { method: 'POST', body: envelope(tampered) });
  assert.equal(rejected.status, 403);
  assert.equal(await rejected.text(), 'forbidden');
  assert.deepEqual(ingested, [textEvent]);
});

test('WeChat encrypt-only callback validates timestamp, AppID and allowlist before I/O', async () => {
  const wechat = subject();
  const challenge = encrypt('fixtureEncryptedEcho');
  const challengeUrl = signedUrl({ encrypted: challenge });
  challengeUrl.searchParams.set('echostr', challenge);
  assert.equal(wechat.challenge(challengeUrl), 'fixtureEncryptedEcho');
  const cipher = callback();
  await assert.rejects(wechat.normalize(signedUrl({ encrypted: cipher, time: CLOCK - 301_000 }), envelope(cipher)),
    { code: 'WECHAT_SIGNATURE', delivery: 'rejected' });
  const wrongApp = callback({ appId: 'wx' + '2'.repeat(16) });
  await assert.rejects(wechat.normalize(signedUrl({ encrypted: wrongApp }), envelope(wrongApp)), { code: 'WECHAT_CIPHERTEXT' });
  await assert.rejects(wechat.normalize(signedUrl(), '<xml><Content>plaintext</Content></xml>'), { code: 'WECHAT_ENCRYPTION_REQUIRED' });
  const outsider = callback({ openId: 'synthetic-outsider', type: 'image', extra: '<MediaId>fixture</MediaId>' });
  assert.equal(await wechat.normalize(signedUrl({ encrypted: outsider }), envelope(outsider)), null);
});

test('WeChat securely receives and sends an image using the same stored bytes', async (t) => {
  const mediaDirectory = await mkdtemp(join(tmpdir(), 'ds-wechat-test-'));
  const id = createHash('sha256').update(PNG).digest('hex');
  t.after(async () => {
    await unlink(join(mediaDirectory, id)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(mediaDirectory);
  });
  const mediaStore = new MediaStore(mediaDirectory);
  const calls = [];
  const wechat = subject({ mediaStore, allowWrites: true, fetchImpl: async (url, options) => {
    calls.push(url.pathname);
    assert.equal(url.origin, 'https://api.weixin.qq.com');
    assert.equal(options.redirect, 'error');
    if (url.pathname === '/cgi-bin/stable_token') {
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), { grant_type: 'client_credential', appid: APP, secret: SECRET, force_refresh: false });
      return Response.json({ access_token: ACCESS, expires_in: 7200 });
    }
    assert.equal(url.searchParams.get('access_token'), ACCESS);
    if (url.pathname === '/cgi-bin/media/get') {
      assert.equal(options.method, 'GET');
      assert.equal(url.searchParams.get('media_id'), 'fixtureMedia');
      return new Response(PNG);
    }
    assert.equal(options.method, 'POST');
    if (url.pathname === '/cgi-bin/media/upload') {
      assert.equal(url.searchParams.get('type'), 'image');
      const file = options.body.get('media');
      assert.equal(file.type, 'image/png');
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), PNG);
      return Response.json({ media_id: 'fixtureUploadedMedia' });
    }
    assert.equal(url.pathname, '/cgi-bin/message/custom/send');
    assert.deepEqual(JSON.parse(options.body), { touser: OPEN_ID, msgtype: 'image', image: { media_id: 'fixtureUploadedMedia' } });
    return Response.json({ errcode: 0 });
  } });
  const cipher = callback({ type: 'image', extra: '<MediaId>fixtureMedia</MediaId><PicUrl>http://fixture.invalid/ignored</PicUrl>' });
  const event = await wechat.normalize(signedUrl({ encrypted: cipher }), envelope(cipher));
  assert.deepEqual(event, { ...textEvent, text: '', media: [{ id, mime: 'image/png', size: PNG.length }] });
  assert.deepEqual((await mediaStore.read(id)).bytes, PNG);
  assert.deepEqual(await wechat.send(event, { text: '', media: [{ id }] }), { id: null });
  assert.deepEqual(calls, ['/cgi-bin/stable_token', '/cgi-bin/media/get', '/cgi-bin/media/upload', '/cgi-bin/message/custom/send']);
});

test('WeChat outbound verifies destination and refreshes a rejected token without silently replaying sends', async () => {
  const disabled = subject();
  await assert.rejects(disabled.send(textEvent, { text: '确认' }), { code: 'WECHAT_SEND_NOT_AUTHORIZED' });
  let tokenRequests = 0;
  let sends = 0;
  const wechat = subject({ allowWrites: true, fetchImpl: async (url, options) => {
    if (url.pathname === '/cgi-bin/stable_token') {
      tokenRequests += 1;
      return Response.json({ access_token: `${ACCESS}${tokenRequests}`, expires_in: 7200 });
    }
    assert.equal(url.pathname, '/cgi-bin/message/custom/send');
    assert.equal(url.searchParams.get('access_token'), `${ACCESS}${tokenRequests}`);
    assert.deepEqual(JSON.parse(options.body), { touser: OPEN_ID, msgtype: 'text', text: { content: ' 原文\n下一行 🙂 ' } });
    sends += 1;
    if (sends === 1) return Response.json({ errcode: 42001 });
    if (sends === 2) return Response.json({ errcode: 0 });
    if (sends === 3) return Response.json({ errcode: 45015 });
    throw new Error(`Private provider response included ${ACCESS}`);
  } });
  const reply = { text: ' 原文\n下一行 🙂 ' };
  await assert.rejects(wechat.send({ ...textEvent, actorId: 'synthetic-outsider' }, reply), { code: 'WECHAT_SEND_NOT_AUTHORIZED' });
  assert.equal(tokenRequests, 0);
  await assert.rejects(wechat.send(textEvent, reply), { code: 'WECHAT_TOKEN_EXPIRED', delivery: 'retryable' });
  assert.equal(sends, 1);
  assert.deepEqual(await wechat.send(textEvent, reply), { id: null });
  assert.equal(tokenRequests, 2);
  await assert.rejects(wechat.send(textEvent, reply), { code: 'WECHAT_SEND_REJECTED', delivery: 'rejected' });
  await assert.rejects(wechat.send(textEvent, reply), { message: 'WECHAT_HTTP_FAILED', delivery: 'ambiguous' });
  assert.equal(sends, 4);
});
