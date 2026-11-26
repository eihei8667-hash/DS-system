import { lstatSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { BiliAdapter } from '../adapters/bili.mjs';
import { BiliDiscovery } from '../adapters/bili-discovery.mjs';
import { acquireWorker } from '../core/automation.mjs';
import { loadConfig } from '../core/config.mjs';
import { operationError, safeCode } from '../core/errors.mjs';
import { protectedValues, runtimePaths } from '../core/runtime.mjs';
import { extractBiliFrames } from './bili-frames.mjs';

const argumentCounts = new Map(Object.entries({
  video: [1], comments: [1, 2], thread: [2, 3], space: [1], search: [1, 2], dynamics: [1],
  'share-list': [0], 'dynamic-draft': [0], 'activity-counts': [0],
  'favorite-issues': [0], 'favorite-resolve': [2], frames: [3]
}));
const catalogCommands = new Set(['video', 'comments', 'thread', 'space', 'search', 'dynamics']);

function page(value) {
  if (value === undefined) return 1;
  if (!/^[1-5]$/.test(value)) throw operationError('BILI_INVALID_LIMIT');
  return Number(value);
}

async function inspectCatalog(command, args, config) {
  if (!config.bili.enabled) throw operationError('BILI_CATALOG_DISABLED');
  const adapter = new BiliAdapter({ ...config.bili, cookie: config.secrets.biliCookie,
    protectedIds: protectedValues(config) });
  const [value, next, third] = args;
  if (command === 'comments') return adapter.comments(value, { page: page(next) });
  if (command === 'thread') return adapter.comments(value, { rootId: next, page: page(third) });
  if (command === 'search') return adapter.search(value, { page: page(next) });
  return adapter[command](value);
}

async function execute([command, ...args]) {
  if (!argumentCounts.get(command)?.includes(args.length)) throw operationError('BILI_TOOL_USAGE');
  if (process.platform !== 'win32') process.umask(0o077);
  if (command === 'frames') return extractBiliFrames(...args);
  const config = loadConfig();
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
