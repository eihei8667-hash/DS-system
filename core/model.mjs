import { operationError } from './errors.mjs';

const maxResponse = 256 * 1024;

async function readResponse(response) {
  if (!response.body) throw operationError('MODEL_INVALID_RESPONSE', 'retryable');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxResponse) throw operationError('MODEL_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (error.code) throw error;
    throw operationError('MODEL_INVALID_RESPONSE', 'retryable');
  } finally {
    reader.cancel().catch(() => {});
  }
}

export class ChatModel {
  constructor({ endpoint, name, key, vision = false, thinking = null, maxReplyTokens,
    mediaStore, fetchImpl = fetch }) {
    Object.assign(this, { endpoint, name, key, vision, thinking, maxReplyTokens, mediaStore, fetchImpl });
  }

  async generate(messages, { media = [], beforeRequest = () => {}, json = false, maxTokens = this.maxReplyTokens } = {}) {
    let prompt = messages;
    if (this.vision && media.length) {
      const index = messages.length - 1;
      const content = [{ type: 'text', text: messages[index].content }];
      for (const item of media.slice(0, 2)) {
        let image;
        try {
          image = await this.mediaStore.read(item.id);
        } catch (error) {
          if (['media.not-found', 'media.evicted'].includes(error.code)) continue;
          throw error;
        }
        if (image.size > 4 * 1024 * 1024) continue;
        content.push({ type: 'image_url', image_url: {
          url: `data:${image.mime};base64,${Buffer.from(image.bytes).toString('base64')}`
        } });
      }
      if (content.length > 1) prompt = [...messages.slice(0, index), { role: 'user', content }];
    }
    await beforeRequest();
    let response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.name, messages: prompt, max_tokens: maxTokens, stream: false,
          ...(json ? { response_format: { type: 'json_object' } } : {}),
          ...(this.thinking === null ? {} : { thinking: { type: this.thinking ? 'enabled' : 'disabled' } })
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(45_000)
      });
    } catch {
      throw operationError('MODEL_CONNECTION', 'retryable');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 429 || response.status >= 500) throw operationError('MODEL_BUSY', 'retryable');
      throw operationError('MODEL_REQUEST_REJECTED');
    }
    const data = await readResponse(response);
    const choice = data.choices?.[0];
    const text = choice?.message?.content;
    if (choice?.finish_reason === 'length') throw operationError('MODEL_REPLY_TRUNCATED');
    if (typeof text !== 'string' || !text.trim() || text.length > 8000) {
      throw operationError('MODEL_EMPTY_REPLY', 'retryable');
    }
    return { text, media: [] };
  }
}
