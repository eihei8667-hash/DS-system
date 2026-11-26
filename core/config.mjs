import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { operationError } from './errors.mjs';

const defaultsUrl = new URL('../config.example.json', import.meta.url);
const loopbackHosts = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const envString = value => typeof value === 'string' && value.length <= 8192 && !/[\r\n\0]/.test(value);

function ensure(valid, code) {
  if (!valid) throw operationError(code);
}

function integer(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function configUrl(value, { onlyLocal = false, originOnly = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const local = loopbackHosts.has(url.hostname);
  return !url.username && !url.password && !url.search && !url.hash &&
    (!onlyLocal || local) && (!originOnly || url.pathname === '/') &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && local));
}

function merge(defaults, supplied) {
  ensure(object(supplied), 'CONFIG_INVALID');
  const merged = { ...defaults };
  for (const [key, value] of Object.entries(supplied)) {
    ensure(Object.hasOwn(defaults, key), 'CONFIG_UNKNOWN_FIELD');
    merged[key] = object(defaults[key]) ? merge(defaults[key], value) : value;
  }
  return merged;
}

export function loadConfig({ env = process.env, filename } = {}) {
  const source = resolve(filename ?? env.DS_CONFIG ?? fileURLToPath(defaultsUrl));
  let config;
  try {
    config = merge(
      JSON.parse(readFileSync(defaultsUrl, 'utf8')),
      JSON.parse(readFileSync(source, 'utf8'))
    );
  } catch (error) {
    if (error.code?.startsWith('CONFIG_')) throw error;
    throw operationError('CONFIG_READ_FAILED');
  }
  const { listen, model, sessions, memory, automation, media, tasks, qq, qqOfficial, bili, wechat, wechatPersonal } = config;
  const { quietHours } = automation;
  ensure(typeof config.runtimeDirectory === 'string' && config.runtimeDirectory.length > 0 &&
    typeof config.personaFile === 'string' && config.personaFile.length > 0, 'CONFIG_PATH_INVALID');
  ensure(loopbackHosts.has(listen.host) && listen.host !== '[::1]' &&
    integer(listen.port, 1, 65535), 'CONFIG_LISTEN_INVALID');
  ensure(configUrl(model.endpoint) && /^[a-zA-Z0-9_.:/-]{1,150}$/.test(model.name) &&
    typeof model.vision === 'boolean' && (model.thinking === null || typeof model.thinking === 'boolean'),
  'CONFIG_MODEL_INVALID');
  const { visionConsent } = model;
  ensure(typeof visionConsent.confirmed === 'boolean' && Array.isArray(visionConsent.scopes) &&
    visionConsent.scopes.length <= 500 &&
    visionConsent.scopes.every(scope => object(scope) && Object.keys(scope).length === 2 &&
      typeof scope.conversationId === 'string' &&
      ((scope.platform === 'qq' && Array.isArray(qq.conversations) && qq.conversations.includes(scope.conversationId)) ||
       (scope.platform === 'wechat' && Array.isArray(wechat.conversations) && wechat.conversations.includes(scope.conversationId)) ||
       (scope.platform === 'qq-official' && Array.isArray(qqOfficial.conversations) &&
        qqOfficial.conversations.includes(scope.conversationId)) ||
       (scope.platform === 'wechat-personal' && Array.isArray(wechatPersonal.chats) &&
        wechatPersonal.chats.some(chat => chat?.id === scope.conversationId)))) &&
    (!model.vision || (visionConsent.confirmed && visionConsent.scopes.length > 0)), 'CONFIG_VISION_CONSENT_REQUIRED');
  const sessionBudgets = [sessions.privateTokenBudget, sessions.groupTokenBudget, sessions.taskTokenBudget];
  ensure((sessions.tokenBudget === null || integer(sessions.tokenBudget, 1024, 32768)) &&
    sessionBudgets.every(value => integer(value, 1024, 32768)) && integer(sessions.idleMinutes, 1, 1440) &&
    integer(sessions.openingRecent, 0, 30) &&
    integer(sessions.maxReplyTokens, 32, Math.floor(Math.min(sessions.tokenBudget ?? Infinity, ...sessionBudgets) / 2)),
  'CONFIG_SESSION_INVALID');
  ensure(integer(memory.recentLimit, 0, 30) && integer(memory.relatedLimit, 0, 20) &&
    integer(memory.searchLimit, 1, 1000) && typeof memory.deriveOnIdle === 'boolean' &&
    (memory.deriveOnRotate === null || typeof memory.deriveOnRotate === 'boolean') &&
    typeof memory.semanticThreshold === 'number' && memory.semanticThreshold >= 0.4 && memory.semanticThreshold <= 1,
  'CONFIG_MEMORY_INVALID');
  try {
    new Intl.DateTimeFormat('en', { timeZone: automation.timezone });
  } catch {
    throw operationError('CONFIG_TIMEZONE_INVALID');
  }
  ensure(typeof automation.timezone === 'string' && (quietHours === null ||
    (object(quietHours) && Object.keys(quietHours).length === 2 && integer(quietHours.start, 0, 23) &&
      integer(quietHours.end, 0, 23) && quietHours.start !== quietHours.end)) &&
    integer(automation.modelRequestsPerDay, 1, 10000) &&
    integer(automation.estimatedTokensPerDay, 1024, 100_000_000) &&
    integer(automation.sendsPerDay, 1, 10000) && integer(automation.taskRunsPerDay, 1, 10000), 'CONFIG_AUTOMATION_INVALID');
  ensure(integer(media.retentionDays, 1, 365) && integer(media.conversationBytes, 1, 16 * 1024 ** 3) &&
    integer(media.globalBytes, media.conversationBytes, 64 * 1024 ** 3), 'CONFIG_MEDIA_INVALID');
  ensure(Array.isArray(tasks) && tasks.length <= 32 && tasks.every(task => object(task) &&
    Object.keys(task).every(key => ['id', 'type', 'intervalMinutes', 'dailyLimit', 'enabled', 'payload', 'localHour'].includes(key)) &&
    /^[a-z][a-z0-9_-]{0,63}$/.test(task.id ?? '') &&
    /^bili\.(browse|rate|favorite|share|share-delivery|revisit|dynamic-draft)$/.test(task.type ?? '') &&
    integer(task.intervalMinutes, 1, 7 * 24 * 60) && integer(task.dailyLimit, 1, 200) &&
    typeof task.enabled === 'boolean' && (task.payload === undefined || object(task.payload)) &&
    (task.localHour === undefined || integer(task.localHour, 0, 23)) &&
    (task.type !== 'bili.share-delivery' || !task.enabled ||
      (qq.enabled && integer(task.localHour, 0, 23) && /^group:[1-9][0-9]{0,15}$/.test(task.payload?.group ?? '') &&
       Array.isArray(qq.conversations) && qq.conversations.includes(task.payload.group)))) &&
    new Set(tasks.map(task => task.id)).size === tasks.length &&
    (!tasks.some(task => task.enabled) || bili.enabled === true), 'CONFIG_TASKS_INVALID');
  const secrets = {
    model: env.DS_MODEL_KEY,
    qqWebhook: env.DS_QQ_WEBHOOK_SECRET,
    qqAccess: env.DS_QQ_ACCESS_TOKEN,
    qqWebSocket: env.DS_QQ_WS_TOKEN,
    biliCookie: env.DS_BILI_COOKIE,
    wechatToken: env.DS_WECHAT_TOKEN,
    wechatEncodingKey: env.DS_WECHAT_ENCODING_AES_KEY,
    wechatAppSecret: env.DS_WECHAT_APP_SECRET,
    qqOfficialSecret: env.DS_QQ_OFFICIAL_SECRET,
    wechatPersonalToken: env.DS_WECHAT_PERSONAL_TOKEN,
    panelToken: env.DS_PANEL_TOKEN
  };
  ensure(Object.values(secrets).every(value => value === undefined || envString(value)), 'CONFIG_SECRET_INVALID');
  ensure([qq.enabled, qq.quoteReplies, qq.mentionSender, qq.allowRecall, bili.enabled, wechat.enabled, bili.enableComments, bili.allowWrites,
    bili.allowDynamicPublish, bili.allowDynamicReplies, bili.allowDanmaku, bili.allowFavorites, wechat.allowWrites]
    .every(value => typeof value === 'boolean'),
  'CONFIG_PLATFORM_INVALID');
  ensure(configUrl(qq.endpoint, { onlyLocal: true }) && Array.isArray(qq.mediaOrigins) &&
    qq.mediaOrigins.length <= 24 &&
    qq.mediaOrigins.every(value => configUrl(value, { originOnly: true })) &&
    Array.isArray(qq.conversations) && qq.conversations.length <= 500 &&
    qq.conversations.every(value => /^(group|private):[1-9][0-9]{0,15}$/.test(value)) &&
    Array.isArray(qq.listenGroups) && qq.listenGroups.length <= 500 &&
    qq.listenGroups.every(value => /^group:[1-9][0-9]{0,15}$/.test(value) && qq.conversations.includes(value)) &&
    typeof qq.eventWebSocket === 'string' &&
    (qq.eventWebSocket === '' ||
      /^ws:\/\/(?:127\.0\.0\.1|\[::1\]):[0-9]{1,5}(?:\/[A-Za-z0-9_/-]*)?$/.test(qq.eventWebSocket)),
  'CONFIG_QQ_INVALID');
  if (qq.enabled) {
    ensure(/^[1-9][0-9]{0,15}$/.test(qq.selfId) && qq.conversations.length > 0 &&
      (qq.eventWebSocket ? /^[\x21-\x7e]{16,512}$/.test(secrets.qqWebSocket || secrets.qqAccess || '') :
        secrets.qqWebhook?.length >= 24) && secrets.qqAccess?.length >= 16, 'CONFIG_QQ_AUTH_REQUIRED');
  }
  ensure(typeof qqOfficial.enabled === 'boolean' && typeof qqOfficial.sandbox === 'boolean' &&
    Array.isArray(qqOfficial.conversations) && qqOfficial.conversations.length <= 500 &&
    qqOfficial.conversations.every(value => typeof value === 'string' && /^(group|private):[A-Za-z0-9_-]{1,220}$/.test(value)) &&
    Array.isArray(qqOfficial.mediaOrigins) && qqOfficial.mediaOrigins.length <= 12 &&
    qqOfficial.mediaOrigins.every(value => configUrl(value, { originOnly: true }) && value.startsWith('https://')),
  'CONFIG_QQ_OFFICIAL_INVALID');
  if (qqOfficial.enabled) ensure(/^\d{5,24}$/.test(qqOfficial.appId ?? '') && qqOfficial.conversations.length &&
    /^[A-Za-z0-9_-]{16,128}$/.test(secrets.qqOfficialSecret ?? ''), 'CONFIG_QQ_OFFICIAL_AUTH_REQUIRED');
  ensure(integer(bili.pollSeconds, 30, 3600) &&
    (!(bili.allowDynamicPublish || bili.allowDynamicReplies || bili.allowDanmaku) || bili.allowWrites) &&
    (!bili.allowFavorites || (bili.allowWrites && /^[1-9][0-9]{0,19}$/.test(bili.favoriteFolderId))),
  'CONFIG_BILI_INVALID');
  if (bili.enabled) {
    ensure(/^[1-9][0-9]{0,19}$/.test(bili.selfId) &&
      (bili.ownerId === '' || /^[1-9][0-9]{0,19}$/.test(bili.ownerId)) &&
      secrets.biliCookie, 'CONFIG_BILI_AUTH_REQUIRED');
  }
  ensure(Array.isArray(wechat.conversations) && wechat.conversations.length <= 500 &&
    wechat.conversations.every(value => /^[A-Za-z0-9_-]{4,128}$/.test(value)),
  'CONFIG_WECHAT_INVALID');
  if (wechat.enabled) {
    ensure(/^wx[a-z0-9]{16}$/.test(wechat.appId) && wechat.conversations.length > 0 &&
      /^[A-Za-z0-9]{3,32}$/.test(secrets.wechatToken ?? '') &&
      /^[A-Za-z0-9]{43}$/.test(secrets.wechatEncodingKey ?? '') &&
      (!wechat.allowWrites || secrets.wechatAppSecret), 'CONFIG_WECHAT_AUTH_REQUIRED');
  }
  ensure(typeof wechatPersonal.enabled === 'boolean' && typeof wechatPersonal.allowWrites === 'boolean' &&
    typeof wechatPersonal.captureMedia === 'boolean' && Array.isArray(wechatPersonal.mediaTextScopes) &&
    integer(wechatPersonal.pollSeconds, 15, 600) && Array.isArray(wechatPersonal.chats) &&
    wechatPersonal.chats.length <= 12 &&
    wechatPersonal.mediaTextScopes.length <= 12 && wechatPersonal.mediaTextScopes.every(scope =>
      typeof scope === 'string' && wechatPersonal.chats.some(chat => chat?.id === scope)) &&
    /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[0-9]{1,5}\/?$/.test(wechatPersonal.endpoint),
  'CONFIG_WECHAT_PERSONAL_INVALID');
  if (wechatPersonal.enabled) ensure(wechatPersonal.chats.length > 0 &&
    /^[A-Za-z0-9_-]{32,128}$/.test(secrets.wechatPersonalToken ?? ''), 'CONFIG_WECHAT_PERSONAL_AUTH_REQUIRED');
  const baseDir = dirname(source);
  return {
    ...config,
    runtimeDirectory: resolve(baseDir, config.runtimeDirectory),
    personaFile: resolve(baseDir, config.personaFile),
    secrets
  };
}
