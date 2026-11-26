import { adapterError, readBounded, serviceUrl } from './media.mjs';

const DEFINITE_HTTP_REJECTION = new Set([400, 401, 403, 404, 405, 413, 415, 422]);
const BEFORE_CONNECT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
const MAX_SEGMENTS = 100;
const MAX_IMAGES = 2;

function numericId(value, signed = false) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const id = String(value);
  if (signed) return /^(?:0|-?[1-9][0-9]{0,9})$/.test(id) ? id : null;
  return /^[1-9][0-9]{0,17}$/.test(id) ? id : null;
}

function eventTime(seconds) {
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 0) return null;
  const timestamp = new Date(seconds * 1000);
  return Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : null;
}

function imageSource(data) {
  if (typeof data.url === 'string' && data.url) return data.url;
  if (typeof data.file === 'string' && /^https?:\/\//i.test(data.file)) return data.file;
  return null;
}

export class QQAdapter {
  constructor({ endpoint, accessToken, selfId, mediaStore, mediaOrigins = [], fetchImpl = fetch, timeoutMs = 7000 }) {
    const url = serviceUrl(endpoint);
    if (url.search || (selfId != null && !numericId(selfId)) || !Array.isArray(mediaOrigins) ||
        typeof accessToken !== 'string' || !accessToken || /[^\x21-\x7e]/.test(accessToken) ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
      throw adapterError('qq.invalid-config');
    }
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
    this.endpoint = url;
    this.accessToken = accessToken;
    this.selfId = numericId(selfId);
    this.mediaStore = mediaStore;
    this.mediaOrigins = mediaOrigins.map((origin) => {
      const parsed = serviceUrl(origin);
      if (parsed.pathname !== '/' || parsed.search) throw adapterError('qq.invalid-media-origin');
      return parsed.origin;
    });
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async normalize(payload, { authorize, includeMedia = true } = {}) {
    if (payload?.post_type !== 'message') return null;
    if (payload.message_type !== 'private' && payload.message_type !== 'group') return null;
    // OneBot's temporary private chat has distinct routing semantics.
    if (payload.message_type === 'private' && payload.sub_type === 'group') return null;
    const id = numericId(payload.message_id, true);
    const actorId = numericId(payload.user_id);
    const self = numericId(payload.self_id);
    const occurredAt = eventTime(payload.time);
    const isGroup = payload.message_type === 'group';
    const destination = isGroup ? numericId(payload.group_id) : actorId;
    if (!id || !actorId || !self || !occurredAt || !destination) throw adapterError('qq.invalid-event');
    if ((this.selfId && this.selfId !== self) || actorId === self || payload.anonymous) return null;
    if (!Array.isArray(payload.message) || payload.message.length > MAX_SEGMENTS) {
      throw adapterError('qq.segment-array-required');
    }

    let mentioned = false;
    let replyTo;
    const textParts = [];
    const segments = [];
    const imageSources = [];
    for (const segment of payload.message) {
      const data = segment?.data ?? {};
      switch (segment?.type) {
        case 'text':
          if (typeof data.text === 'string') {
            textParts.push(data.text);
            segments.push({ type: 'text', text: data.text });
          }
          break;
        case 'at': {
          const target = numericId(data.qq);
          if (target === self) mentioned = true;
          if (target || data.qq === 'all') segments.push({ type: 'at', target: target ?? 'all' });
          break;
        }
        case 'image': {
          const index = segments.length;
          segments.push({ type: 'image' });
          imageSources.push({ index, url: imageSource(data) });
          break;
        }
        case 'reply': {
          const quotedId = numericId(data.id, true);
          if (quotedId) {
            replyTo ??= quotedId;
            segments.push({ type: 'reply', id: quotedId });
          }
          break;
        }
        case 'face': {
          const face = numericId(data.id, true);
          if (face && !face.startsWith('-')) segments.push({ type: 'face', id: face });
          break;
        }
        case 'record':
        case 'video':
        case 'forward':
        case 'rps':
        case 'dice':
          segments.push({ type: segment.type });
          break;
      }
    }
    if (segments.length === 0) return null;
    const event = {
      platform: 'qq', id, conversationId: `${isGroup ? 'group' : 'private'}:${destination}`,
      actorId, occurredAt, text: textParts.join(''), media: [], mentioned, segments,
      ...(replyTo === undefined ? {} : { replyTo }),
    };
    if (authorize && !(await authorize(event))) return null;
    if (!includeMedia) return event;
    for (const { index, url } of imageSources.slice(0, MAX_IMAGES)) {
      if (!url || !this.mediaStore) continue;
      try {
        const ref = await this.mediaStore.download(url, { origins: this.mediaOrigins, fetchImpl: this.fetch });
        event.media.push(ref);
        segments[index] = { type: 'image', id: ref.id };
      } catch {
        // Keep other message segments and avoid leaking a URL or token in logs.
      }
    }
    if (imageSources.length !== event.media.length) event.mediaUnavailable = imageSources.length - event.media.length;
    return event;
  }

  async send(event, reply) {
    const destination = typeof event?.conversationId === 'string'
      ? /^(private|group):([1-9][0-9]{0,17})$/.exec(event.conversationId)
      : null;
    const target = Number(destination?.[2]);
    if (event?.platform !== 'qq' || !destination || !Number.isSafeInteger(target)) {
      throw adapterError('qq.invalid-destination');
    }
    const text = reply?.text ?? '';
    const images = reply?.media ?? [];
    if (typeof text !== 'string' || !Array.isArray(images) || images.length > MAX_IMAGES ||
        images.some((image) => typeof image?.id !== 'string')) {
      throw adapterError('qq.invalid-reply');
    }

    const parts = reply?.segments ?? [
      ...(reply?.replyTo == null ? [] : [{ type: 'reply', id: reply.replyTo }]),
      ...(text ? [{ type: 'text', text }] : []),
      ...images.map(({ id }) => ({ type: 'image', id })),
    ];
    if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_SEGMENTS) {
      throw adapterError('qq.invalid-reply');
    }
    const imageIds = new Set(images.map((image) => image?.id));
    const message = [];
    let imageCount = 0;
    let textBytes = 0;
    for (const part of parts) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        textBytes += Buffer.byteLength(part.text);
        if (textBytes > 32_768) throw adapterError('qq.reply-too-long');
        if (part.text) message.push({ type: 'text', data: { text: part.text } });
      } else if (part?.type === 'image' && this.mediaStore && imageIds.has(part.id) && ++imageCount <= MAX_IMAGES) {
        const { bytes } = await this.mediaStore.read(part.id);
        message.push({ type: 'image', data: { file: `base64://${bytes.toString('base64')}` } });
      } else if (part?.type === 'reply' && numericId(part.id, true)) {
        message.push({ type: 'reply', data: { id: String(part.id) } });
      } else if (part?.type === 'face' && numericId(part.id, true) && Number(part.id) >= 0) {
        message.push({ type: 'face', data: { id: String(part.id) } });
      } else {
        throw adapterError('qq.invalid-segment');
      }
    }
    if (!message.some((part) => part.type !== 'reply')) throw adapterError('qq.empty-reply');

    const group = destination[1] === 'group';
    const action = group ? 'send_group_msg' : 'send_private_msg';
    let response;
    try {
      response = await this.fetch(new URL(action, this.endpoint), {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs),
        headers: { authorization: `Bearer ${this.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ [group ? 'group_id' : 'user_id']: target, message }),
      });
    } catch (error) {
      const delivery = BEFORE_CONNECT.has(error?.cause?.code) ? 'retryable' : 'ambiguous';
      throw adapterError('qq.send-request-failed', delivery);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const delivery = DEFINITE_HTTP_REJECTION.has(response.status) ? 'rejected' : 'ambiguous';
      throw adapterError('qq.send-http-error', delivery);
    }
    let result;
    try {
      result = JSON.parse((await readBounded(response, 65_536, 'qq.send-response-too-large')).toString('utf8'));
    } catch {
      throw adapterError('qq.send-response-invalid', 'ambiguous');
    }
    const id = numericId(result?.data?.message_id, true);
    if (result?.status === 'ok' && result.retcode === 0 && id) return { id };
    if (result?.status === 'failed' && [1400, 1401, 1403, 1404].includes(result.retcode)) {
      throw adapterError('qq.send-rejected');
    }
    throw adapterError('qq.send-unconfirmed', 'ambiguous');
  }
}
