import { operationError, safeCode } from './errors.mjs';
import { ToolRegistry, outputAllowed } from './tools.mjs';

const maxAttempts = 3;
const eventTtl = 24 * 60 * 60 * 1000;

export class Brain {
  constructor({ store, memory, sessions, automation, persona, model, adapters, authorize = () => true,
    protectedValues = [], log = () => {}, clock = Date.now }) {
    Object.assign(this, { store, sessions, automation, persona, model, adapters, authorize, log, clock });
    this.tools = new ToolRegistry()
      .add('memory.recall', ({ event, episodeId }) => memory.recall(event, { beforeId: episodeId }))
      .add('memory.recordUse', related => memory.recordUse(related))
      .add('reply.check', text => outputAllowed(text, protectedValues));
  }

  accepts(event) {
    if (!event || !this.authorize(event)) return false;
    const age = this.clock() - Date.parse(event.occurredAt);
    return Number.isFinite(age) && age <= eventTtl && age >= -5 * 60_000;
  }

  ingest(event) {
    return this.accepts(event) ? this.store.ingest(event) : null;
  }

  async step() {
    const work = this.store.claim();
    if (!work) return false;
    const { event, episodeId, stage, attempts, sendAttempts } = work;
    const sending = stage === 'sending';
    const transport = this.adapters[event.platform];
    if (!transport || transport.allowWrites === false || !this.authorize(event) ||
        this.clock() - Date.parse(event.occurredAt) > eventTtl) {
      this.store.skip(episodeId, 'DELIVERY_DISABLED_OR_EXPIRED');
      return true;
    }
    const delay = this.automation.quietDelay();
    if (delay) {
      this.store.defer(episodeId, delay);
      return true;
    }
    try {
      if (sending) {
        if (!this.tools.run('reply.check', work.reply.text)) throw operationError('REPLY_BLOCKED');
        this.automation.reserve({ sends: 1 });
        const receipt = await transport.send(event, work.reply);
        this.store.sent(episodeId, receipt);
      } else {
        const recall = this.tools.run('memory.recall', { event, episodeId });
        const visionReserve = this.model.vision ? 1500 * Math.min(2, event.media.length) : 0;
        const plan = this.sessions.plan(event, { episodeId, systemPrompt: this.persona, recall, visionReserve });
        const reply = await this.model.generate(plan.messages, {
          media: event.media,
          beforeRequest: () => this.automation.reserve({
            requests: 1,
            tokens: plan.estimatedTokens + this.sessions.maxReplyTokens
          })
        });
        if (!this.tools.run('reply.check', reply.text)) throw operationError('REPLY_BLOCKED');
        if (this.store.prepare(episodeId, reply, plan.sessionId)) {
          try {
            this.tools.run('memory.recordUse', plan.selectedRelated);
          } catch (error) {
            this.log('recall_counter_failed', { code: safeCode(error) });
          }
        }
      }
    } catch (error) {
      const code = safeCode(error);
      if (error.delivery === 'deferred') {
        this.store.defer(episodeId, 15 * 60_000);
        return true;
      }
      const count = sending ? sendAttempts : attempts;
      const retry = error.delivery === 'retryable' && count < maxAttempts;
      this.store.fail(episodeId, code, {
        ...(retry ? { retryMs: 5_000 * 2 ** (count - 1) } : {}),
        ambiguous: sending && !['rejected', 'retryable'].includes(error.delivery)
      });
      this.log('work_failed', { code });
    }
    return true;
  }
}

export function startScheduler({ brain, bili, pollMs, log, onFatal = () => {}, now = Date.now }) {
  let running = null;
  let polling = null;
  let nextPoll = now();
  let stopped = false;
  const pollError = error => log('poll_failed', { code: safeCode(error, 'BILI_POLL_FAILED') });
  const tick = () => {
    if (stopped) return;
    if (bili && !polling && now() >= nextPoll) {
      polling = (async () => {
        try {
          for (const event of await bili.poll({ onError: pollError })) {
            if (stopped) break;
            brain.ingest(event);
          }
        } catch (error) {
          pollError(error);
        } finally {
          nextPoll = now() + pollMs;
          polling = null;
        }
      })();
    }
    if (!running) {
      running = (async () => {
        try {
          for (let count = 0; !stopped && count < 12; count += 1) {
            if (!await brain.step()) break;
          }
        } catch (error) {
          log('worker_failed', { code: safeCode(error) });
          stopped = true;
          clearInterval(timer);
          queueMicrotask(onFatal);
        } finally {
          running = null;
        }
      })();
    }
  };
  const timer = setInterval(tick, 1000);
  tick();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await Promise.allSettled([running, polling]);
  };
}
