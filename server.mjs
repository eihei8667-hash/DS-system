import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { startScheduler } from './core/brain.mjs';
import { loadConfig } from './core/config.mjs';
import { operationError, safeCode } from './core/errors.mjs';
import { createRuntime } from './core/runtime.mjs';

const loopback = new Set(['::1', '127.0.0.1', '::ffff:127.0.0.1']);

function send(response, status, text) {
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
  });
  response.end(text);
}

function take(request, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on('data', value => {
      total += value.length;
      if (total <= max) {
        chunks.push(value);
      } else {
        reject(operationError('BODY_TOO_LARGE'));
        request.pause();
      }
    });
    request.on('error', reject);
    request.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function verifyQQ(raw, signature, secret) {
  if (typeof signature !== 'string' || !/^sha1=[a-f0-9]{40}$/.test(signature)) return false;
  return timingSafeEqual(createHmac('sha1', secret).update(raw).digest(), Buffer.from(signature.slice(5), 'hex'));
}

export function createHttpHandler({ brain, adapters }, config, log = () => {}) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let inFlight = 0;
  return async (request, response) => {
    const url = new URL(request.url?.startsWith('/') && !request.url.startsWith('//') ? request.url : '/', 'http://local');
    if (!loopback.has(request.socket.remoteAddress)) return send(response, 403, 'forbidden');
    if (url.pathname === '/healthz' && request.method === 'GET') return send(response, 200, 'ok');
    const qq = url.pathname === '/events/qq' && adapters.qq && request.method === 'POST';
    const wechat = url.pathname === '/events/wechat' && adapters.wechat && ['GET', 'POST'].includes(request.method);
    if (!qq && !wechat) return send(response, 404, 'not found');
    if (inFlight >= 8) return send(response, 503, 'busy');
    inFlight += 1;
    try {
      if (wechat && request.method === 'GET') return send(response, 200, adapters.wechat.challenge(url));
      const raw = await take(request, qq ? 128 * 1024 : 64 * 1024);
      let event;
      if (qq) {
        if (!verifyQQ(raw, request.headers['x-signature'], config.secrets.qqWebhook)) {
          return send(response, 403, 'forbidden');
        }
        const payload = JSON.parse(decoder.decode(raw));
        event = await adapters.qq.normalize(payload, { authorize: input => brain.accepts(input) });
      } else {
        event = await adapters.wechat.normalize(url, decoder.decode(raw));
      }
      brain.ingest(event);
      return send(response, 200, wechat ? 'success' : 'ok');
    } catch (error) {
      const code = safeCode(error, 'INVALID_EVENT');
      if (code === 'BODY_TOO_LARGE') {
        response.setHeader('Connection', 'close');
        response.once('finish', () => request.destroy());
        return send(response, 413, 'request too large');
      }
      if (code === 'WECHAT_SIGNATURE') return send(response, 403, 'forbidden');
      if (code.startsWith('SQLITE') || code === 'ERR_SQLITE_ERROR') {
        log('ingest_failed', { code });
        return send(response, 503, 'temporarily unavailable');
      }
      return send(response, 400, 'invalid event');
    } finally {
      inFlight -= 1;
    }
  };
}

function log(event, attributes = {}) {
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), event, ...attributes }) + '\n');
}

export async function start(config = loadConfig(), options = {}) {
  const report = options.log ?? log;
  const runtime = createRuntime(config, { ...options, log: report });
  const server = createServer({ requestTimeout: 12_000, headersTimeout: 6_000, maxHeaderSize: 4096 },
    createHttpHandler(runtime, config, report));
  server.maxConnections = 40;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.listen.port, config.listen.host, resolve);
    });
  } catch (error) {
    runtime.close();
    throw error;
  }
  let closing;
  const application = { server, store: runtime.store, close() {
    closing ??= Promise.all([new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
      stop()]).finally(() => runtime.close());
    return closing;
  } };
  const stop = startScheduler({ brain: runtime.brain, bili: runtime.adapters.bili,
    pollMs: config.bili.pollSeconds * 1000, log: report, onFatal: () => {
      application.close().then(options.onFatal, options.onFatal);
    } });
  report('service_started');
  return application;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const running = await start(loadConfig(), { onFatal: () => { process.exitCode = 1; } });
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => running.close().catch(error => {
        log('shutdown_failed', { code: safeCode(error) });
        process.exitCode = 1;
      }));
    }
  } catch (error) {
    log('startup_failed', { code: safeCode(error, 'STARTUP_FAILED') });
    process.exitCode = 1;
  }
}
