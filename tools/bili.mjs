import { lstatSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { BiliAdapter } from '../adapters/bili.mjs';
import { BiliDiscovery } from '../core/bili-tasks.mjs';
import { acquireWorker, Automation } from '../core/automation.mjs';
import { loadConfig } from '../core/config.mjs';
import { operationError, safeCode } from '../core/errors.mjs';
import { protectedValues, runtimePaths } from '../core/runtime.mjs';
import { extractBiliFrames } from './bili-frames.mjs';
import { Store } from '../core/store.mjs';

const argumentCounts = new Map(Object.entries({
  video: [1], comments: [1, 2], thread: [2, 3], space: [1], search: [1, 2], dynamics: [1],
  dynamic: [1], danmaku: [1, 2], 'live-danmaku': [1], 'draft-dynamic': [1], 'draft-danmaku': [3],
  'draft-live-danmaku': [1],
  'share-list': [0], 'dynamic-draft': [0], 'activity-counts': [0],
  'favorite-issues': [0], 'favorite-resolve': [2], frames: [3]
}));
const catalogCommands = new Set(['video', 'comments', 'thread', 'space', 'search', 'dynamics']);
const publicActions = new Set(['draft-dynamic', 'draft-danmaku', 'draft-live-danmaku']);

function page(value) {
  if (value === undefined) return 1;
  if (!/^[1-5]$/.test(value)) throw operationError('BILI_INVALID_LIMIT');
  return Number(value);
}

function catalog(config) {
  if (!config.bili.enabled) throw operationError('BILI_CATALOG_DISABLED');
  return new BiliAdapter({ ...config.bili, cookie: config.secrets.biliCookie,
    protectedIds: protectedValues(config) });
}

async function inspectCatalog(command, args, config) {
  const adapter = catalog(config);
  const [value, next, third] = args;
  if (command === 'comments') return adapter.comments(value, { page: page(next) });
  if (command === 'thread') return adapter.comments(value, { rootId: next, page: page(third) });
  if (command === 'search') return adapter.search(value, { page: page(next) });
  return adapter[command](value);
}

function videoPage(value = '1') {
  if (!/^\d{1,4}$/.test(value) || Number(value) < 1 || Number(value) > 1000) throw operationError('BILI_INVALID_PAGE');
  return Number(value);
}

async function queueAction(command, args, config) {
  const direct = command === 'draft-dynamic';
  if (!config.bili.allowWrites || !(direct ? config.bili.allowDynamicReplies : config.bili.allowDanmaku)) {
    throw operationError('BILI_PUBLIC_ACTION_DISABLED');
  }
  const adapter = catalog(config);
  const paths = runtimePaths(config.runtimeDirectory);
  const automation = new Automation(paths.usage, config.automation);
  let store;
  try {
    if (automation.isPaused('bili')) throw operationError('PLATFORM_PAUSED');
    let event;
    if (direct) {
      const detail = await adapter.dynamic(args[0]);
      if (detail.author === adapter.selfId) throw operationError('BILI_DYNAMIC_TARGET_UNVERIFIED');
      event = { id: 'dynamic-root:' + detail.id, conversationId: 'action:dynamic:' + detail.id,
        actorId: detail.author, text: detail.text,
        target: { kind: 'dynamic-root', id: detail.id, oid: detail.oid, type: detail.type } };
    } else if (command === 'draft-danmaku') {
      const pageNumber = videoPage(args[1]);
      if (!/^\d{1,6}(?:\.\d{1,3})?$/.test(args[2])) throw operationError('BILI_DANMAKU_POSITION');
      const progress = Math.round(Number(args[2]) * 1000);
      const part = await adapter.danmaku(args[0], {
        page: pageNumber, limit: 8, fromMs: Math.max(0, progress - 8000), toMs: progress + 8000
      });
      if (progress >= part.durationSeconds * 1000) throw operationError('BILI_DANMAKU_POSITION');
      event = { id: `video-danmaku:${part.cid}:${progress}`, conversationId: 'action:video:' + part.cid,
        actorId: 'public-video', text: JSON.stringify({ title: part.title, progress, nearby: part.messages }),
        target: { kind: 'video-danmaku', bvid: part.bvid, page: pageNumber, cid: part.cid, progress } };
    } else {
      const live = await adapter.liveDanmaku(args[0], { limit: 8 });
      if (!live.live) throw operationError('BILI_LIVE_NOT_ACTIVE');
      const slot = Math.floor(Date.now() / 300_000);
      event = { id: `live-danmaku:${live.room}:${slot}`, conversationId: 'action:live:' + live.room,
        actorId: 'public-live', text: JSON.stringify({ title: live.title, recent: live.messages }),
        target: { kind: 'live-danmaku', room: live.room } };
    }
    store = new Store(paths.brain);
    return store.ingest({ ...event, platform: 'bili', occurredAt: new Date().toISOString(), media: [] });
  } finally {
    try { store?.close(); } finally { automation.close(); }
  }
}

async function execute([command, ...args]) {
  if (!argumentCounts.get(command)?.includes(args.length)) throw operationError('BILI_TOOL_USAGE');
  if (process.platform !== 'win32') process.umask(0o077);
  if (command === 'frames') return extractBiliFrames(...args);
  const config = loadConfig();
  if (publicActions.has(command)) return queueAction(command, args, config);
  if (command === 'danmaku') return catalog(config).danmaku(args[0], { page: videoPage(args[1]) });
  if (command === 'live-danmaku') return catalog(config).liveDanmaku(args[0]);
  if (command === 'dynamic') {
    const { id, text } = await catalog(config).dynamic(args[0]);
    return { id, text };
  }
  if (catalogCommands.has(command)) return inspectCatalog(command, args, config);
  const filename = join(config.runtimeDirectory, 'bili-discovery.sqlite');
  if (!existsSync(filename)) {
    if (command === 'favorite-resolve') throw operationError('BILI_FAVORITE_ISSUE_NOT_FOUND');
    if (command === 'activity-counts') return {};
    return command === 'dynamic-draft' ? null : [];
  }
  if (!lstatSync(filename).isFile()) throw operationError('BILI_DISCOVERY_DB_UNSAFE');
  const paths = runtimePaths(config.runtimeDirectory);
  const unlock = command === 'favorite-resolve' ? acquireWorker(paths.worker) : null;
  let discovery;
  try {
    discovery = new BiliDiscovery({
      filename, options: { ...config.bili.discovery, timezone: config.automation.timezone }
    });
    if (command === 'share-list') return discovery.list();
    if (command === 'dynamic-draft') return discovery.latestDraft();
    if (command === 'activity-counts') return discovery.legacyActivityCounts();
    if (command === 'favorite-issues') return discovery.favoriteIssues();
    if (!discovery.resolveFavorite(...args)) throw operationError('BILI_FAVORITE_ISSUE_NOT_FOUND');
    return { resolved: true };
  } finally {
    try { discovery?.close(); } finally { unlock?.(); }
  }
}

try {
  process.stdout.write(JSON.stringify(await execute(process.argv.slice(2)), null, 2) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ code: safeCode(error, 'BILI_TOOL_FAILED') }) + '\n');
  process.exitCode = 1;
}
