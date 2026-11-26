import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MediaStore } from '../adapters/media.mjs';
import { QQAdapter } from '../adapters/qq.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/EsAAAAASUVORK5CYII=', 'base64');
const event = {
  time: 1700000000, self_id: 90001, user_id: 90002, group_id: 90003, message_id: -7,
  post_type: 'message', message_type: 'group', sub_type: 'normal',
  raw_message: 'the gateway raw representation must not replace structured segments',
  message: [{ type: 'text', data: { text: '  第一行\n**第二行** ' } }],
};
const cdn = 'https://media.example.test';

function adapter(settings = {}) {
  return new QQAdapter({ endpoint: 'http://127.0.0.1:5100/onebot/', accessToken: 'example-only', selfId: '90001', ...settings });
}

async function media(t, options) {
  const dir = await mkdtemp(join(tmpdir(), 'ds-image-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, store: new MediaStore(join(dir, 'images'), options) };
}

test('media is deduplicated by content and validates type, limits, disk permissions, and integrity', async (t) => {
  const { store } = await media(t, { maxBytes: 128 });
  const [first, second] = await Promise.all([store.put(png), store.put(png)]);
  assert.deepEqual(first, second);
  assert.equal(first.mime, 'image/png');
  assert.equal(first.size, png.length);
  assert.deepEqual(await readdir(store.directory), [first.id]);
  assert.deepEqual((await store.read(first.id)).bytes, png);
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(store.directory, first.id))).mode & 0o777, 0o600);
    assert.equal((await stat(store.directory)).mode & 0o777, 0o700);
  }
  await assert.rejects(store.read('../not-an-image'), { code: 'media.invalid-id' });
  await assert.rejects(store.put(Buffer.from('<svg xmlns="https://example.test"/>')), { code: 'media.unsupported-image' });
  await assert.rejects(store.put(Buffer.alloc(129)), { code: 'media.too-large' });
  await writeFile(join(store.directory, first.id), Buffer.concat([png, Buffer.from([1])]));
  await assert.rejects(store.read(first.id), { code: 'media.corrupt-file' });
});

test('media fetch stays on an exact configured origin, rejects redirects and caps streamed bytes', async (t) => {
  const { store } = await media(t, { maxBytes: 128 });
  let fetches = 0;
  const options = {
    origins: [cdn],
    fetchImpl: async (url, init) => {
      fetches += 1;
      assert.equal(url.origin, cdn);
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.authorization, undefined);
      return new Response(png);
    },
  };
  for (const url of [`${cdn}.proxy.test/example`, 'file:///private/example.png',
    'http://media.example.test/example', 'https://user:password@media.example.test/example',
    'https://media.example.test:8443/example']) {
    await assert.rejects(store.download(url, options));
  }
  assert.equal(fetches, 0);
  assert.equal((await store.download(`${cdn}/example`, options)).mime, 'image/png');
  const oversized = () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(Buffer.alloc(75));
    controller.enqueue(Buffer.alloc(75));
    controller.close();
  } }));
  await assert.rejects(store.download(`${cdn}/large`, { ...options, fetchImpl: oversized }), { code: 'media.too-large' });

  const server = createServer((_, res) => res.writeHead(302, { location: `${cdn}/other` }).end());
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const local = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(store.download(`${local}/redirect`, { origins: [local] }), { code: 'media.download-failed' });
});

test('QQ retains exact text boundaries and safe segment ordering and applies authorization before media fetch', async (t) => {
  const { store } = await media(t);
  let downloads = 0;
  const qq = adapter({ mediaStore: store, mediaOrigins: [cdn], fetchImpl: async () => {
    downloads += 1;
    return new Response(png);
  } });
  const payload = { ...event, message: [
    { type: 'reply', data: { id: '-123' } },
    ...event.message,
    { type: 'image', data: { url: `${cdn}/a?temporary=example`, file: '/private/ignored.jpg' } },
    { type: 'image', data: { url: 'file:///private/ignored.jpg' } },
    { type: 'face', data: { id: '31' } },
    { type: 'at', data: { qq: '90001' } },
    { type: 'text', data: { text: '\n\n[CQ:face,id=9] 🐟' } },
  ] };
  assert.equal(await qq.normalize(payload, { authorize: () => false }), null);
  assert.equal(downloads, 0);
  const result = await qq.normalize(payload);
  assert.equal(result.conversationId, 'group:90003');
  assert.equal(result.actorId, '90002');
  assert.equal(result.id, '-7');
  assert.equal(result.replyTo, '-123');
  assert.equal(result.occurredAt, '2023-11-14T22:13:20.000Z');
  assert.equal(result.mentioned, true);
  assert.equal(result.text, '  第一行\n**第二行** \n\n[CQ:face,id=9] 🐟');
  assert.deepEqual(result.segments.map((segment) => segment.type), ['reply', 'text', 'image', 'image', 'face', 'at', 'text']);
  assert.equal(result.segments[2].id, result.media[0].id);
  assert.equal(result.mediaUnavailable, 1);
  assert.equal(downloads, 1);
  assert.doesNotMatch(JSON.stringify(result), /temporary|\.jpg|raw representation/);
  assert.equal(await qq.normalize({ ...event, post_type: 'message_sent' }), null);
  assert.equal(await qq.normalize({ ...event, user_id: event.self_id }), null);
  assert.equal(await qq.normalize({ ...event, self_id: 90009 }), null);
  assert.equal(await qq.normalize({ ...event, message_type: 'private', sub_type: 'group' }), null);
  await assert.rejects(qq.normalize({ ...event, message: '[CQ:face,id=9]' }), { code: 'qq.segment-array-required' });
});

test('QQ sends one ordered segment array and preserves markdown, line breaks and CQ-like literal text', async (t) => {
  const { store } = await media(t);
  const image = await store.put(png);
  const text = '  **示例**\n\n[CQ:face,id=9] 🐟';
  const requests = [];
  const qq = adapter({ mediaStore: store, fetchImpl: async (url, init) => {
    requests.push({ url: url.href, method: init.method, headers: init.headers, body: JSON.parse(init.body) });
    return Response.json({ status: 'ok', retcode: 0, data: { message_id: -8 } });
  } });
  const incoming = await qq.normalize(event);
  const reply = { text, media: [image], segments: [
    { type: 'reply', id: incoming.id }, { type: 'image', id: image.id },
    { type: 'text', text }, { type: 'face', id: '31' },
  ] };
  assert.deepEqual(await qq.send(incoming, reply), { id: '-8' });
  assert.deepEqual(requests, [{
    url: 'http://127.0.0.1:5100/onebot/send_group_msg', method: 'POST',
    headers: { authorization: 'Bearer example-only', 'content-type': 'application/json' },
    body: { group_id: 90003, message: [
      { type: 'reply', data: { id: '-7' } },
      { type: 'image', data: { file: `base64://${png.toString('base64')}` } },
      { type: 'text', data: { text } },
      { type: 'face', data: { id: '31' } },
    ] },
  }]);
  const direct = await qq.normalize({ ...event, message_type: 'private', sub_type: 'friend' });
  await qq.send(direct, { text, media: [] });
  assert.deepEqual(requests[1].body, { user_id: 90002, message: [{ type: 'text', data: { text } }] });
  assert.match(requests[1].url, /send_private_msg$/);
  await assert.rejects(qq.send(incoming, { text, media: [{ id: '../file' }] }), { code: 'media.invalid-id' });
  assert.equal(requests.length, 2);
});

test('QQ classifies only known pre-connect failures as retryable and keeps ambiguous sends ambiguous', async () => {
  const incoming = await adapter().normalize(event);
  const send = (fetchImpl) => adapter({ fetchImpl }).send(incoming, { text: '测试', media: [] });
  await assert.rejects(send(async () => new Response('', { status: 401 })), { delivery: 'rejected' });
  await assert.rejects(send(async () => new Response('', { status: 502 })), { delivery: 'ambiguous' });
  await assert.rejects(send(async () => new Response('not-json')), { delivery: 'ambiguous' });
  await assert.rejects(send(async () => Response.json({ status: 'async', retcode: 1 })), { delivery: 'ambiguous' });
  await assert.rejects(send(async () => { throw Object.assign(new Error('network failure'), { cause: { code: 'ECONNREFUSED' } }); }), { delivery: 'retryable' });
  await assert.rejects(send(async () => { throw Object.assign(new Error('network failure'), { cause: { code: 'ECONNRESET' } }); }), { delivery: 'ambiguous' });
});
