import assert from 'node:assert/strict';
import test from 'node:test';
import { BiliAdapter } from '../adapters/bili.mjs';

const NOW = Date.parse('2026-01-01T12:00:00Z');
const CSRF = '0'.repeat(32);
const COOKIE = `SESSDATA=fixture-value; bili_jct=${CSRF}`;
const SELF = '10001';
const OWNER = '10002';
const ACTOR = '10003';
const OID = '900719925474099301';
const ROOT = '900719925474099302';
const PARENT = '900719925474099303';

const account = {
  isLogin: true, mid: SELF,
  wbi_img: { img_url: `https://i.example/${'a'.repeat(32)}.png`, sub_url: `https://i.example/${'b'.repeat(32)}.png` },
};
const dm = {
  platform: 'bili', id: `dm:${OWNER}:13`, conversationId: `dm:${OWNER}`, actorId: OWNER,
  occurredAt: new Date(NOW).toISOString(), text: '在吗', media: [], target: { kind: 'dm', uid: OWNER },
};
const comment = {
  platform: 'bili', id: `comment:17:${OID}:${PARENT}`, conversationId: `comment:17:${OID}:${ROOT}`, actorId: ACTOR,
  occurredAt: new Date(NOW).toISOString(), text: '这条回复', media: [], replyTo: PARENT,
  target: { kind: 'comment', type: 17, oid: OID, root: ROOT, parent: PARENT },
};

function ok(data) {
  return Response.json({ code: 0, data });
}

function adapter(fetchImpl, options = {}) {
  return new BiliAdapter({ cookie: COOKIE, selfId: SELF, ownerId: OWNER,
    now: () => NOW, fetchImpl, ...options });
}

test('Bilibili poll pins the account and keeps current owner messages only', async () => {
  const calls = [];
  const input = new Map([
    ['/x/web-interface/nav', () => ok(account)],
    ['/session_svr/v1/session_svr/get_sessions', () => ok({ session_list: [
      { talker_id: '10099', last_msg: { sender_uid: '10099', msg_type: 1, timestamp: NOW / 1000, content: 'private stranger' } },
      { talker_id: OWNER, last_msg: { sender_uid: OWNER, msg_type: 1, timestamp: NOW / 1000,
        content: '{"content":"在吗"}', msg_key: 13 } },
    ] })],
  ]);
  const subject = adapter(async (request, options) => {
    const url = new URL(request);
    calls.push(url.pathname);
    assert.ok(['api.bilibili.com', 'api.vc.bilibili.com'].includes(url.hostname));
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.cookie, COOKIE);
    return input.get(url.pathname)();
  });
  assert.deepEqual(await subject.poll(), [dm]);
  assert.deepEqual(await subject.poll(), [dm]);
  assert.equal(calls.length, 4);
  input.set('/x/web-interface/nav', () => ok({ ...account, mid: '10110' }));
  await assert.rejects(subject.poll(), { code: 'BILI_ACCOUNT_MISMATCH', delivery: 'rejected' });
  assert.equal(calls.length, 5);
});

test('Bilibili reads the exact comment text and preserves unquoted large IDs', async () => {
  const subject = adapter(async (request) => {
    const url = new URL(request);
    switch (url.pathname) {
      case '/x/web-interface/nav': return ok(account);
      case '/x/msgfeed/reply':
        return new Response(`{"code":0,"data":{"items":[{"reply_time":${NOW / 1000},"user":{"mid":"${ACTOR}"},` +
          `"item":{"business_id":17,"uri":"https://t.bilibili.com/${OID}#reply","subject_id":1000,` +
          `"source_id":${PARENT},"root_id":${ROOT},"title":"wrong notification title"}}]}}`);
      case '/x/v2/reply/reply':
        assert.equal(url.searchParams.get('oid'), OID);
        assert.equal(url.searchParams.get('root'), ROOT);
        return new Response(`{"code":0,"data":{"replies":[{"rpid":${PARENT},"mid":"${ACTOR}",` +
          '"content":{"message":"这条回复"}},{"rpid":42,"mid":"10003","content":{"message":"a different reply"}}]}}');
      default: assert.fail(`Unexpected route ${url.pathname}`);
    }
  }, { ownerId: '', enableComments: true });
  assert.deepEqual(await subject.poll(), [comment]);
});

test('Bilibili exposes a failed polling surface while keeping the healthy inbox', async () => {
  const errors = [];
  const subject = adapter(async request => {
    switch (new URL(request).pathname) {
      case '/x/web-interface/nav': return ok(account);
      case '/session_svr/v1/session_svr/get_sessions': return ok({ session_list: [
        { talker_id: OWNER, last_msg: { sender_uid: OWNER, msg_type: 1, timestamp: NOW / 1000,
          content: '{"content":"在吗"}', msg_key: 13 } }
      ] });
      case '/x/msgfeed/reply': return new Response('', { status: 502 });
      default: assert.fail('Unexpected route');
    }
  }, { enableComments: true });
  assert.deepEqual(await subject.poll({ onError: error => errors.push(error.code) }), [dm]);
  assert.deepEqual(errors, ['BILI_HTTP_502']);
});

test('Bilibili ignores old, echoed or non-text events and no longer substitutes a neighbouring comment', async () => {
  const body = { business_id: 1, subject_id: 19, source_id: 21, target_id: 20 };
  let loads = 0;
  const subject = adapter(async (request) => {
    switch (new URL(request).pathname) {
      case '/x/web-interface/nav': return ok(account);
      case '/session_svr/v1/session_svr/get_sessions': return ok({ session_list: [
        { talker_id: OWNER, last_msg: { sender_uid: OWNER, msg_type: 2, timestamp: NOW / 1000, content: 'not text' } },
      ] });
      case '/x/msgfeed/reply': return ok({ items: [
        { item: body, user: { mid: ACTOR }, reply_time: (NOW - 11 * 60_000) / 1000 },
        { item: body, user: { mid: SELF }, reply_time: NOW / 1000 },
        { item: body, user: { mid: ACTOR }, reply_time: NOW / 1000 },
      ] });
      case '/x/v2/reply/reply':
        loads += 1;
        return ok({ replies: [{ rpid: 22, mid: ACTOR, content: { message: 'different ID, same user' } },
          { rpid: 21, mid: OWNER, content: { message: 'same ID, different user' } }] });
      default: assert.fail('Unexpected route');
    }
  }, { enableComments: true });
  assert.deepEqual(await subject.poll(), []);
  assert.equal(loads, 1);
});

test('Bilibili sends only with opt-in and refuses a wrong target, image or protected ID before any request', async () => {
  const disabled = adapter(() => assert.fail('Unexpected request'));
  await assert.rejects(disabled.send(dm, '在'), { code: 'BILI_WRITES_DISABLED', delivery: 'rejected' });
  const subject = adapter(() => assert.fail('Unexpected request'), { allowWrites: true, protectedIds: ['10010'] });
  await assert.rejects(subject.send({ ...dm, target: { kind: 'dm', uid: '10011' } }, '在'), { code: 'BILI_DM_DESTINATION_REJECTED' });
  await assert.rejects(subject.send(dm, { text: '在', media: [{ id: 'fixture' }] }), { code: 'BILI_MEDIA_UNSUPPORTED' });
  await assert.rejects(subject.send(dm, '联系 10010'), { code: 'BILI_PRIVATE_OUTPUT' });
  await assert.rejects(subject.publishDynamic('测试'), { code: 'BILI_DYNAMIC_DISABLED' });
});

test('Bilibili owner DM requires mutual follow and sends exact multiline text', async () => {
  let relation = 2;
  let writes = 0;
  const text = '  我在\n第二行 🙂  ';
  const subject = adapter(async (request, init) => {
    const url = new URL(request);
    switch (url.pathname) {
      case '/x/web-interface/nav': return ok(account);
      case '/x/relation':
        assert.equal(url.searchParams.get('fid'), OWNER);
        return ok({ attribute: relation });
      case '/web_im/v1/web_im/send_msg': {
        writes += 1;
        const form = new URLSearchParams(init.body);
        assert.equal(init.method, 'POST');
        assert.equal(form.get('msg[sender_uid]'), SELF);
        assert.equal(form.get('msg[receiver_id]'), OWNER);
        assert.equal(form.get('csrf'), CSRF);
        assert.equal(JSON.parse(form.get('msg[content]')).content, text);
        return new Response('{"code":0,"data":{"msg_key":900719925474099307}}');
      }
      default: assert.fail('Unexpected route');
    }
  }, { allowWrites: true });
  await assert.rejects(subject.send(dm, { text }), { code: 'BILI_DM_MUTUAL_FOLLOW_REQUIRED', delivery: 'rejected' });
  assert.equal(writes, 0);
  relation = 6;
  assert.deepEqual(await subject.send(dm, { text }), { id: '900719925474099307' });
  assert.equal(writes, 1);
});

test('Bilibili writes the comment or manually requested dynamic with correct coordinates and a receipt', async () => {
  const text = '**格式保留**\n再发一行';
  const subject = adapter(async (request, init) => {
    const url = new URL(request);
    if (url.pathname === '/x/web-interface/nav') return ok(account);
    assert.match(url.searchParams.get('w_rid'), /^[a-f0-9]{32}$/);
    assert.equal(url.searchParams.get('wts'), String(NOW / 1000));
    assert.equal(init.method, 'POST');
    if (url.pathname === '/x/v2/reply/add') {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get('root'), ROOT);
      assert.equal(form.get('parent'), PARENT);
      assert.equal(form.get('oid'), OID);
      assert.equal(form.get('message'), text);
      return ok({ rpid_str: PARENT });
    }
    assert.equal(url.pathname, '/x/dynamic/feed/create/dyn');
    assert.equal(JSON.parse(init.body).dyn_req.content.contents[0].raw_text, text);
    return ok({ dyn_id_str: OID });
  }, { enableComments: true, allowWrites: true, allowDynamicPublish: true });
  assert.deepEqual(await subject.send(comment, { text }), { id: PARENT });
  assert.deepEqual(await subject.publishDynamic({ text }), { id: OID });
});

test('Bilibili classifies uncertain mutations conservatively and does not include response or secret data in errors', async () => {
  const makeSubject = (response) => adapter(async (request) => {
    if (new URL(request).pathname === '/x/web-interface/nav') return ok(account);
    return response();
  }, { enableComments: true, allowWrites: true });
  const timeout = makeSubject(() => { throw new Error(`request contained ${COOKIE}`); });
  await assert.rejects(timeout.send(comment, '回复'), { message: 'BILI_TRANSPORT_FAILED', delivery: 'ambiguous' });
  const noReceipt = makeSubject(() => ok({}));
  await assert.rejects(noReceipt.send(comment, '回复'), { code: 'BILI_RECEIPT_AMBIGUOUS', delivery: 'ambiguous' });
  const rejection = makeSubject(() => Response.json({ code: -509, message: COOKIE }));
  await assert.rejects(rejection.send(comment, '回复'), { message: 'BILI_API_-509', delivery: 'rejected' });
});
