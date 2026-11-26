import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BiliDiscovery } from '../adapters/bili-discovery.mjs';
import { acquireWorker } from '../core/automation.mjs';
import { operationError, safeCode } from '../core/errors.mjs';

const formats = new Map([
  ['watch-history-jsonl', ['watch', 'lines']],
  ['scored-jsonl', ['score', 'lines']],
  ['scores-json', ['score', 'dayBuckets']],
  ['favorites-json', ['favorite', 'array']],
  ['shares-json', ['share', 'array']],
  ['comments-jsonl', ['comment', 'lines']]
]);
const BVID = /^BV[A-Za-z0-9]{10}$/;
const cleanFieldPath = /^(?:[A-Za-z_][A-Za-z_0-9]*\.){0,4}[A-Za-z_][A-Za-z_0-9]*$/;
const blockedKeys = new Set(['__proto__', 'prototype', 'constructor']);
const defaultBvidFields = ['bvid', 'bv', 'bvId', 'BV', 'video.bvid', 'video.bv'];
const defaultTimeFields = ['at', 'time', 'timestamp', 'createdAt', 'date', 'sentAt', 'watchedAt', 'sharedAt', 'favoritedAt'];
const maxFile = 128 * 1024 * 1024;
const maxJson = 24 * 1024 * 1024;
const maxRow = 512 * 1024;
const maxRows = 500_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const bad = code => operationError(code);

const usage = `Usage: node tools/migrate-bili.mjs --source FILE --format FORMAT
  [--field-map FILE] [--array-key KEY] [--db DATABASE --apply]
Formats: watch-history-jsonl, scored-jsonl, scores-json, favorites-json, shares-json, comments-jsonl.
Default mode is dry run. No platform requests are made.`;

function regularPath(pathname) {
  return typeof pathname === 'string' && pathname.length <= 220 && cleanFieldPath.test(pathname) &&
    pathname.split('.').every(name => !blockedKeys.has(name));
}

function property(row, name) {
  for (const section of name.split('.')) {
    if (!row || !Object.hasOwn(row, section)) return undefined;
    row = row[section];
  }
  return row;
}

function parseJson(text) {
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context.source ?? '')) {
      return context.source;
    }
    return value;
  });
}

function canonical(value, depth = 0) {
  if (depth > 32) throw bad('BILI_LEGACY_ROW_DEPTH');
  if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, canonical(value[key], depth + 1)])
  );
  return value;
}

function activityDate(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    const timestamp = Number(String(value).length === 10 ? value * 1000 : value);
    if (timestamp < 100_000_000_000 || timestamp > 10_000_000_000_000) return null;
    return new Date(timestamp).toISOString();
  }
  if (typeof value !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(value).toJSON()?.slice(0, 10) === value) return value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function convert(candidate, options) {
  const { row, raw, bucket } = candidate;
  if (!row || typeof row !== 'object' || Array.isArray(row) || !Object.keys(row).length) return null;
  const bvPaths = options.fieldMap.bvid ? [options.fieldMap.bvid] : defaultBvidFields;
  const timePaths = options.fieldMap.occurredAt ? [options.fieldMap.occurredAt] : defaultTimeFields;
  const bvid = bvPaths.map(key => property(row, key)).find(value => typeof value === 'string' && BVID.test(value)) ?? null;
  const occurredAt = timePaths.map(key => activityDate(property(row, key))).find(Boolean) ??
    (row.unknownDate === true ? null : activityDate(bucket));
  const effectiveTime = row.unknownDate === true ? null : occurredAt;
  const serialized = JSON.stringify(canonical(row));
  if (Buffer.byteLength(serialized) > maxRow) throw bad('BILI_LEGACY_ROW_BYTES');
  const signature = JSON.stringify([options.kind, bucket ?? null, serialized]);
  return {
    archiveId: createHash('sha256').update(signature).digest('hex'),
    kind: options.kind, bvid, occurredAt: effectiveTime, sourceFormat: options.format,
    rawJson: raw ?? (bucket ? JSON.stringify({ dateBucket: bucket, entry: row }) : serialized)
  };
}

async function* jsonLines(handle, size) {
  if (size === 0) return;
  const stream = handle.createReadStream({ autoClose: false, start: 0, end: size - 1, highWaterMark: 64 * 1024 });
  let fragments = [];
  let length = 0;
  let tooLarge = false;
  const parseLine = () => {
    if (tooLarge) return { reason: 'tooLarge' };
    if (length === 0) return null;
    try {
      const raw = utf8.decode(Buffer.concat(fragments)).replace(/\r$/, '');
      return raw.trim() ? { row: parseJson(raw), raw } : null;
    } catch {
      return { reason: 'invalid' };
    }
  };
  for await (const bytes of stream) {
    for (let start = 0; start < bytes.length;) {
      const newline = bytes.indexOf(10, start);
      const stop = newline >= 0 ? newline : bytes.length;
      const delta = stop - start;
      if (delta) {
        length += delta;
        if (length > maxRow) {
          tooLarge = true;
          fragments = [];
        } else if (!tooLarge) fragments.push(bytes.subarray(start, stop));
      }
      if (newline < 0) break;
      const parsed = parseLine();
      if (parsed) yield parsed;
      fragments = [];
      length = 0;
      tooLarge = false;
      start = stop + 1;
    }
  }
  const last = parseLine();
  if (last) yield last;
}

async function parseDocument(handle, size, maximum) {
  if (size > maximum) throw bad('BILI_LEGACY_JSON_LIMIT');
  const bytes = await handle.readFile();
  if (bytes.length !== size || bytes.length > maximum) throw bad('BILI_LEGACY_SOURCE_CHANGED');
  try {
    return parseJson(utf8.decode(bytes));
  } catch {
    throw bad('BILI_LEGACY_JSON_INVALID');
  }
}

async function* jsonDocument(handle, size, { shape, arrayKey }) {
  const data = await parseDocument(handle, size, maxJson);
  if (shape === 'dayBuckets') {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('BILI_LEGACY_JSON_SHAPE');
    for (const [bucket, items] of Object.entries(data)) {
      if (!activityDate(bucket) || !Array.isArray(items)) {
        yield { reason: 'invalid' };
        continue;
      }
      for (const row of items) yield { row, bucket };
    }
  } else {
    const array = arrayKey ? property(data, arrayKey) : Array.isArray(data) ? data
      : data?.items ?? data?.records ?? data?.history ?? data?.shares ?? data?.favorites;
    if (!Array.isArray(array)) throw bad('BILI_LEGACY_JSON_SHAPE');
    for (const row of array) yield { row };
  }
}

async function openInput(filename) {
  const candidate = await lstat(filename);
  if (!candidate.isFile() || candidate.size > maxFile) throw bad('BILI_LEGACY_SOURCE_UNSAFE');
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > BigInt(maxFile)) throw bad('BILI_LEGACY_SOURCE_UNSAFE');
    return { handle, info };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function validateDbFile(filename, input) {
  try {
    const here = await lstat(filename, { bigint: true });
    if (!here.isFile() || (here.ino === input.ino && here.dev === input.dev) ||
        (process.platform !== 'win32' && (here.mode & 0o077n) !== 0n)) throw bad('BILI_LEGACY_DB_UNSAFE');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function openDestination(filename, sourceInfo) {
  const directory = dirname(filename);
  const lock = join(directory, 'worker.sqlite');
  if (filename === lock) throw bad('BILI_LEGACY_DB_UNSAFE');
  if (process.platform !== 'win32') process.umask(0o077);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw bad('BILI_LEGACY_DB_DIRECTORY_UNSAFE');
  }
  await validateDbFile(lock, sourceInfo);
  await validateDbFile(filename, sourceInfo);
  const release = acquireWorker(lock);
  try {
    return { archive: new BiliDiscovery({ filename }), release };
  } catch (error) {
    release();
    throw error;
  }
}

async function settings(opts) {
  const format = formats.get(opts.format);
  if (!format || typeof opts.source !== 'string' || !opts.source ||
      (opts.apply && (!opts.db || typeof opts.db !== 'string')) ||
      (opts.arrayKey && (format[1] !== 'array' || !regularPath(opts.arrayKey)))) {
    throw bad('BILI_LEGACY_OPTIONS');
  }
  let fieldMap = {};
  if (opts.fieldMap) {
    const { handle, info } = await openInput(opts.fieldMap);
    try {
      fieldMap = await parseDocument(handle, Number(info.size), 8192);
      if (!fieldMap || Array.isArray(fieldMap) || typeof fieldMap !== 'object' ||
          !Object.entries(fieldMap).every(([key, value]) => ['bvid', 'occurredAt'].includes(key) && regularPath(value))) {
        throw bad('BILI_LEGACY_FIELD_MAP');
      }
    } finally {
      await handle.close();
    }
  }
  return { ...opts, fieldMap, kind: format[0], shape: format[1] };
}

export async function migrateBili(rawOptions) {
  const options = await settings(rawOptions);
  const { handle, info } = await openInput(options.source);
  const counts = { mode: options.apply ? 'apply' : 'dry-run', seen: 0, eligible: 0, imported: 0,
    duplicate: 0, invalid: 0, tooLarge: 0, unindexed: 0, unknownTime: 0 };
  const seenIds = new Set();
  let target;
  let batch = [];
  const applyBatch = async () => {
    if (!batch.length) return;
    target ??= await openDestination(resolve(options.db), info);
    const inserted = target.archive.transaction(() => batch
      .reduce((total, activity) => total + Number(target.archive.addLegacyActivity(activity)), 0));
    counts.imported += inserted;
    counts.duplicate += batch.length - inserted;
    batch = [];
  };
  try {
    const rows = options.shape === 'lines' ? jsonLines(handle, Number(info.size))
      : jsonDocument(handle, Number(info.size), options);
    for await (const row of rows) {
      counts.seen += 1;
      if (counts.seen > maxRows) throw bad('BILI_LEGACY_ROW_LIMIT');
      if (row.reason) {
        counts[row.reason] += 1;
        continue;
      }
      let activity;
      try {
        activity = convert(row, options);
      } catch (error) {
        counts[error.code === 'BILI_LEGACY_ROW_BYTES' ? 'tooLarge' : 'invalid'] += 1;
        continue;
      }
      if (!activity) {
        counts.invalid += 1;
        continue;
      }
      if (seenIds.has(activity.archiveId)) {
        counts.duplicate += 1;
        continue;
      }
      seenIds.add(activity.archiveId);
      counts.eligible += 1;
      if (!activity.bvid) counts.unindexed += 1;
      if (!activity.occurredAt) counts.unknownTime += 1;
      if (options.apply) {
        batch.push(activity);
        if (batch.length >= 50 || batch.reduce((bytes, item) => bytes + item.rawJson.length, 0) >= 2_000_000) {
          await applyBatch();
        }
      }
    }
    if (options.apply) await applyBatch();
    return counts;
  } finally {
    try {
      try { target?.archive.close(); } finally { target?.release(); }
    } finally { await handle.close(); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      source: { type: 'string' }, format: { type: 'string' }, db: { type: 'string' },
      'field-map': { type: 'string' }, 'array-key': { type: 'string' }, apply: { type: 'boolean' }, help: { type: 'boolean' }
    } });
    if (values.help) console.log(usage);
    else console.log(JSON.stringify(await migrateBili({ ...values, fieldMap: values['field-map'], arrayKey: values['array-key'] })));
  } catch (error) {
    const code = safeCode(error, 'BILI_LEGACY_IMPORT_FAILED');
    console.error(code);
    if (code === 'BILI_LEGACY_OPTIONS' || code.startsWith('ERR_PARSE_ARGS')) console.error(usage);
    process.exitCode = 1;
  }
}
