import { createHash, randomUUID } from 'node:crypto';
import { operationError } from '../core/errors.mjs';
import { readBounded } from './media.mjs';

const protocol = 'wechat-personal-atspi-v1';
const safeAlias = /^[a-zA-Z0-9_-]{1,64}$/;
const safeToken = /^[a-zA-Z0-9_-]{32,128}$/;
const digestId = /^[a-f0-9]{64}$/;
const tailLimit = 80;
const bodyLimit = 128 * 1024;
const preAction = new Set(['BUSY', 'CHAT_UNAVAILABLE', 'PANE_STALE', 'DESKTOP_UNAVAILABLE', 'COMPOSER_NOT_READY']);
const attachmentMarkers = new Set(['image', 'sticker', 'voice', 'video', 'file', 'link', 'forward', 'other']);

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function validatePersonalChats(chats) {
  if (!Array.isArray(chats) || chats.length > 12) throw operationError('WECHAT_PERSONAL_CHATS_INVALID');
  const known = new Set();
  return chats.map(item => {
    const words = item?.wakeWords ?? [];
    if (!safeAlias.test(item?.id ?? '') || known.has(item.id) || !['private', 'group'].includes(item?.kind) ||
        !Array.isArray(words) || words.length > 12 || words.some(word => typeof word !== 'string' ||
          !word || word.length > 40 || /[\p{Cc}\s@]/u.test(word))) {
      throw operationError('WECHAT_PERSONAL_CHATS_INVALID');
    }
    known.add(item.id);
    return { id: item.id, kind: item.kind, wakeWords: words };
  });
}

function endpointFor(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username ||
        url.password || url.pathname !== '/' || url.search || url.hash || !url.port) throw new Error();
    return url;
  } catch {
    throw operationError('WECHAT_PERSONAL_ENDPOINT_INVALID');
  }
}

function groupWake(text, words) {
  const normalized = text.normalize('NFKC').trimStart();
  return words.some(word => {
    const wake = word.normalize('NFKC');
    return [wake, '@' + wake].some(prefix => {
      if (!normalized.startsWith(prefix)) return false;
      const next = normalized.slice(prefix.length, prefix.length + 1);
      return !next || /[\s,，.!！？?。:：、]/u.test(next);
    });
  });
}

function parseRows(payload) {
  if (!Array.isArray(payload.rows) || payload.rows.length > tailLimit) throw operationError('WECHAT_PERSONAL_REPLY_INVALID');
  return payload.rows.map(row => {
    if (!digestId.test(row?.fingerprint ?? '') || !['incoming', 'outgoing', 'unknown'].includes(row?.direction) ||
        !(row?.kind === 'text' || attachmentMarkers.has(row?.kind) || row?.kind === 'system') ||
        typeof row.text !== 'string' || Buffer.byteLength(row.text) > 4000) {
      throw operationError('WECHAT_PERSONAL_REPLY_INVALID');
    }
    return row;
  });
}

function appendStart(previous, current) {
  if (!previous.length) return 0;
  if (previous.length === current.length && previous.every((value, index) => value === current[index])) return current.length;
  for (let length = Math.min(previous.length, current.length); length >= Math.min(previous.length, 2); length -= 1) {
    const tail = previous.slice(-length);
    const ends = [];
    for (let offset = 0; offset + length <= current.length; offset += 1) {
      if (tail.every((value, index) => value === current[offset + index])) ends.push(offset + length);
    }
    if (ends.length > 1) break;
    if (ends.length === 1) return ends[0];
  }
  throw operationError('WECHAT_PERSONAL_CURSOR_GAP');
}

function fixtureCursors() {
  const saved = new Map();
  return {
    getPersonalWeChatCursor: id => saved.get(id),
    savePersonalWeChatCursors: rows => rows.forEach(row => saved.set(row.id, row))
  };
}

export class WeChatPersonalAdapter {
  constructor({ endpoint, token, chats, allowWrites = false, cursorStore, fetchImpl = fetch, clock = Date.now }) {
    this.endpoint = endpointFor(endpoint);
    if (!safeToken.test(token ?? '')) throw operationError('WECHAT_PERSONAL_TOKEN_INVALID');
    this.token = token;
    this.chats = new Map(validatePersonalChats(chats).map(chat => [chat.id, chat]));
    if (!this.chats.size) throw operationError('WECHAT_PERSONAL_CHATS_INVALID');
    this.allowWrites = allowWrites;
    this.cursorStore = cursorStore ?? fixtureCursors();
    this.fetchImpl = fetchImpl;
    this.clock = clock;
    this.pendingCursors = [];
  }

  async request(action, body, { signal, sending = false } = {}) {
    const timeout = AbortSignal.timeout(sending ? 20_000 : 12_000);
    let response;
    let payload;
    try {
      response = await this.fetchImpl(new URL('/v1/' + action, this.endpoint), {
        method: 'POST', signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error',
        headers: { 'x-wechat-token': this.token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readBounded(response, bodyLimit)));
    } catch (error) {
      const beforeConnect = ['ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code);
      throw operationError('WECHAT_PERSONAL_TRANSPORT', !sending || beforeConnect ? 'retryable' : 'ambiguous');
    }
    if (payload?.protocol !== protocol || payload.chat !== body.chat) {
      throw operationError('WECHAT_PERSONAL_UNATTESTED_TARGET', sending ? 'ambiguous' : 'rejected');
    }
    if (!response.ok || payload.ok !== true) {
      if (preAction.has(payload.code) && payload.postAction === false) {
        throw operationError('WECHAT_PERSONAL_' + payload.code, 'retryable');
      }
      if (payload.postAction === false) throw operationError('WECHAT_PERSONAL_REQUEST_REJECTED');
      throw operationError('WECHAT_PERSONAL_REQUEST_UNCONFIRMED', sending ? 'ambiguous' : 'rejected');
    }
    if (payload.verified !== true) throw operationError('WECHAT_PERSONAL_UNATTESTED_TARGET', sending ? 'ambiguous' : 'rejected');
    return payload;
  }

  async poll({ signal, onError = () => {} } = {}) {
    const deadline = AbortSignal.timeout(28_000);
    const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const events = [];
    this.pendingCursors = [];
    for (const chat of this.chats.values()) {
      if (cancel.aborted) break;
      try {
        const rows = parseRows(await this.request('snapshot', { chat: chat.id }, { signal: cancel }));
        const tail = rows.map(row => row.fingerprint);
        const previous = this.cursorStore.getPersonalWeChatCursor(chat.id);
        if (!previous) {
          this.pendingCursors.push({ id: chat.id, generation: randomUUID(), sequence: 0, tail });
          continue;
        }
        const newRows = rows.slice(appendStart(previous.tail, tail));
        if (!newRows.length) continue;
        let sequence = previous.sequence;
        const occurredAt = new Date(this.clock()).toISOString();
        for (const row of newRows) {
          sequence += 1;
          if (row.direction !== 'incoming' || row.kind === 'system') continue;
          const mentioned = chat.kind === 'group' && row.kind === 'text' && groupWake(row.text, chat.wakeWords);
          events.push({
            platform: 'wechat-personal', id: digest([chat.id, previous.generation, sequence, row.fingerprint]),
            conversationId: chat.id, actorId: (chat.kind === 'private' ? 'ui-peer:' : 'ui-group:') + chat.id,
            occurredAt, timestampSource: 'observed', text: row.kind === 'text' ? row.text : '', media: [],
            mentioned, observe: row.kind !== 'text' || (chat.kind === 'group' && !mentioned),
            ...(row.kind === 'text' ? {} : { segments: [{ type: row.kind }], mediaUnavailable: 1 })
          });
        }
        this.pendingCursors.push({ id: chat.id, generation: previous.generation, sequence, tail });
      } catch (error) {
        onError(error);
      }
    }
    return events;
  }

  ackPoll() {
    if (!this.pendingCursors.length) return;
    this.cursorStore.savePersonalWeChatCursors(this.pendingCursors);
    this.pendingCursors = [];
  }

  async send(event, reply) {
    const chat = this.chats.get(event?.conversationId);
    if (!this.allowWrites || event?.platform !== 'wechat-personal' || !chat || event.observe ||
        (chat.kind === 'group' && event.mentioned !== true) || typeof reply?.text !== 'string' ||
        !reply.text.trim() || Buffer.byteLength(reply.text) > 3500 || reply.media?.length) {
      throw operationError('WECHAT_PERSONAL_WRITE_NOT_AUTHORIZED');
    }
    const response = await this.request('send', { chat: chat.id, text: reply.text }, { sending: true });
    if (!digestId.test(response.receipt ?? '') || response.postAction !== true) {
      throw operationError('WECHAT_PERSONAL_RECEIPT_UNKNOWN', 'ambiguous');
    }
    return { id: response.receipt };
  }
}
