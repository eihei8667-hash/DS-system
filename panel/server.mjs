import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, statfs } from 'node:fs/promises';
import { createServer } from 'node:http';
import { cpus, freemem, loadavg, totalmem, uptime } from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Automation, platforms } from '../core/automation.mjs';
import { loadConfig } from '../core/config.mjs';
import { operationError, safeCode } from '../core/errors.mjs';
import { mediaStatus } from '../core/media-retention.mjs';
import { runtimePaths } from '../core/runtime.mjs';
import { Store } from '../core/store.mjs';
import { taskStatus } from '../core/tasks.mjs';

const run = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest();
const files = {
  '/': ['text/html; charset=utf-8', './panel.html'],
  '/panel.js': ['text/javascript; charset=utf-8', './panel.js'],
  '/panel.css': ['text/css; charset=utf-8', './panel.css']
};

function respond(res, status, value, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  });
  res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
}

async function body(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 4096) throw operationError('PANEL_BODY_LIMIT');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sessionMatches(value, tokenHash) {
  if (typeof value !== 'string' || !/^Basic [A-Za-z0-9+/=]{2,256}$/.test(value)) return false;
  const supplied = Buffer.from(value.slice(6), 'base64').toString('utf8');
  return timingSafeEqual(digest(supplied), tokenHash);
}

async function logs() {
  if (process.platform !== 'linux') return [];
  try {
    const { stdout } = await run('/usr/bin/journalctl', ['-u', 'ds-system.service', '-n', '80', '--no-pager', '-o', 'cat'],
      { timeout: 3000, maxBuffer: 96 * 1024 });
    return stdout.split('\n').flatMap(line => {
      try {
        const value = JSON.parse(line);
        if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z$/.test(value.time ?? '') ||
            !/^[a-z][a-z0-9_]{2,45}$/.test(value.event ?? '')) return [];
        return [{ time: value.time, event: value.event, ...(/^[A-Z][A-Z0-9_]{2,49}$/.test(value.code ?? '')
          ? { code: value.code } : {}) }];
      } catch { return []; }
    });
  } catch { return null; }
}

export async function startPanel(config = loadConfig(), { port = 8777, restartEnabled = false, restart } = {}) {
  const token = config.secrets.panelToken;
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(token ?? '')) throw operationError('PANEL_TOKEN_REQUIRED');
  const tokenHash = digest('operator:' + token);
  const csrf = randomBytes(32).toString('base64url');
  const paths = runtimePaths(config.runtimeDirectory);
  const store = new Store(paths.brain);
  const automation = new Automation(paths.usage, config.automation);
  const controlRestart = restart ?? (() => run('/usr/bin/sudo',
    ['-n', '/usr/bin/systemctl', 'restart', 'ds-system.service'], { timeout: 115_000, maxBuffer: 16 * 1024 }));
  let restarting = false;
  const server = createServer({ requestTimeout: 8000, headersTimeout: 5000, maxHeaderSize: 4096 }, async (req, res) => {
    try {
      // The forwarded host port can differ from the server port.
      if (req.socket.remoteAddress !== '127.0.0.1' || !/^127\.0\.0\.1:[0-9]{1,5}$/.test(req.headers.host ?? '')) {
        return respond(res, 403, { code: 'PANEL_LOOPBACK_ONLY' });
      }
      if (!sessionMatches(req.headers.authorization, tokenHash)) {
        res.setHeader('WWW-Authenticate', 'Basic realm="DS-system", charset="UTF-8"');
        return respond(res, 401, { code: 'PANEL_AUTH_REQUIRED' });
      }
      const url = new URL(req.url, 'http://' + req.headers.host);
      if (url.host !== req.headers.host) return respond(res, 403, { code: 'PANEL_ORIGIN' });
      if (req.method === 'GET' && Object.hasOwn(files, url.pathname)) {
        const [type, file] = files[url.pathname];
        return respond(res, 200, await readFile(new URL(file, import.meta.url)), type);
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const disk = await statfs(config.runtimeDirectory);
        let online = false;
        try {
          const healthHost = config.listen.host.includes(':') ? '[' + config.listen.host + ']' : config.listen.host;
          const response = await fetch(`http://${healthHost}:${config.listen.port}/healthz`, {
            redirect: 'error', signal: AbortSignal.timeout(1200)
          });
          online = response.ok;
          await response.body?.cancel();
        } catch {}
        return respond(res, 200, {
          csrf, online, restartEnabled, restarting, inbox: store.status(), issues: store.deliveryIssues(),
          reviews: store.pendingReviews(), quotas: automation.quotas(), usage: automation.usage(),
          quiet: Boolean(automation.quietDelay()), pauses: automation.pauses(),
          enabled: { qq: config.qq.enabled, 'qq-official': config.qqOfficial.enabled, bili: config.bili.enabled,
            wechat: config.wechat.enabled, 'wechat-personal': config.wechatPersonal.enabled },
          media: mediaStatus(paths.mediaIndex), tasks: taskStatus(paths.tasks),
          host: { uptime: uptime(), load: loadavg()[0], cores: cpus().length, freeMemory: freemem(),
            totalMemory: totalmem(), diskBytes: disk.blocks * disk.bsize, freeDisk: disk.bavail * disk.bsize }
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/logs') return respond(res, 200, { logs: await logs() });
      if (req.method === 'POST' && url.pathname === '/api/control') {
        if (req.headers.origin !== 'http://' + req.headers.host || req.headers['x-ds-csrf'] !== csrf ||
            req.headers['content-type'] !== 'application/json') {
          return respond(res, 403, { code: 'PANEL_ORIGIN' });
        }
        const action = await body(req);
        if (action?.kind === 'pause' && platforms.includes(action.platform) && typeof action.paused === 'boolean') {
          automation.setPaused(action.platform, action.paused);
        } else if (action?.kind === 'quota') {
          automation.setQuota(action.key, action.value);
        } else if (action?.kind === 'restart' && restartEnabled && !restarting) {
          restarting = true;
          try { await controlRestart(); }
          catch { return respond(res, 503, { code: 'PANEL_RESTART_FAILED_OR_UNCONFIRMED' }); }
          finally { restarting = false; }
        } else {
          return respond(res, 400, { code: 'PANEL_ACTION_INVALID' });
        }
        return respond(res, 200, { ok: true });
      }
      return respond(res, 404, { code: 'PANEL_ROUTE' });
    } catch (error) {
      if (!res.headersSent) respond(res, 400, { code: safeCode(error, 'PANEL_REQUEST_FAILED') });
    }
  });
  server.maxConnections = 16;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (error) {
    automation.close();
    store.close();
    throw error;
  }
  return { server, async close() {
    await new Promise(resolve => server.close(resolve));
    automation.close();
    store.close();
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const port = Number(process.env.DS_PANEL_PORT ?? 8777);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw operationError('PANEL_PORT_INVALID');
    const panel = await startPanel(loadConfig(), { port, restartEnabled: process.env.DS_PANEL_RESTART === '1' });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => panel.close());
  } catch (error) {
    console.error(JSON.stringify({ code: safeCode(error, 'PANEL_START_FAILED') }));
    process.exitCode = 1;
  }
}
