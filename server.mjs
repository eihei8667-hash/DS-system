import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { startScheduler } from './core/brain.mjs';
import { loadConfig } from './core/config.mjs';
import { operationError, safeCode } from './core/errors.mjs';
import { checkRuntime } from './core/preflight.mjs';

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

export function createHttpHandler({ brain, adapters }, config, log = () => {}) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let inFlight = 0;
  return async (request, response) => {
    const url = new URL(request.url?.startsWith('/') && !request.url.startsWith('//') ? request.url : '/', 'http://local');
    if (!loopback.has(request.socket.remoteAddress)) return send(response, 403, 'forbidden');
    if (url.pathname === '/healthz' && request.method === 'GET') return send(response, 200, 'ok');
    const qq = url.pathname === '/events/qq' && adapters.qq && !config.qq?.eventWebSocket && request.method === 'POST';
    const qqOfficial = url.pathname === '/events/qq-official' && adapters['qq-official'] && request.method === 'POST';
    const wechat = url.pathname === '/events/wechat' && adapters.wechat && ['GET', 'POST'].includes(request.method);
    if (!qq && !wechat && !qqOfficial) return send(response, 404, 'not found');
    if (inFlight >= 8) return send(response, 503, 'busy');
    inFlight += 1;
    try {
      if (wechat && request.method === 'GET') return send(response, 200, adapters.wechat.challenge(url));
      const raw = await take(request, qq || qqOfficial ? 128 * 1024 : 64 * 1024);
      let event;
      if (qq) {
        event = await adapters.qq.receiveHttp(raw, request.headers['x-signature'], input => brain.accepts(input));
      } else if (qqOfficial) {
        const official = adapters['qq-official'];
        const { packet, challenge } = official.authenticate(raw, request.headers);
        if (challenge) {
          response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          return response.end(JSON.stringify(challenge));
        }
        event = await official.normalize(packet, { authorize: input => brain.accepts(input) });
      } else {
        event = await adapters.wechat.normalize(url, decoder.decode(raw));
      }
      if (typeof brain.receive === 'function') brain.receive(event);
      else brain.ingest(event);
      return send(response, 200, wechat ? 'success' : 'ok');
    } catch (error) {
      const code = safeCode(error, 'INVALID_EVENT');
      if (code === 'BODY_TOO_LARGE') {
        response.setHeader('Connection', 'close');
        response.once('finish', () => request.destroy());
        return send(response, 413, 'request too large');
      }
      if (['ONEBOT_SIGNATURE', 'WECHAT_SIGNATURE', 'QQ_OFFICIAL_SIGNATURE'].includes(code)) return send(response, 403, 'forbidden');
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
  await checkRuntime();
  const { createRuntime } = await import('./core/runtime.mjs');
  const report = options.log ?? log;
  const runtime = await createRuntime(config, { ...options, log: report });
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
      stop(), stopOneBot?.()]).finally(() => runtime.close());
    return closing;
  } };
  const stop = startScheduler({ brain: runtime.brain, bili: runtime.adapters.bili,
    personal: runtime.adapters['wechat-personal'], personalPollMs: config.wechatPersonal.pollSeconds * 1000,
    tasks: runtime.tasks, mediaStore: runtime.mediaStore, pollMs: config.bili.pollSeconds * 1000, log: report, onFatal: () => {
      application.close().then(options.onFatal, options.onFatal);
    } });
  let stopOneBot;
  try {
    stopOneBot = runtime.adapters.qq?.connectEvents(runtime.brain, report);
  } catch (error) {
    await application.close();
    throw error;
  }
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
