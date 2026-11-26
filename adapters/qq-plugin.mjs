import { createHmac, timingSafeEqual } from 'node:crypto';
import { operationError } from '../core/errors.mjs';
import { startOneBotEvents } from './onebot-events.mjs';
import { QQAdapter } from './qq.mjs';

// DS-system owns the dialogue. This plugin owns the personal QQ transport.
export class PersonalQQPlugin extends QQAdapter {
  constructor({ webhookSecret, eventWebSocket, websocketToken, ...options }) {
    super(options);
    this.webhookSecret = webhookSecret;
    this.eventWebSocket = eventWebSocket;
    this.websocketToken = websocketToken || options.accessToken;
  }

  async receiveHttp(raw, signature, authorize) {
    if (this.eventWebSocket || typeof signature !== 'string' || !/^sha1=[a-f0-9]{40}$/.test(signature) ||
        !this.webhookSecret ||
        !timingSafeEqual(createHmac('sha1', this.webhookSecret).update(raw).digest(), Buffer.from(signature.slice(5), 'hex'))) {
      throw operationError('ONEBOT_SIGNATURE');
    }
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    return this.normalize(payload, { authorize });
  }

  connectEvents(brain, log) {
    if (!this.eventWebSocket) return undefined;
    return startOneBotEvents({
      endpoint: this.eventWebSocket, token: this.websocketToken, adapter: this, brain, log
    });
  }
}
