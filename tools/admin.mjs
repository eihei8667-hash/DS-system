import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { BiliAdapter } from '../adapters/bili.mjs';
import { acquireWorker, Automation, platforms } from '../core/automation.mjs';
import { loadConfig } from '../core/config.mjs';
import { operationError, safeCode } from '../core/errors.mjs';
import { protectedValues, runtimePaths } from '../core/runtime.mjs';
import { Store } from '../core/store.mjs';
import { outputAllowed } from '../core/tools.mjs';
import { QQAdapter } from '../adapters/qq.mjs';
import { mediaStatus } from '../core/media-retention.mjs';
import { resolveTask, taskStatus } from '../core/tasks.mjs';

async function localFile(file, limit) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > limit || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw operationError('INPUT_FILE_NOT_PRIVATE');
  }
  const bytes = await readFile(file);
  if (bytes.length > limit) throw operationError('INPUT_FILE_TOO_LARGE');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function createBackup(paths, destination) {
  const target = resolve(destination);
  const working = dirname(paths.brain);
  if (target === working || target.startsWith(working + sep)) throw operationError('BACKUP_INSIDE_RUNTIME_DIRECTORY');
  await mkdir(target, { mode: 0o700 });
  for (const [name, source] of [['brain.sqlite', paths.brain], ['usage.sqlite', paths.usage],
    ['tasks.sqlite', paths.tasks], ['media.sqlite', paths.mediaIndex], ['bili-discovery.sqlite', paths.biliDiscovery]]) {
    try {
      const current = await lstat(source);
      if (!current.isFile()) throw operationError('BACKUP_DB_INVALID');
    } catch (error) {
      if (error.code === 'ENOENT' && name !== 'brain.sqlite') continue;
      throw error;
    }
    const database = new DatabaseSync(source, { readOnly: true });
    try {
      await backup(database, join(target, name));
    } finally {
      database.close();
    }
    const verification = new DatabaseSync(join(target, name));
    try {
      const mode = verification.prepare('PRAGMA journal_mode=DELETE').get().journal_mode;
      if (mode !== 'delete' || verification.prepare('PRAGMA quick_check').get().quick_check !== 'ok') {
        throw operationError('BACKUP_INTEGRITY_CHECK');
      }
    } finally {
      verification.close();
    }
  }
  let files = [];
  try {
    const directory = await lstat(paths.media);
    if (!directory.isDirectory()) throw operationError('BACKUP_MEDIA_DIRECTORY_INVALID');
    files = await readdir(paths.media, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (files.length) {
    await mkdir(join(target, 'media'), { mode: 0o700 });
    for (const file of files) {
      if (!file.isFile() || !/^[a-f0-9]{64}$/.test(file.name)) continue;
      await copyFile(join(paths.media, file.name), join(target, 'media', file.name), fsConstants.COPYFILE_EXCL);
    }
  }
  await writeFile(join(target, 'COMPLETE'), 'DS-system backup format 1\n', { flag: 'wx', mode: 0o600 });
  return { backup: 'complete' };
}

const commands = new Map([
  ['status', [0]], ['issues', [0]], ['backup', [1]], ['resolve', [2]], ['fact-add', [3]], ['bili-publish', [1]],
  ['recall', [1, 2]], ['draft', [2, 3]], ['forget', [2]], ['sensitivity', [2, 3]], ['pause', [0, 2]],
  ['quota', [0, 2]], ['actor-link', [1]], ['actor-unlink', [1]], ['person-fact', [1]], ['person-fact-remove', [1]],
  ['tasks', [0]], ['task-resolve', [2]], ['media', [0]], ['wechat-cursor-reset', [1]], ['qq-retract', [2]],
  ['reviews', [0]], ['review', [2]]
]);

function numberId(value) {
  const number = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(number)) throw operationError('ADMIN_USAGE');
  return number;
}

async function privateExport(destination, rows) {
  if (destination) await writeFile(destination, JSON.stringify(rows, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

async function run([command, ...args]) {
  if (!commands.get(command)?.includes(args.length)) throw operationError('ADMIN_USAGE');
  const config = loadConfig();
  const paths = runtimePaths(config.runtimeDirectory);
  if (command === 'bili-publish' && (!config.bili.enabled || !config.bili.allowDynamicPublish)) {
    throw operationError('BILI_DYNAMIC_DISABLED');
  }
  const unlock = ['backup', 'bili-publish', 'forget', 'sensitivity', 'actor-link', 'actor-unlink', 'person-fact',
    'person-fact-remove', 'wechat-cursor-reset', 'qq-retract'].includes(command) ? acquireWorker(paths.worker) : null;
  let store;
  let automation;
  try {
    if (command === 'bili-publish') {
      const ids = protectedValues(config);
      const text = await localFile(args[0], 8000);
      if (!outputAllowed(text, ids)) throw operationError('REPLY_BLOCKED');
      automation = new Automation(paths.usage, config.automation);
      if (automation.isPaused('bili')) throw operationError('PLATFORM_PAUSED');
      if (automation.quietDelay()) throw operationError('QUIET_HOURS');
      automation.reserve({ sends: 1 });
      const bili = new BiliAdapter({ ...config.bili, cookie: config.secrets.biliCookie, protectedIds: ids });
      await bili.publishDynamic({ text });
      return { published: true };
    }
    if (command === 'backup') return await createBackup(paths, args[0]);
    if (command === 'tasks') return taskStatus(paths.tasks);
    if (command === 'task-resolve') return { resolved: resolveTask(paths.tasks, numberId(args[0]), args[1]) };
    if (command === 'media') return mediaStatus(paths.mediaIndex);
    if (command === 'pause' || command === 'quota') {
      automation = new Automation(paths.usage, config.automation);
      if (command === 'pause') {
        if (!args.length) return automation.pauses();
        if (!['on', 'off'].includes(args[1])) throw operationError('ADMIN_USAGE');
        return automation.setPaused(args[0], args[1] === 'on');
      }
      if (!args.length) return { limits: automation.quotas(), usage: automation.usage() };
      return automation.setQuota(args[0], args[1] === 'reset' ? null : numberId(args[1]));
    }
    store = new Store(paths.brain);
    if (command === 'status') return store.exportEpisodes();
    if (command === 'issues') return { issues: store.deliveryIssues() };
    if (command === 'reviews') return { reviews: store.pendingReviews() };
    if (command === 'review') {
      if (!['approve', 'reject'].includes(args[1])) throw operationError('ADMIN_USAGE');
      return { reviewed: store.reviewReply(numberId(args[0]), args[1] === 'approve') };
    }
    if (command === 'recall' || command === 'draft') {
      const draft = command === 'draft';
      const input = JSON.parse(await localFile(args[draft ? 1 : 0], 20_000));
      const rows = draft ? [store.getDraft(numberId(args[0]), input)].filter(Boolean) : store.operatorRecall(input);
      const ids = protectedValues(config);
      const exportRows = rows.map(({ text, reply, ...row }) => ({ ...row,
        ...(typeof text === 'string' && outputAllowed(text, ids) ? { text } : {}),
        ...(typeof reply === 'string' && outputAllowed(reply, ids) ? { reply } : {}) }));
      await privateExport(args[draft ? 2 : 1], exportRows);
      return { rows: rows.map(({ text, reply, ...row }) => row) };
    }
    if (command === 'forget') {
      if (!['hide', 'restore'].includes(args[1])) throw operationError('ADMIN_USAGE');
      return { changed: store.setForget(numberId(args[0]), args[1] === 'hide') };
    }
    if (command === 'sensitivity') {
      return { sensitivity: store.setSensitivity({ episodeId: numberId(args[0]), sensitivity: args[1], part: args[2] }) };
    }
    if (command === 'wechat-cursor-reset') return { reset: store.resetPersonalWeChatCursor(args[0]) };
    if (['actor-link', 'actor-unlink', 'person-fact', 'person-fact-remove'].includes(command)) {
      const payload = JSON.parse(await localFile(args[0], 20_000));
      if (command === 'actor-link') return { linked: store.linkActor(payload) };
      if (command === 'actor-unlink') return { unlinked: store.unlinkActor(payload) };
      if (command === 'person-fact-remove') return { removed: store.removePersonFact(payload) };
      return { sensitivity: store.putPersonFact({ ...payload,
        ...(!outputAllowed(String(payload.key) + '\n' + String(payload.value), protectedValues(config))
          ? { sensitivity: 'sensitive' } : {}) }) };
    }
    if (command === 'qq-retract') {
      if (!config.qq.enabled || !config.qq.allowRecall || args[1] !== 'confirm') throw operationError('QQ_RECALL_DISABLED');
      const episode = numberId(args[0]);
      const delivery = store.sentDelivery(episode);
      if (!delivery || delivery.event.platform !== 'qq' ||
          !config.qq.conversations.includes(delivery.event.conversationId)) throw operationError('QQ_RECALL_TARGET_UNVERIFIED');
      automation = new Automation(paths.usage, config.automation);
      if (automation.isPaused('qq')) throw operationError('PLATFORM_PAUSED');
      const adapter = new QQAdapter({ ...config.qq, accessToken: config.secrets.qqAccess });
      const marker = join(config.runtimeDirectory, 'recall-' + episode + '.attempt');
      await writeFile(marker, 'verify in QQ before retrying\n', { flag: 'wx', mode: 0o600 });
      await adapter.retract(delivery.event, delivery.receipt);
      store.setSensitivity({ episodeId: episode, part: 'reply', sensitivity: 'sensitive' });
      return { retracted: true };
    }
    if (command === 'resolve') {
      const episode = Number(args[0]);
      if (!/^[1-9][0-9]*$/.test(args[0]) || !Number.isSafeInteger(episode) ||
          !['sent', 'retry', 'skip'].includes(args[1])) throw operationError('ADMIN_USAGE');
      if (!store.resolve(episode, args[1])) throw operationError('ISSUE_NOT_RESOLVABLE');
      return { resolved: true };
    }
    const [platform, conversationId, file] = args;
    const { key, value, sensitivity } = JSON.parse(await localFile(file, 20_000));
    if (typeof key !== 'string' || typeof value !== 'string') throw operationError('FACT_BLOCKED');
    const label = outputAllowed(key + '\n' + value, protectedValues(config)) ? sensitivity : 'sensitive';
    if (platform === 'global' && conversationId === '-') store.putFact({ global: true, key, value, sensitivity: label });
    else if (platforms.includes(platform) && conversationId !== '-') {
      store.putFact({ platform, conversationId, key, value, sensitivity: label });
    } else throw operationError('ADMIN_USAGE');
    return { saved: true };
  } finally {
    try { automation?.close(); } finally {
      try { store?.close(); } finally { unlock?.(); }
    }
  }
}

try {
  const result = await run(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({
    code: safeCode(error, 'ADMIN_FAILED'),
    ...(error.delivery === 'ambiguous' ? { delivery: 'ambiguous' } : {})
  }) + '\n');
  process.exitCode = 1;
}
