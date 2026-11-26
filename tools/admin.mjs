import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { BiliAdapter } from '../adapters/bili.mjs';
import { acquireWorker, Automation } from '../core/automation.mjs';
import { loadConfig } from '../core/config.mjs';
import { operationError, safeCode } from '../core/errors.mjs';
import { protectedValues, runtimePaths } from '../core/runtime.mjs';
import { Store } from '../core/store.mjs';
import { outputAllowed } from '../core/tools.mjs';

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
  for (const [name, source] of [['brain.sqlite', paths.brain], ['usage.sqlite', paths.usage]]) {
    try {
      const current = await lstat(source);
      if (!current.isFile()) throw operationError('BACKUP_DB_INVALID');
    } catch (error) {
      if (error.code === 'ENOENT' && name === 'usage.sqlite') continue;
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
  ['status', 0], ['issues', 0], ['backup', 1], ['resolve', 2], ['fact-add', 3], ['bili-publish', 1]
]);

async function run([command, ...args]) {
  if (commands.get(command) !== args.length) throw operationError('ADMIN_USAGE');
  const config = loadConfig();
  const paths = runtimePaths(config.runtimeDirectory);
  if (command === 'bili-publish' && (!config.bili.enabled || !config.bili.allowDynamicPublish)) {
    throw operationError('BILI_DYNAMIC_DISABLED');
  }
  const unlock = ['backup', 'bili-publish'].includes(command) ? acquireWorker(paths.worker) : null;
  let store;
  let automation;
  try {
    if (command === 'bili-publish') {
      const ids = protectedValues(config);
      const text = await localFile(args[0], 8000);
      if (!outputAllowed(text, ids)) throw operationError('REPLY_BLOCKED');
      automation = new Automation(paths.usage, config.automation);
      if (automation.quietDelay()) throw operationError('QUIET_HOURS');
      automation.reserve({ sends: 1 });
      const bili = new BiliAdapter({ ...config.bili, cookie: config.secrets.biliCookie, protectedIds: ids });
      await bili.publishDynamic({ text });
      return { published: true };
    }
    if (command === 'backup') return await createBackup(paths, args[0]);
    store = new Store(paths.brain);
    if (command === 'status') return store.exportEpisodes();
    if (command === 'issues') return { issues: store.deliveryIssues() };
    if (command === 'resolve') {
      const episode = Number(args[0]);
      if (!/^[1-9][0-9]*$/.test(args[0]) || !Number.isSafeInteger(episode) ||
          !['sent', 'retry', 'skip'].includes(args[1])) throw operationError('ADMIN_USAGE');
      if (!store.resolve(episode, args[1])) throw operationError('ISSUE_NOT_RESOLVABLE');
      return { resolved: true };
    }
    const [platform, conversationId, file] = args;
    const { key, value } = JSON.parse(await localFile(file, 20_000));
    if (typeof key !== 'string' || typeof value !== 'string' || !outputAllowed(key + '\n' + value, protectedValues(config))) {
      throw operationError('FACT_BLOCKED');
    }
    if (platform === 'global' && conversationId === '-') store.putFact({ global: true, key, value });
    else if (['qq', 'bili', 'wechat'].includes(platform) && conversationId !== '-') {
      store.putFact({ platform, conversationId, key, value });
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
