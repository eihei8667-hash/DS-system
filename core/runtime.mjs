import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BiliAdapter } from '../adapters/bili.mjs';
import { BiliDiscovery } from './bili-tasks.mjs';
import { MediaStore } from '../adapters/media.mjs';
import { PersonalQQPlugin } from '../adapters/qq-plugin.mjs';
import { QQOfficialAdapter } from '../adapters/qq-official.mjs';
import { WeChatAdapter } from '../adapters/wechat.mjs';
import { WeChatPersonalAdapter } from '../adapters/wechat-personal.mjs';
import { acquireWorker, Automation } from './automation.mjs';
import { Brain } from './brain.mjs';
import { operationError } from './errors.mjs';
import { Memory } from './memory.mjs';
import { ChatModel } from './model.mjs';
import { Sessions } from './sessions.mjs';
import { Store } from './store.mjs';
import { TaskScheduler } from './tasks.mjs';
import { callsForReply } from './conversation-policy.mjs';
import { outputAllowed } from './tools.mjs';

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
    tasks: join(directory, 'tasks.sqlite'),
    mediaIndex: join(directory, 'media.sqlite'),
    biliDiscovery: join(directory, 'bili-discovery.sqlite'),
    media: join(directory, 'media')
  };
  for (const filename of [paths.brain, paths.usage, paths.worker, paths.tasks, paths.mediaIndex, paths.biliDiscovery]) {
    const current = lstatSync(filename, { throwIfNoEntry: false });
    if (current && (!current.isFile() || (process.platform !== 'win32' && (current.mode & 0o077) !== 0))) {
      throw operationError('RUNTIME_FILE_PERMISSIONS');
    }
  }
  return paths;
}

export function protectedValues(config) {
  return [...config.qq.conversations.map(value => value.split(':')[1]), ...config.wechat.conversations,
    ...config.qqOfficial.conversations.map(value => value.split(':')[1]), config.qqOfficial.appId,
    config.qq.selfId, config.bili.selfId, config.bili.ownerId, config.wechat.appId, ...Object.values(config.secrets)]
    .filter(value => typeof value === 'string' && value.length >= 4);
}

export async function createRuntime(config, { log = () => {}, fetchImpl = fetch } = {}) {
  const persona = readFileSync(config.personaFile, 'utf8').trim();
  const sessionBudget = Math.min(config.sessions.tokenBudget ?? Infinity, config.sessions.privateTokenBudget,
    config.sessions.groupTokenBudget);
  if (!persona || Buffer.byteLength(persona) > sessionBudget / 2) {
    throw operationError('PERSONA_OUTSIDE_BUDGET');
  }
  const { qq, qqOfficial, bili, wechat, wechatPersonal, secrets } = config;
  if (![qq, qqOfficial, bili, wechat, wechatPersonal].some(item => item.enabled)) throw operationError('NO_PLATFORM_ENABLED');
  if ((qq.enabled || qqOfficial.enabled || (bili.enabled && bili.allowWrites &&
        (bili.enableComments || bili.ownerId || bili.allowDynamicReplies || bili.allowDanmaku)) ||
        (wechat.enabled && wechat.allowWrites) || (wechatPersonal.enabled && wechatPersonal.allowWrites)) &&
      !secrets.model) throw operationError('MODEL_KEY_REQUIRED');
  const paths = runtimePaths(config.runtimeDirectory);
  const unlock = acquireWorker(paths.worker);
  let store;
  let automation;
  let mediaStore;
  let tasks;
  let discovery;
  const close = () => {
    let firstError;
    for (const resource of [tasks, discovery, mediaStore, automation, store]) {
      try { resource?.close(); }
      catch (error) { firstError ??= error; }
    }
    unlock();
    if (firstError) throw firstError;
  };
  try {
    store = new Store(paths.brain);
    automation = new Automation(paths.usage, config.automation);
    mediaStore = new MediaStore(paths.media, {
      maxBytes: 5 * 1024 * 1024, retention: { ...config.media, stateFile: paths.mediaIndex, log }
    });
    mediaStore.initialize(store.mediaEvents());
    await mediaStore.sweep();
    const protectedIds = protectedValues(config);
    const adapters = Object.create(null);
    if (qq.enabled) adapters.qq = new PersonalQQPlugin({ ...qq, accessToken: secrets.qqAccess,
      webhookSecret: secrets.qqWebhook, websocketToken: secrets.qqWebSocket, mediaStore, fetchImpl });
    if (qqOfficial.enabled) adapters['qq-official'] = new QQOfficialAdapter({
      ...qqOfficial, secret: secrets.qqOfficialSecret, mediaStore, fetchImpl
    });
    if (bili.enabled) adapters.bili = new BiliAdapter({ ...bili, cookie: secrets.biliCookie,
      protectedIds, fetchImpl, maxInboundAgeMs: Math.min(60 * 60_000, Math.max(10 * 60_000, bili.pollSeconds * 2000)) });
    if (wechat.enabled) adapters.wechat = new WeChatAdapter({ ...wechat, token: secrets.wechatToken,
      encodingKey: secrets.wechatEncodingKey, appSecret: secrets.wechatAppSecret, mediaStore, fetchImpl });
    if (wechatPersonal.enabled) adapters['wechat-personal'] = new WeChatPersonalAdapter({
      ...wechatPersonal, token: secrets.wechatPersonalToken, cursorStore: store, mediaStore, fetchImpl
    });
    const allowedQQ = new Set(qq.conversations);
    const listeningQQ = new Set(qq.listenGroups);
    const allowedWeChat = new Set(wechat.conversations);
    const allowedOfficial = new Set(qqOfficial.conversations);
    const personalChats = new Map(wechatPersonal.chats.map(chat => [chat.id, chat.wakeWords ?? []]));
    const shouldRespond = event => callsForReply(event, { personalChats, quotedBotMessage: input => store.quotedBotMessage(input) });
    const authorize = event => {
      if (event.platform === 'qq') return allowedQQ.has(event.conversationId) &&
        (shouldRespond(event) || listeningQQ.has(event.conversationId));
      if (event.platform === 'wechat') return allowedWeChat.has(event.conversationId);
      if (event.platform === 'qq-official') return allowedOfficial.has(event.conversationId);
      if (event.platform === 'wechat-personal') return adapters['wechat-personal']?.chats.has(event.conversationId) === true;
      return event.platform === 'bili' && Boolean(adapters.bili);
    };
    const model = new ChatModel({
      ...config.model, key: secrets.model, maxReplyTokens: config.sessions.maxReplyTokens, mediaStore, fetchImpl
    });
    const visionScopes = new Set(config.model.visionConsent.scopes.map(scope =>
      JSON.stringify([scope.platform, scope.conversationId])));
    const visionAllowed = event => config.model.visionConsent.confirmed &&
      visionScopes.has(JSON.stringify([event.platform, event.conversationId]));
    if (config.model.vision && config.model.visionConsent.confirmed) log('model_image_transfer_enabled');
    tasks = new TaskScheduler(paths.tasks, {
      timezone: config.automation.timezone, globalLimit: () => automation.quotas().taskRunsPerDay, log
    });
    if (adapters.bili && config.tasks.some(task => task.enabled)) {
      discovery = new BiliDiscovery({
        filename: paths.biliDiscovery, adapter: adapters.bili,
        options: { ...bili.discovery, timezone: config.automation.timezone },
        beforeFavorite: () => {
          if (automation.isPaused('bili') || automation.quietDelay()) {
            throw operationError('PLATFORM_PAUSED', 'deferred');
          }
          automation.reserve({ sends: 1 });
        }
      });
      for (const [type, handler] of Object.entries(discovery.handlers())) tasks.register(type, handler);
      if (adapters.qq) tasks.register('bili.share-delivery', { write: true, run: job => {
        if (!allowedQQ.has(job.payload?.group)) throw operationError('BILI_SHARE_TARGET_REJECTED');
        return discovery.deliverShare(job, {
          send: (group, text) => adapters.qq.send({ platform: 'qq', conversationId: group, proactive: true }, { text, media: [] }),
          beforeSend: text => {
            if (automation.isPaused('bili') || automation.isPaused('qq') || automation.quietDelay()) {
              throw operationError('PLATFORM_PAUSED', 'deferred');
            }
            if (!outputAllowed(text, protectedIds)) throw operationError('BILI_SHARE_PRIVATE_TEXT');
            automation.reserve({ sends: 1 });
          }
        });
      } });
      for (const task of config.tasks.filter(item => item.enabled)) {
        tasks.define({ id: task.id, type: task.type, intervalMs: task.intervalMinutes * 60_000,
          dailyLimit: task.dailyLimit, payload: task.payload ?? {}, localHour: task.localHour ?? null });
      }
    }
    tasks.reconcile();
    store.recover();
    const brain = new Brain({
      store, automation, persona, model, adapters, authorize, shouldRespond, visionAllowed, mediaStore,
      mediaTextAllowed: event => event.platform === 'wechat-personal' && wechatPersonal.mediaTextScopes.includes(event.conversationId),
      log, protectedValues: protectedIds, idleMinutes: config.sessions.idleMinutes,
      deriveOnIdle: config.memory.deriveOnRotate ?? config.memory.deriveOnIdle,
      memory: new Memory(store, config.memory), sessions: new Sessions(store, {
        ...config.sessions, semanticThreshold: config.memory.semanticThreshold
      })
    });
    return { brain, adapters, authorize, store, tasks, mediaStore, close };
  } catch (error) {
    close();
    throw error;
  }
}
