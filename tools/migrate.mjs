import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { acquireWorker } from '../core/automation.mjs';
import { Store } from '../core/store.mjs';

const formats = new Set(['full-jsonl', 'full-json', 'inbox-jsonl', 'qq-public-jsonl',
  'qq-session-json', 'qq-social-state', 'diary-md']);
const platforms = new Set(['qq', 'bili', 'wechat']);
const maxJsonBytes = 16 * 1024 * 1024;
const maxLineBytes = 2 * 1024 * 1024;
const maxEventBytes = 1_000_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });

const usage = `Usage: node tools/migrate.mjs --source FILE --format FORMAT --platform PLATFORM --conversation ID
  [--since ISO_TIMESTAMP] [--before ISO_TIMESTAMP] [--assume-inbox-qq] [--db DATABASE --apply]
  [--diary-kind public|private] [--journal-offset +HH:MM] [--journal-date ISO_TIMESTAMP]
Formats: full-jsonl, full-json, inbox-jsonl, qq-public-jsonl, qq-session-json, qq-social-state, diary-md.
Default mode is dry run.`;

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
  if (format === 'diary-md') {
    if ((since && row.occurredAt < since) || (before && row.occurredAt >= before)) {
      return { reason: 'outsideDates' };
    }
    if (!row.text.trim()) return { reason: 'invalid' };
    const id = `legacy:${hash([platform, conversation, row.occurredAt, options.diaryKind, row.text])}`;
    return { event: { platform, conversationId: conversation, id, actorId: 'legacy-diary',
      occurredAt: row.occurredAt, text: row.text, media: [], migrationSource: format, diaryKind: options.diaryKind,
      // A formerly public diary can contain third-party material. It is local-only on import.
      sensitivity: 'sensitive' }, reply: null };
  }
  if (format === 'qq-social-state') return convertSocial(row, options);
  const inbox = format === 'inbox-jsonl';
  const feed = format === 'qq-public-jsonl';
  const card = !inbox && !feed;
  const detected = feed || (inbox && row.platform == null && assumeInboxQq) ? 'qq' : row.platform;
  if (detected !== platform || row.isSelf === true ||
      (row.sensitive === true && format !== 'qq-session-json')) {
    return { reason: 'outsideScope' };
  }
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
  return { event: { platform, conversationId: conversation, id, actorId, occurredAt, text: row.text, media: [],
    migrationSource: format, ...(row.sensitive === true ? { sensitivity: 'sensitive' } : {}) }, reply };
}

function convertSocial(row, { conversation, since, before }) {
  const actorId = qqId(row.userId);
  const time = typeof row.time === 'number' && Number.isSafeInteger(row.time) && row.time >= 0 && row.time < 8640000000000000
    ? new Date(row.time).toISOString() : date(row.time);
  const text = typeof row.plain === 'string' ? row.plain : row.text;
  if (!time || !actorId || typeof text !== 'string' || typeof row.isSelf !== 'boolean') return { reason: 'invalid' };
  if (!row.isSelf && conversation.startsWith('private:') && conversation !== `private:${actorId}`) {
    return { reason: 'outsideScope' };
  }
  if ((since && time < since) || (before && time >= before)) return { reason: 'outsideDates' };
  const availableKinds = new Set(['image', 'record', 'audio', 'video', 'file', 'face', 'emoji', 'sticker']);
  const segments = (Array.isArray(row.media) ? row.media : []).slice(0, 100)
    .filter(item => availableKinds.has(item?.kind)).map(item => ({ type: item.kind }));
  const mediaUnavailable = segments.length || Number(row.hasMedia === true);
  if (!text.trim() && !mediaUnavailable && !row.hasForward) return { reason: 'invalid' };
  if (Buffer.byteLength(text) > maxEventBytes) return { reason: 'tooLarge' };
  const upstream = row.messageId == null ? null : identifier(row.messageId);
  // Synthetic source keys are deliberately distinct from live messages.
  const id = upstream && /^(?:0|-?[1-9][0-9]{0,9})$/.test(upstream) ? upstream
    : `legacy:${hash(['qq', conversation, actorId, time, text, Number.isSafeInteger(row.seq) ? row.seq : null])}`;
  return { event: { platform: 'qq', id, conversationId: conversation, actorId, occurredAt: time, text, media: [],
    direction: row.isSelf ? 'outgoing' : 'incoming', mediaUnavailable, segments,
    ...(row.sensitive === true ? { sensitivity: 'sensitive' } : {}), migrationSource: 'qq-social-state' }, reply: null };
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

async function readSource(file, size, cap = maxJsonBytes) {
  if (size > cap) throw fail('SOURCE_TOO_LARGE');
  const data = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(data, offset, size - offset, offset);
    if (bytesRead === 0) throw fail('SOURCE_CHANGED');
    offset += bytesRead;
  }
  return data;
}

async function* jsonRecords(file, size, options) {
  if (size > maxJsonBytes) throw fail('SOURCE_JSON_TOO_LARGE');
  const parsed = parseRow(await readSource(file, size))?.row;
  if (options.format === 'qq-social-state') {
    const conversations = parsed?.conversations;
    if (!conversations || typeof conversations !== 'object' || Array.isArray(conversations)) {
      throw fail('QQ_SOCIAL_STATE_SCHEMA_UNKNOWN');
    }
    const matchingKeys = [options.conversation, `qq:${options.conversation}`]
      .filter(key => Object.hasOwn(conversations, key));
    if (matchingKeys.length > 1) throw fail('QQ_SOCIAL_STATE_SCOPE_AMBIGUOUS');
    for (const key of Object.keys(conversations)) {
      const state = conversations[key];
      if (key !== matchingKeys[0]) {
        const count = (Array.isArray(state?.recentMessages) ? state.recentMessages.length : 0) +
          (Array.isArray(state?.unread) ? state.unread.length : 0);
        for (let index = 0; index < count; index += 1) yield { reason: 'outsideScope' };
        continue;
      }
      if (!Array.isArray(state?.recentMessages) || !Array.isArray(state?.unread)) {
        throw fail('QQ_SOCIAL_STATE_SCHEMA_UNKNOWN');
      }
      for (const row of [...state.recentMessages, ...state.unread]) yield { row };
    }
    return;
  }
  if (options.format === 'qq-session-json') {
    if (parsed?.platform !== 'qq' || !identifier(parsed.conversationKey) || !Array.isArray(parsed.messages)) {
      throw fail('QQ_SESSION_SCHEMA_UNKNOWN');
    }
    for (const row of parsed.messages) {
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          (row.platform !== undefined && row.platform !== 'qq') ||
          (row.conversationKey !== undefined && row.conversationKey !== parsed.conversationKey) ||
          (row.role !== undefined && row.role !== 'user')) {
        yield { reason: 'outsideScope' };
      } else {
        yield { row: { ...row, platform: 'qq', conversationKey: parsed.conversationKey, createdAt: row.at } };
      }
    }
    return;
  }
  const records = Array.isArray(parsed) ? parsed : parsed?.records;
  if (!Array.isArray(records)) throw fail('SOURCE_JSON_INVALID');
  for (const row of records) yield { row };
}

async function* diaryRecords(file, size, { journalOffset, journalDate }) {
  let raw;
  try {
    raw = utf8.decode(await readSource(file, size, maxEventBytes));
  } catch (error) {
    if (error.migrationCode) throw error;
    throw fail('SOURCE_DIARY_INVALID');
  }
  const sections = [...raw.matchAll(/^#{2,6}[ \t]+(\d{4}-\d{2}-\d{2})(?:[ \t][^\r\n]*)?$/gm)];
  if (!sections.length) {
    if (!journalDate) throw fail('SOURCE_DIARY_DATE_REQUIRED');
    if (raw.trim()) yield { row: { text: raw, occurredAt: journalDate } };
    return;
  }
  for (let index = 0; index < sections.length; index += 1) {
    const [heading, day] = sections[index];
    const occured = date(`${day}T00:00:00${journalOffset}`);
    const calendarDay = date(`${day}T00:00:00Z`)?.slice(0, 10) === day;
    const body = raw.slice(sections[index].index + heading.length, sections[index + 1]?.index ?? raw.length).trim();
    if (!occured || !calendarDay) { yield { reason: 'invalid' }; continue; }
    for (const text of body.split(/\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*/).filter(part => part.trim())) {
      yield { row: { text: heading + '\n\n' + text, occurredAt: occured } };
    }
  }
}

function optionsFor(options) {
  const { source, format, platform, conversation, db, apply = false, assumeInboxQq = false } = options;
  const since = options.since == null ? null : date(options.since);
  const before = options.before == null ? null : date(options.before);
  const journalDate = options.journalDate == null ? null : date(options.journalDate);
  const diaryKind = options.diaryKind;
  const journalOffset = options.journalOffset ?? '+00:00';
  const validScope = typeof conversation === 'string' && identifier(conversation) && (
    (platform === 'qq' && /^(?:private|group):[1-9][0-9]{0,17}$/.test(conversation)) ||
    (platform === 'bili' && (/^(?:dm:[0-9]{1,25}|comment:[0-9]{1,2}:[0-9]{1,25}:[0-9]{1,25})$/.test(conversation) ||
      (format === 'diary-md' && conversation === `journal:${diaryKind}`))) ||
    (platform === 'wechat' && /^[A-Za-z0-9_-]{1,128}$/.test(conversation) && !/^(global|all|shared)$/i.test(conversation))
  );
  if (typeof source !== 'string' || !source || !formats.has(format) || !platforms.has(platform) ||
      !validScope ||
      (options.since != null && !since) || (options.before != null && !before) || (since && before && since >= before) ||
      (format === 'qq-public-jsonl' && (platform !== 'qq' || !conversation.startsWith('group:'))) ||
      (['qq-session-json', 'qq-social-state'].includes(format) && platform !== 'qq') ||
      (format === 'diary-md' ? (platform !== 'bili' || conversation !== `journal:${diaryKind}` ||
        !['public', 'private'].includes(diaryKind) || (options.journalDate != null && !journalDate) ||
        !/^[+-](?:0[0-9]|1[0-4]):[0-5]\d$/.test(journalOffset)) :
        (options.journalDate != null || diaryKind != null || options.journalOffset != null)) ||
      (assumeInboxQq && (format !== 'inbox-jsonl' || platform !== 'qq')) ||
      (apply && (typeof db !== 'string' || !db || db === ':memory:' || resolve(source) === resolve(db)))) {
    throw fail('INVALID_OPTIONS');
  }
  return { source, format, platform, conversation, db, apply, assumeInboxQq, since, before, journalDate, diaryKind, journalOffset };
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
    let rows = jsonLines(file, size);
    if (['full-json', 'qq-session-json', 'qq-social-state'].includes(options.format)) rows = jsonRecords(file, size, options);
    else if (options.format === 'diary-md') rows = diaryRecords(file, size, options);
    const observed = new Set();
    for await (const parsed of rows) {
      stats.seen += 1;
      const result = parsed.reason ? parsed : convert(parsed.row, options);
      if (result.reason) {
        stats[result.reason] += 1;
        continue;
      }
      if (['qq-social-state', 'diary-md'].includes(options.format)) {
        if (observed.has(result.event.id)) { stats.duplicate += 1; continue; }
        observed.add(result.event.id);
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
      'journal-date': { type: 'string' }, 'diary-kind': { type: 'string' }, 'journal-offset': { type: 'string' },
      apply: { type: 'boolean' }, 'assume-inbox-qq': { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) {
      console.log(usage);
      return;
    }
    console.log(JSON.stringify(await migrate({ ...values, assumeInboxQq: values['assume-inbox-qq'],
      journalDate: values['journal-date'], diaryKind: values['diary-kind'], journalOffset: values['journal-offset'] })));
  } catch (error) {
    const code = error.migrationCode ?? (error.code?.startsWith('ERR_PARSE_ARGS') ? 'INVALID_OPTIONS' : 'MIGRATION_FAILED');
    console.error(code);
    if (code === 'INVALID_OPTIONS') console.error(usage);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
