import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { acquireWorker } from '../core/automation.mjs';
import { Store } from '../core/store.mjs';

const formats = new Set(['full-jsonl', 'full-json', 'inbox-jsonl', 'qq-public-jsonl']);
const platforms = new Set(['qq', 'bili', 'wechat']);
const maxJsonBytes = 16 * 1024 * 1024;
const maxLineBytes = 2 * 1024 * 1024;
const maxEventBytes = 1_000_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });

const usage = `Usage: node tools/migrate.mjs --source FILE --format FORMAT --platform PLATFORM --conversation ID
  [--since ISO_TIMESTAMP] [--before ISO_TIMESTAMP] [--assume-inbox-qq] [--db DATABASE --apply]
Formats: full-jsonl, full-json, inbox-jsonl, qq-public-jsonl. Default mode is dry run.`;

function fail(code) {
  return Object.assign(new Error(code), { migrationCode: code });
}

function identifier(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  return typeof value === 'string' && value.trim() === value && value && value.length <= 512 &&
    !/[\u0000-\u001f\u007f]/u.test(value) ? value : null;
}

function qqId(value) {
  const id = identifier(value);
  return id && /^[1-9][0-9]{0,17}$/.test(id) ? id : null;
}

function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return null;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function hash(items) {
  return createHash('sha256').update(JSON.stringify(items)).digest('hex');
}

function declaredScope(row, platform) {
  const scope = identifier(row.conversationKey);
  if (platform !== 'qq') return scope;
  const group = qqId(row.groupId);
  const sender = qqId(row.senderId);
  const direct = row.private === true || row.kind === 'private';
  if ((direct && group) || (direct && scope?.startsWith('group:')) ||
      (group && scope && scope !== `group:${group}`) ||
      (scope?.startsWith('private:') && (row.kind === 'group' || (sender && scope !== `private:${sender}`)))) return null;
  if (scope) return scope;
  if (group) return `group:${group}`;
  return direct && sender ? `private:${sender}` : null;
}

function convert(row, options) {
  const { format, platform, conversation, assumeInboxQq, since, before } = options;
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { reason: 'invalid' };
  const inbox = format === 'inbox-jsonl';
  const feed = format === 'qq-public-jsonl';
  const card = !inbox && !feed;
  const detected = feed || (inbox && row.platform == null && assumeInboxQq) ? 'qq' : row.platform;
  if (detected !== platform || row.isSelf === true || row.sensitive === true) return { reason: 'outsideScope' };
  if (feed && (row.private === true || row.kind === 'private' || !qqId(row.groupId) || !qqId(row.senderId))) {
    return { reason: 'outsideScope' };
  }
  if (platform !== 'wechat' && (row.private === true || row.kind === 'private') && !/^(?:private|dm):/.test(conversation)) {
    return { reason: 'outsideScope' };
  }
  if (platform === 'wechat' && row.kind === 'group') return { reason: 'outsideScope' };
  if (declaredScope(row, platform) !== conversation) return { reason: 'outsideScope' };

  const occurredAt = date(card ? row.createdAt : row.at);
  if (!occurredAt || typeof row.text !== 'string' || !row.text.trim()) return { reason: 'invalid' };
  if ((since && occurredAt < since) || (before && occurredAt >= before)) return { reason: 'outsideDates' };
  let actorId = platform === 'qq' ? qqId(row.senderId) : identifier(row.senderId);
  const speaker = card ? identifier(row.speaker) : null;
  if (!actorId && card && platform === 'qq' && conversation.startsWith('private:')) {
    actorId = qqId(conversation.slice('private:'.length));
  }
  if (platform === 'wechat') {
    if (actorId && actorId !== conversation) return { reason: 'outsideScope' };
    actorId = conversation;
  }
  if (!actorId && speaker) actorId = `legacy-speaker:${hash([platform, conversation, speaker])}`;
  if (!actorId) return { reason: 'invalid' };
  if (card && row.botReply != null && typeof row.botReply !== 'string') return { reason: 'invalid' };
  const reply = card && row.botReply ? { text: row.botReply, media: [] } : null;
  if (Buffer.byteLength(row.text) > maxEventBytes || (reply && Buffer.byteLength(JSON.stringify(reply)) > maxEventBytes)) {
    return { reason: 'tooLarge' };
  }
  const id = `legacy:${hash([platform, conversation, actorId, occurredAt, row.text])}`;
  return { event: { platform, conversationId: conversation, id, actorId, occurredAt, text: row.text, media: [], migrationSource: format }, reply };
}

function parseRow(buffer) {
  try {
    const text = utf8.decode(buffer);
    return text.trim() ? { row: JSON.parse(text) } : null;
  } catch {
    return { reason: 'invalid' };
  }
}

async function* jsonLines(file, size) {
  if (size === 0) return;
  let parts = [];
  let length = 0;
  let oversized = false;
  for await (const chunk of file.createReadStream({ autoClose: false, start: 0, end: size - 1 })) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (!oversized) {
        length += end - start;
        oversized = length > maxLineBytes;
        if (!oversized) parts.push(chunk.subarray(start, end));
        else parts = [];
      }
      if (newline >= 0) {
        const result = oversized ? { reason: 'tooLarge' } : parseRow(Buffer.concat(parts, length));
        if (result) yield result;
        parts = [];
        length = 0;
        oversized = false;
      }
      start = end + 1;
    }
  }
  if (length) {
    const result = oversized ? { reason: 'tooLarge' } : parseRow(Buffer.concat(parts, length));
    if (result) yield result;
  }
}

async function* jsonRecords(file, size) {
  if (size > maxJsonBytes) throw fail('SOURCE_JSON_TOO_LARGE');
  const data = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(data, offset, size - offset, offset);
    if (bytesRead === 0) throw fail('SOURCE_CHANGED');
    offset += bytesRead;
  }
  const parsed = parseRow(data)?.row;
  const records = Array.isArray(parsed) ? parsed : parsed?.records;
  if (!Array.isArray(records)) throw fail('SOURCE_JSON_INVALID');
  for (const row of records) yield { row };
}

function optionsFor(options) {
  const { source, format, platform, conversation, db, apply = false, assumeInboxQq = false } = options;
  const since = options.since == null ? null : date(options.since);
  const before = options.before == null ? null : date(options.before);
  const validScope = typeof conversation === 'string' && identifier(conversation) && (
    (platform === 'qq' && /^(?:private|group):[1-9][0-9]{0,17}$/.test(conversation)) ||
    (platform === 'bili' && /^(?:dm:[0-9]{1,25}|comment:[0-9]{1,2}:[0-9]{1,25}:[0-9]{1,25})$/.test(conversation)) ||
    (platform === 'wechat' && /^[A-Za-z0-9_-]{1,128}$/.test(conversation) && !/^(global|all|shared)$/i.test(conversation))
  );
  if (typeof source !== 'string' || !source || !formats.has(format) || !platforms.has(platform) ||
      !validScope ||
      (options.since != null && !since) || (options.before != null && !before) || (since && before && since >= before) ||
      (format === 'qq-public-jsonl' && (platform !== 'qq' || !conversation.startsWith('group:'))) ||
      (assumeInboxQq && (format !== 'inbox-jsonl' || platform !== 'qq')) ||
      (apply && (typeof db !== 'string' || !db || db === ':memory:' || resolve(source) === resolve(db)))) {
    throw fail('INVALID_OPTIONS');
  }
  return { source, format, platform, conversation, db, apply, assumeInboxQq, since, before };
}

async function privateFile(filename, sourceInfo) {
  let existing;
  try {
    existing = await lstat(filename, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const created = await open(filename, 'wx', 0o600);
    await created.close();
  }
  if (existing && (!existing.isFile() || (sourceInfo.dev === existing.dev && sourceInfo.ino === existing.ino) ||
      (process.platform !== 'win32' && (existing.mode & 0o077n) !== 0n))) {
    throw fail('DB_UNSAFE_FILE');
  }
}

async function openDestination(filename, sourceInfo) {
  const directory = dirname(resolve(filename));
  const lock = resolve(directory, 'worker.sqlite');
  if (lock === resolve(filename)) throw fail('DB_UNSAFE_FILE');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const folder = await lstat(directory);
  if (!folder.isDirectory() || (process.platform !== 'win32' && (folder.mode & 0o077) !== 0)) {
    throw fail('DB_UNSAFE_DIRECTORY');
  }
  await privateFile(lock, sourceInfo);
  let release;
  try {
    release = acquireWorker(lock);
    await privateFile(filename, sourceInfo);
    return { store: new Store(filename), release };
  } catch (error) {
    release?.();
    if (error.code === 'WORKER_ALREADY_RUNNING') throw fail('WORKER_ALREADY_RUNNING');
    throw error;
  }
}

export async function migrate(rawOptions) {
  const options = optionsFor(rawOptions);
  const stats = { mode: options.apply ? 'apply' : 'dry-run', seen: 0, eligible: 0, imported: 0,
    duplicate: 0, invalid: 0, outsideScope: 0, outsideDates: 0, tooLarge: 0 };
  if (!(await lstat(options.source)).isFile()) throw fail('SOURCE_NOT_REGULAR');
  const file = await open(options.source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let destination;
  try {
    const info = await file.stat({ bigint: true });
    const size = Number(info.size);
    if (!info.isFile() || !Number.isSafeInteger(size)) throw fail('SOURCE_NOT_REGULAR');
    const rows = options.format === 'full-json' ? jsonRecords(file, size) : jsonLines(file, size);
    for await (const parsed of rows) {
      stats.seen += 1;
      const result = parsed.reason ? parsed : convert(parsed.row, options);
      if (result.reason) {
        stats[result.reason] += 1;
        continue;
      }
      stats.eligible += 1;
      if (options.apply) {
        destination ??= await openDestination(options.db, info);
        const { accepted } = destination.store.ingest(result.event, { historical: true, reply: result.reply });
        stats[accepted ? 'imported' : 'duplicate'] += 1;
      }
    }
    return stats;
  } finally {
    try {
      try {
        destination?.store.close();
      } finally {
        destination?.release();
      }
    } finally {
      await file.close();
    }
  }
}

async function main() {
  try {
    const { values } = parseArgs({ options: {
      source: { type: 'string' }, format: { type: 'string' }, platform: { type: 'string' },
      conversation: { type: 'string' }, db: { type: 'string' }, since: { type: 'string' }, before: { type: 'string' },
      apply: { type: 'boolean' }, 'assume-inbox-qq': { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) {
      console.log(usage);
      return;
    }
    console.log(JSON.stringify(await migrate({ ...values, assumeInboxQq: values['assume-inbox-qq'] })));
  } catch (error) {
    const code = error.migrationCode ?? (error.code?.startsWith('ERR_PARSE_ARGS') ? 'INVALID_OPTIONS' : 'MIGRATION_FAILED');
    console.error(code);
    if (code === 'INVALID_OPTIONS') console.error(usage);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
