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

function imageMetadata(data) {
  const subtype = typeof data.sub_type === 'number' || /^\d{1,3}$/.test(data.sub_type ?? '') ? Number(data.sub_type) : -1;
  const declaredBytes = typeof data.file_size === 'number' || /^\d{1,12}$/.test(data.file_size ?? '')
    ? Number(data.file_size) : -1;
  return {
    ...(Number.isInteger(subtype) && subtype >= 0 && subtype <= 255 ? { subType: subtype } : {}),
    ...(Number.isSafeInteger(declaredBytes) && declaredBytes >= 0 ? { declaredBytes } : {})
  };
}

export class QQAdapter {
  constructor({ endpoint, accessToken, selfId, mediaStore, mediaOrigins = [], fetchImpl = fetch, timeoutMs = 7000,
    quoteReplies = false, mentionSender = false, allowRecall = false }) {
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
    this.quoteReplies = quoteReplies;
    this.mentionSender = mentionSender;
    this.allowRecall = allowRecall;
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
        case 'markdown': {
          const source = data.content ?? data.text;
          if (typeof source === 'string') {
            textParts.push(source);
            segments.push({ type: 'markdown', text: source });
          }
          break;
        }
        case 'at': {
          const target = numericId(data.qq);
          if (target === self) mentioned = true;
          if (target || data.qq === 'all') segments.push({ type: 'at', target: target ?? 'all' });
          break;
        }
        case 'image': {
          const index = segments.length;
          segments.push({ type: 'image', unavailable: 'MEDIA_URL_MISSING', ...imageMetadata(data) });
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
        case 'file': {
          const ref = data.id ?? data.file_id;
          segments.push({ type: segment.type, unavailable: 'UNSUPPORTED_ATTACHMENT',
            ...(typeof ref === 'string' && /^[a-zA-Z0-9_-]{1,180}$/.test(ref) ? { reference: ref } : {}) });
          break;
        }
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
    const sequence = numericId(payload.message_seq);
    const realId = numericId(payload.real_id, true);
    if (sequence !== null) event.messageSequence = sequence;
    if (realId !== null) event.protocolMessageId = realId;
    if (authorize && !(await authorize(event))) return null;
    if (!includeMedia) return event;
    const downloaded = new Map();
    for (const { index, url } of imageSources.slice(0, MAX_IMAGES)) {
      if (!url || !this.mediaStore) continue;
      try {
        const ref = downloaded.get(url) ??
          await this.mediaStore.download(url, { origins: this.mediaOrigins, fetchImpl: this.fetch });
        downloaded.set(url, ref);
        if (!event.media.some(media => media.id === ref.id)) event.media.push(ref);
        delete segments[index].unavailable;
        segments[index].id = ref.id;
      } catch (error) {
        segments[index].unavailable = error.code === 'media.origin-denied' ? 'ORIGIN_DENIED' : 'DOWNLOAD_UNAVAILABLE';
      }
    }
    for (const { index } of imageSources.slice(MAX_IMAGES)) segments[index].unavailable = 'EVENT_MEDIA_LIMIT';
    const missing = segments.filter(item => item.unavailable).length;
    if (missing) event.mediaUnavailable = missing;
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
    const group = destination[1] === 'group';
    const text = reply?.text ?? '';
    const images = reply?.media ?? [];
    if (typeof text !== 'string' || !Array.isArray(images) || images.length > MAX_IMAGES ||
        images.some((image) => typeof image?.id !== 'string')) {
      throw adapterError('qq.invalid-reply');
    }

    const replyTo = reply?.replyTo ?? (this.quoteReplies && !event.proactive ? event.id : null);
    const mention = group && this.mentionSender && !event.proactive ? numericId(event.actorId) : null;
    const parts = reply?.segments ?? [
      ...(replyTo == null ? [] : [{ type: 'reply', id: replyTo }]),
      ...(mention ? [{ type: 'at', target: mention }] : []),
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
      } else if (part?.type === 'at' && group && numericId(part.target)) {
        message.push({ type: 'at', data: { qq: String(part.target) } });
      } else if (part?.type === 'face' && numericId(part.id, true) && Number(part.id) >= 0) {
        message.push({ type: 'face', data: { id: String(part.id) } });
      } else {
        throw adapterError('qq.invalid-segment');
      }
    }
    if (!message.some((part) => part.type !== 'reply' && part.type !== 'at')) throw adapterError('qq.empty-reply');

    const action = group ? 'send_group_msg' : 'send_private_msg';
    const result = await this.action(action, { [group ? 'group_id' : 'user_id']: target, message });
    const id = numericId(result?.data?.message_id, true);
    if (!id) throw adapterError('qq.send-unconfirmed', 'ambiguous');
    return { id };
  }

  async retract(event, receipt) {
    if (!this.allowRecall || !this.selfId || event?.platform !== 'qq') throw adapterError('qq.recall-disabled');
    const routing = /^(private|group):([1-9][0-9]{0,17})$/.exec(event.conversationId ?? '');
    const id = numericId(receipt, true);
    if (!routing || !id) throw adapterError('qq.recall-target-unverified');
    const params = { message_id: Number(id) };
    const verified = (await this.action('get_msg', params, { readOnly: true })).data;
    const own = numericId(verified?.sender?.user_id) === this.selfId;
    const target = routing[1] === 'group' ? verified?.group_id : (verified?.target_id ?? verified?.user_id);
    if (!own || numericId(verified?.message_id, true) !== id || verified?.message_type !== routing[1] ||
        numericId(target) !== routing[2]) throw adapterError('qq.recall-target-unverified');
    await this.action('delete_msg', params);
    return { retracted: true };
  }

  async action(action, payload, { readOnly = false } = {}) {
    let response;
    try {
      response = await this.fetch(new URL(action, this.endpoint), {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs),
        headers: { authorization: `Bearer ${this.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      const delivery = readOnly || BEFORE_CONNECT.has(error?.cause?.code) ? 'retryable' : 'ambiguous';
      throw adapterError('qq.send-request-failed', delivery);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const delivery = DEFINITE_HTTP_REJECTION.has(response.status) ? 'rejected' : readOnly ? 'retryable' : 'ambiguous';
      throw adapterError('qq.send-http-error', delivery);
    }
    let result;
    try {
      result = JSON.parse((await readBounded(response, 65_536, 'qq.send-response-too-large')).toString('utf8'));
    } catch {
      throw adapterError('qq.send-response-invalid', readOnly ? 'retryable' : 'ambiguous');
    }
    if (result?.status === 'ok' && result.retcode === 0) return result;
    if (result?.status === 'failed' && [1400, 1401, 1403, 1404].includes(result.retcode)) {
      throw adapterError('qq.send-rejected');
    }
    throw adapterError('qq.send-unconfirmed', readOnly ? 'retryable' : 'ambiguous');
  }
}
