import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { operationError } from '../core/errors.mjs';
import { readBounded } from './media.mjs';

const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,220}$/.test(value);
const privatePrefix = Buffer.from('302e020100300506032b657004220420', 'hex');

export class QQOfficialAdapter {
  constructor({ appId, secret, sandbox, mediaOrigins, mediaStore, fetchImpl = fetch, clock = Date.now }) {
    if (!/^\d{5,24}$/.test(appId ?? '') || !/^[A-Za-z0-9_-]{16,128}$/.test(secret ?? '')) {
      throw operationError('QQ_OFFICIAL_CONFIGURATION');
    }
    Object.assign(this, { appId, secret, mediaOrigins, mediaStore, fetchImpl, clock });
    this.base = sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com';
    const seed = Buffer.from(secret.repeat(Math.ceil(32 / secret.length)).slice(0, 32));
    this.privateKey = createPrivateKey({ key: Buffer.concat([privatePrefix, seed]), format: 'der', type: 'pkcs8' });
    this.publicKey = createPublicKey(this.privateKey);
  }

  authenticate(raw, headers) {
    const packet = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    if (headers['x-bot-appid'] !== undefined && headers['x-bot-appid'] !== this.appId) {
      throw operationError('QQ_OFFICIAL_SIGNATURE');
    }
    if (packet?.op === 13) {
      const { event_ts: time, plain_token: token } = packet.d ?? {};
      if (!/^\d{10}$/.test(time ?? '') || !/^[A-Za-z0-9_-]{1,256}$/.test(token ?? '') ||
          Math.abs(this.clock() / 1000 - Number(time)) > 300) throw operationError('QQ_OFFICIAL_SIGNATURE');
      return { challenge: { plain_token: token, signature: sign(null, Buffer.from(time + token), this.privateKey).toString('hex') } };
    }
    const time = headers['x-signature-timestamp'];
    const signature = headers['x-signature-ed25519'];
    if (!/^\d{10}$/.test(time ?? '') || !/^[a-f0-9]{128}$/i.test(signature ?? '') ||
        Math.abs(this.clock() / 1000 - Number(time)) > 300 ||
        !verify(null, Buffer.concat([Buffer.from(time), raw]), this.publicKey, Buffer.from(signature, 'hex'))) {
      throw operationError('QQ_OFFICIAL_SIGNATURE');
    }
    return { packet };
  }

  async normalize(packet, { authorize } = {}) {
    const group = packet.t === 'GROUP_AT_MESSAGE_CREATE';
    if (packet.op !== 0 || (!group && packet.t !== 'C2C_MESSAGE_CREATE')) return null;
    const data = packet.d;
    const actorId = group ? data?.author?.member_openid : data?.author?.user_openid;
    const target = group ? data?.group_openid : actorId;
    const timestamp = Date.parse(data?.timestamp);
    if (!id(actorId) || !id(target) || !id(data?.id) || !Number.isFinite(timestamp) ||
        typeof data.content !== 'string') throw operationError('QQ_OFFICIAL_EVENT_INVALID');
    const event = { platform: 'qq-official', id: data.id, actorId,
      conversationId: (group ? 'group:' : 'private:') + target, occurredAt: new Date(timestamp).toISOString(),
      text: data.content, media: [], mentioned: group, segments: [{ type: 'text', text: data.content }] };
    if (authorize && !await authorize(event)) return null;
    for (const attachment of (Array.isArray(data.attachments) ? data.attachments : []).slice(0, 10)) {
      const item = { type: attachment?.content_type?.startsWith('image/') ? 'image' : 'file',
        unavailable: 'UNSUPPORTED_ATTACHMENT' };
      if (item.type === 'image' && event.media.length < 2 && typeof attachment.url === 'string') {
        try {
          const source = attachment.url.startsWith('//') ? 'https:' + attachment.url : attachment.url;
          const ref = await this.mediaStore.download(source, { origins: this.mediaOrigins, fetchImpl: this.fetchImpl });
          event.media.push(ref);
          item.id = ref.id;
          delete item.unavailable;
        } catch { item.unavailable = 'FETCH_REJECTED_OR_UNAVAILABLE'; }
      }
      if (item.unavailable) event.mediaUnavailable = (event.mediaUnavailable ?? 0) + 1;
      event.segments.push(item);
    }
    return event;
  }

  async token() {
    if (this.access?.expiresAt > this.clock()) return this.access.value;
    const ret = await this.request('https://bots.qq.com/app/getAppAccessToken', {
      appId: this.appId, clientSecret: this.secret
    });
    const ttl = Number(ret.expires_in);
    if (typeof ret.access_token !== 'string' || !/^[\x21-\x7e]{16,4096}$/.test(ret.access_token) ||
        !Number.isFinite(ttl) || ttl < 60) throw operationError('QQ_OFFICIAL_TOKEN_REJECTED');
    this.access = { value: ret.access_token, expiresAt: this.clock() + (ttl - 30) * 1000 };
    return this.access.value;
  }

  async request(endpoint, body, token) {
    let response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/json', ...(token ? {
          Authorization: 'QQBot ' + token, 'X-Union-Appid': this.appId
        } : {}) },
        body: JSON.stringify(body)
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if ([400, 401, 403, 404, 413, 422].includes(response.status)) {
          if (response.status === 401 && token) {
            this.access = undefined;
            throw operationError('QQ_OFFICIAL_TOKEN_EXPIRED', 'retryable');
          }
          throw operationError('QQ_OFFICIAL_REJECTED');
        }
        throw operationError('QQ_OFFICIAL_UNCONFIRMED', token ? 'ambiguous' : 'retryable');
      }
      return JSON.parse((await readBounded(response, 64 * 1024)).toString('utf8'));
    } catch (error) {
      if (error.code?.startsWith('QQ_OFFICIAL_')) throw error;
      throw operationError('QQ_OFFICIAL_TRANSPORT', token ? 'ambiguous' : 'retryable');
    }
  }

  async send(event, payload, { sequence = 1 } = {}) {
    const scope = /^(group|private):(.+)$/.exec(event.conversationId);
    if (event.platform !== 'qq-official' || !scope || !id(scope[2]) || !id(event.id) ||
        (scope[1] === 'group' && event.mentioned !== true) || payload.media?.length ||
        typeof payload.text !== 'string' || !payload.text.trim() || Buffer.byteLength(payload.text) > 1900) {
      throw operationError('QQ_OFFICIAL_REPLY_UNSUPPORTED');
    }
    const token = await this.token();
    const resource = scope[1] === 'group' ? 'groups' : 'users';
    const result = await this.request(`${this.base}/v2/${resource}/${scope[2]}/messages`, {
      content: payload.text, msg_type: 0, msg_id: event.id, msg_seq: sequence
    }, token);
    if (!id(result?.id)) throw operationError('QQ_OFFICIAL_RECEIPT_UNKNOWN', 'ambiguous');
    return { id: result.id };
  }
}
