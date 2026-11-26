import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { operationError } from '../core/errors.mjs';

const service = 'https://api.weixin.qq.com';
const stringId = /^[A-Za-z0-9_-]{1,128}$/;
const numericId = /^[0-9]{1,25}$/;
const xmlField = /\s*<([A-Za-z][A-Za-z0-9_]*)>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/\1>|\s*<([A-Za-z][A-Za-z0-9_]*)>([^<]*)<\/\3>/gy;
const entities = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };

function flatXml(value) {
  const payload = value.trim();
  if (!payload.startsWith('<xml>') || !payload.endsWith('</xml>')) throw operationError('WECHAT_XML_INVALID');
  const body = payload.slice(5, -6).trimEnd();
  const fields = Object.create(null);
  xmlField.lastIndex = 0;
  let cursor = 0;
  while (cursor < body.length) {
    const match = xmlField.exec(body);
    const key = match?.[1] ?? match?.[3];
    if (!key || Object.hasOwn(fields, key)) throw operationError('WECHAT_XML_INVALID');
    const escaped = match[4];
    if (escaped !== undefined && /&(?!(amp|lt|gt|apos|quot);)/.test(escaped)) {
      throw operationError('WECHAT_XML_INVALID');
    }
    fields[key] = match[2] ?? escaped.replace(/&(amp|lt|gt|apos|quot);/g, (_, name) => entities[name]);
    cursor = xmlField.lastIndex;
  }
  return fields;
}

async function take(response, limit) {
  if (!response.body) throw operationError('WECHAT_HTTP_BODY');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      total += value.byteLength;
      if (total > limit) throw operationError('WECHAT_HTTP_LIMIT');
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

export class WeChatAdapter {
  constructor({ appId, token, encodingKey, appSecret, allowWrites = false, mediaStore,
    conversations = [], fetchImpl = fetch, clock = Date.now }) {
    Object.assign(this, { appId, token, appSecret, allowWrites, mediaStore, fetchImpl, clock });
    this.conversations = new Set(conversations);
    this.key = Buffer.from(`${encodingKey}=`, 'base64');
    if (!/^wx[a-z0-9]{16}$/.test(appId) || !/^[A-Za-z0-9]{3,32}$/.test(token) ||
        !/^[A-Za-z0-9]{43}$/.test(encodingKey) || this.key.length !== 32) {
      throw operationError('WECHAT_CONFIGURATION');
    }
  }

  verify(url, encrypted) {
    const timestamp = url.searchParams.get('timestamp');
    const nonce = url.searchParams.get('nonce');
    const signature = url.searchParams.get(encrypted === undefined ? 'signature' : 'msg_signature');
    if (!/^[0-9]{10}$/.test(timestamp ?? '') || !/^[A-Za-z0-9_-]{1,128}$/.test(nonce ?? '') ||
        !/^[a-f0-9]{40}$/.test(signature ?? '') ||
        Math.abs(Math.floor(this.clock() / 1000) - Number(timestamp)) > 300) {
      throw operationError('WECHAT_SIGNATURE');
    }
    const pieces = [this.token, timestamp, nonce];
    if (encrypted !== undefined) pieces.push(encrypted);
    const expected = createHash('sha1').update(pieces.sort().join('')).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw operationError('WECHAT_SIGNATURE');
  }

  decrypt(encoded) {
    if (typeof encoded !== 'string' || encoded.length > 74_000 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4) {
      throw operationError('WECHAT_CIPHERTEXT');
    }
    try {
      const payload = Buffer.from(encoded, 'base64');
      if (!payload.length || payload.length % 16 !== 0) throw new Error();
      const cipher = createDecipheriv('aes-256-cbc', this.key, this.key.subarray(0, 16));
      cipher.setAutoPadding(false);
      const raw = Buffer.concat([cipher.update(payload), cipher.final()]);
      const pad = raw.at(-1);
      if (pad < 1 || pad > 32 || !raw.subarray(-pad).every(byte => byte === pad) || raw.length - pad < 20) {
        throw new Error();
      }
      const end = 20 + raw.readUInt32BE(16);
      if (end > raw.length - pad || raw.subarray(end, -pad).toString('utf8') !== this.appId) throw new Error();
      return new TextDecoder('utf-8', { fatal: true }).decode(raw.subarray(20, end));
    } catch {
      throw operationError('WECHAT_CIPHERTEXT');
    }
  }

  challenge(url) {
    const echo = url.searchParams.get('echostr') ?? '';
    if (!echo || echo.length > 2000) throw operationError('WECHAT_CHALLENGE');
    if (url.searchParams.has('msg_signature')) {
      this.verify(url, echo);
      return this.decrypt(echo);
    }
    this.verify(url);
    if (!/^[A-Za-z0-9_-]+$/.test(echo)) throw operationError('WECHAT_CHALLENGE');
    return echo;
  }

  async normalize(url, raw) {
    const envelope = flatXml(raw);
    const encrypted = envelope.Encrypt;
    if (!encrypted) throw operationError('WECHAT_ENCRYPTION_REQUIRED');
    this.verify(url, encrypted);
    const event = flatXml(this.decrypt(encrypted));
    if (!this.conversations.has(event.FromUserName)) return null;
    if (!['text', 'image'].includes(event.MsgType)) return null;
    if (!numericId.test(event.MsgId ?? '') || !/^[0-9]{10}$/.test(event.CreateTime ?? '')) {
      throw operationError('WECHAT_EVENT_INVALID');
    }
    const media = [];
    let mediaUnavailable = 0;
    if (event.MsgType === 'image') {
      try {
        if (!stringId.test(event.MediaId ?? '')) throw operationError('WECHAT_MEDIA_ID');
        const signal = AbortSignal.timeout(3200);
        const accessToken = await this.accessToken(signal);
        const bytes = await this.request('/cgi-bin/media/get', {
          query: { access_token: accessToken, media_id: event.MediaId },
          bytes: true, signal
        });
        media.push(await this.mediaStore.put(bytes));
      } catch {
        mediaUnavailable = 1;
      }
    }
    return {
      platform: 'wechat', id: event.MsgId, conversationId: event.FromUserName, actorId: event.FromUserName,
      occurredAt: new Date(Number(event.CreateTime) * 1000).toISOString(),
      text: event.MsgType === 'text' ? (event.Content ?? '') : '',
      media, mediaUnavailable
    };
  }

  async request(path, { query = {}, method = 'GET', body, headers, bytes = false, sending = false, signal } = {}) {
    const url = new URL(path, service);
    url.search = new URLSearchParams(query).toString();
    let response;
    try {
      response = await this.fetchImpl(url, {
        method, body, headers, redirect: 'error', signal: signal ?? AbortSignal.timeout(8_000)
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error();
      }
      const received = await take(response, bytes ? 6 * 1024 * 1024 : 64 * 1024);
      return bytes ? received : JSON.parse(received.toString('utf8'));
    } catch {
      throw operationError('WECHAT_HTTP_FAILED', sending ? 'ambiguous' : 'retryable');
    }
  }

  async accessToken(signal) {
    if (this.access?.expiresAt > this.clock()) return this.access.value;
    if (!this.appSecret) throw operationError('WECHAT_APP_SECRET_REQUIRED');
    if (signal) {
      const pending = this.tokenRequest ?? this.refreshToken(signal);
      if (signal.aborted) throw operationError('WECHAT_TOKEN_TIMEOUT', 'retryable');
      let stop;
      try {
        return await Promise.race([pending, new Promise((_, reject) => {
          stop = () => reject(operationError('WECHAT_TOKEN_TIMEOUT', 'retryable'));
          signal.addEventListener('abort', stop, { once: true });
        })]);
      } finally {
        signal.removeEventListener('abort', stop);
      }
    }
    return this.tokenRequest ?? this.refreshToken();
  }

  refreshToken(signal) {
    if (this.tokenRequest) return this.tokenRequest;
    this.tokenRequest = this.request('/cgi-bin/stable_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        grant_type: 'client_credential', appid: this.appId, secret: this.appSecret, force_refresh: false
      })
    }).then(data => {
      if (typeof data.access_token !== 'string' || !/^[A-Za-z0-9_.-]{16,2048}$/.test(data.access_token) ||
          !Number.isInteger(data.expires_in) || data.expires_in < 60) throw operationError('WECHAT_TOKEN_REJECTED');
      this.access = { value: data.access_token, expiresAt: this.clock() + (data.expires_in - 30) * 1000 };
      return this.access.value;
    }).finally(() => { this.tokenRequest = null; });
    return this.tokenRequest;
  }

  async send(event, reply) {
    if (!this.allowWrites || !this.conversations.has(event.conversationId) ||
        event.actorId !== event.conversationId || event.platform !== 'wechat') {
      throw operationError('WECHAT_SEND_NOT_AUTHORIZED');
    }
    const images = reply.media ?? [];
    if (images.length > 1 || (images.length && reply.text?.trim()) ||
        (!images.length && (typeof reply.text !== 'string' || !reply.text.trim() ||
          Buffer.byteLength(reply.text) > 1900))) {
      throw operationError('WECHAT_MESSAGE_UNSUPPORTED');
    }
    const token = await this.accessToken();
    const payload = { touser: event.conversationId };
    if (images.length) {
      const file = await this.mediaStore.read(images[0].id);
      if (!['image/jpeg', 'image/png'].includes(file.mime) || file.size > 2 * 1024 * 1024) {
        throw operationError('WECHAT_IMAGE_UNSUPPORTED');
      }
      const form = new FormData();
      form.append('media', new Blob([file.bytes], { type: file.mime }),
        file.mime === 'image/png' ? 'image.png' : 'image.jpg');
      const uploaded = await this.request('/cgi-bin/media/upload', {
        method: 'POST', query: { access_token: token, type: 'image' }, body: form
      });
      if (!stringId.test(uploaded.media_id ?? '')) throw operationError('WECHAT_UPLOAD_REJECTED');
      Object.assign(payload, { msgtype: 'image', image: { media_id: uploaded.media_id } });
    } else {
      Object.assign(payload, { msgtype: 'text', text: { content: reply.text } });
    }
    const sent = await this.request('/cgi-bin/message/custom/send', {
      method: 'POST', query: { access_token: token }, sending: true,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    if (sent.errcode === 0) return { id: null };
    if ([40001, 40014, 42001].includes(sent.errcode)) {
      this.access = undefined;
      throw operationError('WECHAT_TOKEN_EXPIRED', 'retryable');
    }
    if ([40003, 45015, 45047, 48001, 48005].includes(sent.errcode)) {
      throw operationError('WECHAT_SEND_REJECTED');
    }
    throw operationError('WECHAT_SEND_UNCONFIRMED', 'ambiguous');
  }
}
