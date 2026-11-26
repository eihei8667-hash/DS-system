import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BiliAdapter } from '../adapters/bili.mjs';
import { MediaStore } from '../adapters/media.mjs';
import { QQAdapter } from '../adapters/qq.mjs';
import { WeChatAdapter } from '../adapters/wechat.mjs';
import { acquireWorker, Automation } from './automation.mjs';
import { Brain } from './brain.mjs';
import { operationError } from './errors.mjs';
import { Memory } from './memory.mjs';
import { ChatModel } from './model.mjs';
import { Sessions } from './sessions.mjs';
import { Store } from './store.mjs';

export function runtimePaths(directory) {
  if (process.platform !== 'win32') process.umask(0o077);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const settings = lstatSync(directory);
  if (!settings.isDirectory() || (process.platform !== 'win32' && (settings.mode & 0o077) !== 0)) {
    throw operationError('RUNTIME_DIRECTORY_PERMISSIONS');
  }
  const paths = {
    worker: join(directory, 'worker.sqlite'),
    brain: join(directory, 'brain.sqlite'),
    usage: join(directory, 'usage.sqlite'),
    media: join(directory, 'media')
  };
  for (const filename of [paths.brain, paths.usage, paths.worker]) {
    const current = lstatSync(filename, { throwIfNoEntry: false });
    if (current && (!current.isFile() || (process.platform !== 'win32' && (current.mode & 0o077) !== 0))) {
      throw operationError('RUNTIME_FILE_PERMISSIONS');
    }
  }
  return paths;
}

export function protectedValues(config) {
  return [...config.qq.conversations.map(value => value.split(':')[1]), ...config.wechat.conversations,
    config.qq.selfId, config.bili.selfId, config.bili.ownerId, config.wechat.appId, ...Object.values(config.secrets)]
    .filter(value => typeof value === 'string' && value.length >= 4);
}

export function createRuntime(config, { log, fetchImpl = fetch } = {}) {
  const persona = readFileSync(config.personaFile, 'utf8').trim();
  if (!persona || Buffer.byteLength(persona) > config.sessions.tokenBudget / 2) {
    throw operationError('PERSONA_OUTSIDE_BUDGET');
  }
  const { qq, bili, wechat, secrets } = config;
  if (!qq.enabled && !bili.enabled && !wechat.enabled) throw operationError('NO_PLATFORM_ENABLED');
  if ((qq.enabled || (bili.enabled && bili.allowWrites) || (wechat.enabled && wechat.allowWrites)) &&
      !secrets.model) throw operationError('MODEL_KEY_REQUIRED');
  const paths = runtimePaths(config.runtimeDirectory);
  const unlock = acquireWorker(paths.worker);
  let store;
  let automation;
  try {
    store = new Store(paths.brain);
    automation = new Automation(paths.usage, config.automation);
    const mediaStore = new MediaStore(paths.media, { maxBytes: 5 * 1024 * 1024 });
    const protectedIds = protectedValues(config);
    const adapters = Object.create(null);
    if (qq.enabled) adapters.qq = new QQAdapter({ ...qq, accessToken: secrets.qqAccess, mediaStore, fetchImpl });
    if (bili.enabled) adapters.bili = new BiliAdapter({ ...bili, cookie: secrets.biliCookie,
      protectedIds, fetchImpl, maxInboundAgeMs: Math.min(60 * 60_000, Math.max(10 * 60_000, bili.pollSeconds * 2000)) });
    if (wechat.enabled) adapters.wechat = new WeChatAdapter({ ...wechat, token: secrets.wechatToken,
      encodingKey: secrets.wechatEncodingKey, appSecret: secrets.wechatAppSecret, mediaStore, fetchImpl });
    const allowedQQ = new Set(qq.conversations);
    const allowedWeChat = new Set(wechat.conversations);
    const authorize = event => {
      if (event.platform === 'qq') return allowedQQ.has(event.conversationId) &&
        (!event.conversationId.startsWith('group:') || event.mentioned === true);
      if (event.platform === 'wechat') return allowedWeChat.has(event.conversationId);
      return event.platform === 'bili' && Boolean(adapters.bili);
    };
    const model = new ChatModel({
      ...config.model, key: secrets.model, maxReplyTokens: config.sessions.maxReplyTokens, mediaStore, fetchImpl
    });
    store.recover();
    const brain = new Brain({
      store, automation, persona, model, adapters, authorize, log, protectedValues: protectedIds,
      memory: new Memory(store, config.memory), sessions: new Sessions(store, config.sessions)
    });
    return { brain, adapters, authorize, store, close() {
      try {
        automation.close();
      } finally {
        try { store.close(); } finally { unlock(); }
      }
    } };
  } catch (error) {
    try { automation?.close(); } finally {
      try { store?.close(); } finally { unlock(); }
    }
    throw error;
  }
}
