import { operationError } from './errors.mjs';

export class PlatformSocket {
  constructor(transport, capabilities) {
    this.transport = transport;
    this.limits = capabilities;
  }

  connect() {
    return this.capabilities();
  }

  subscribe(handler) {
    this.handler = handler;
    return () => { if (this.handler === handler) this.handler = undefined; };
  }

  receive(event) {
    return this.handler?.(event);
  }

  capabilities(event) {
    return typeof this.limits === 'function' ? this.limits(event) : this.limits;
  }

  async send(conversationId, payload, { event, sequence }) {
    if (event?.conversationId !== conversationId || typeof payload?.text !== 'string' ||
        !Array.isArray(payload.media) || Object.keys(payload).some(key => !['text', 'media'].includes(key))) {
      throw operationError('SOCKET_PAYLOAD_INVALID');
    }
    return this.transport.send(event, payload, { sequence });
  }
}

// Sentence and grapheme boundaries are selected centrally. Joining the parts yields the exact source.
export function splitText(text, byteLimit) {
  if (Buffer.byteLength(text) <= byteLimit) return [text];
  const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' });
  const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  const parts = [];
  let current = '';
  let bytes = 0;
  const append = unit => {
    const size = Buffer.byteLength(unit);
    if (size > byteLimit) throw operationError('OUTPUT_GRAPHEME_TOO_LARGE');
    if (bytes + size > byteLimit) {
      parts.push(current);
      current = '';
      bytes = 0;
    }
    current += unit;
    bytes += size;
  };
  for (const { segment } of sentences.segment(text)) {
    if (Buffer.byteLength(segment) <= byteLimit) append(segment);
    else for (const unit of graphemes.segment(segment)) append(unit.segment);
  }
  if (current) parts.push(current);
  return parts;
}

export async function deliver(socket, event, reply, reserve) {
  const limits = socket.capabilities(event);
  const parts = splitText(reply.text, limits.textBytes);
  const media = reply.media ?? [];
  if (parts.length > (limits.maxParts ?? 5) || (parts.length > 1 && media.length) || (media.length && !limits.media)) {
    throw operationError('OUTPUT_FORMAT_UNSUPPORTED');
  }
  reserve(parts.length);
  let receipt;
  for (const [index, text] of parts.entries()) {
    try {
      receipt = await socket.send(event.conversationId, { text, media }, { event, sequence: index + 1 });
    } catch (error) {
      if (index > 0) throw operationError('OUTPUT_PARTIALLY_DELIVERED', 'ambiguous');
      throw error;
    }
  }
  return parts.length === 1 ? receipt : { id: null };
}
