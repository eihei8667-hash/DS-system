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
  const { listen, model, sessions, memory, automation, qq, bili, wechat } = config;
  const { quietHours } = automation;
  ensure(typeof config.runtimeDirectory === 'string' && config.runtimeDirectory.length > 0 &&
    typeof config.personaFile === 'string' && config.personaFile.length > 0, 'CONFIG_PATH_INVALID');
  ensure(loopbackHosts.has(listen.host) && listen.host !== '[::1]' &&
    integer(listen.port, 1, 65535), 'CONFIG_LISTEN_INVALID');
  ensure(configUrl(model.endpoint) && /^[a-zA-Z0-9_.:/-]{1,150}$/.test(model.name) &&
    typeof model.vision === 'boolean' && (model.thinking === null || typeof model.thinking === 'boolean'),
  'CONFIG_MODEL_INVALID');
  ensure(integer(sessions.tokenBudget, 1024, 32768) && integer(sessions.openingRecent, 0, 30) &&
    integer(sessions.maxReplyTokens, 32, Math.floor(sessions.tokenBudget / 2)), 'CONFIG_SESSION_INVALID');
  ensure(integer(memory.recentLimit, 0, 30) && integer(memory.relatedLimit, 0, 20) &&
    integer(memory.searchLimit, 1, 1000), 'CONFIG_MEMORY_INVALID');
  try {
    new Intl.DateTimeFormat('en', { timeZone: automation.timezone });
  } catch {
    throw operationError('CONFIG_TIMEZONE_INVALID');
  }
  ensure(typeof automation.timezone === 'string' && (quietHours === null ||
    (object(quietHours) && Object.keys(quietHours).length === 2 && integer(quietHours.start, 0, 23) &&
      integer(quietHours.end, 0, 23) && quietHours.start !== quietHours.end)) &&
    integer(automation.modelRequestsPerDay, 1, 10000) &&
    integer(automation.estimatedTokensPerDay, sessions.tokenBudget, 100_000_000) &&
    integer(automation.sendsPerDay, 1, 10000), 'CONFIG_AUTOMATION_INVALID');
  const secrets = {
    model: env.DS_MODEL_KEY,
    qqWebhook: env.DS_QQ_WEBHOOK_SECRET,
    qqAccess: env.DS_QQ_ACCESS_TOKEN,
    biliCookie: env.DS_BILI_COOKIE,
    wechatToken: env.DS_WECHAT_TOKEN,
    wechatEncodingKey: env.DS_WECHAT_ENCODING_AES_KEY,
    wechatAppSecret: env.DS_WECHAT_APP_SECRET
  };
  ensure(Object.values(secrets).every(value => value === undefined || envString(value)), 'CONFIG_SECRET_INVALID');
  ensure([qq.enabled, bili.enabled, wechat.enabled, bili.enableComments, bili.allowWrites,
    bili.allowDynamicPublish, wechat.allowWrites].every(value => typeof value === 'boolean'),
  'CONFIG_PLATFORM_INVALID');
  ensure(configUrl(qq.endpoint, { onlyLocal: true }) && Array.isArray(qq.mediaOrigins) &&
    qq.mediaOrigins.length <= 24 &&
    qq.mediaOrigins.every(value => configUrl(value, { originOnly: true })) &&
    Array.isArray(qq.conversations) && qq.conversations.length <= 500 &&
    qq.conversations.every(value => /^(group|private):[1-9][0-9]{0,15}$/.test(value)),
  'CONFIG_QQ_INVALID');
  if (qq.enabled) {
    ensure(/^[1-9][0-9]{0,15}$/.test(qq.selfId) && qq.conversations.length > 0 &&
      secrets.qqWebhook?.length >= 24 && secrets.qqAccess?.length >= 16, 'CONFIG_QQ_AUTH_REQUIRED');
  }
  ensure(integer(bili.pollSeconds, 30, 3600) &&
    (!bili.allowDynamicPublish || bili.allowWrites), 'CONFIG_BILI_INVALID');
  if (bili.enabled) {
    ensure(/^[1-9][0-9]{0,19}$/.test(bili.selfId) &&
      (bili.ownerId === '' || /^[1-9][0-9]{0,19}$/.test(bili.ownerId)) &&
      (bili.enableComments || bili.ownerId) && secrets.biliCookie, 'CONFIG_BILI_AUTH_REQUIRED');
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
  const baseDir = dirname(source);
  return {
    ...config,
    runtimeDirectory: resolve(baseDir, config.runtimeDirectory),
    personaFile: resolve(baseDir, config.personaFile),
    secrets
  };
}
