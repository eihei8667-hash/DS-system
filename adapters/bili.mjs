import { createHash, randomUUID } from 'node:crypto';
import { adapterError as biliError, readBounded } from './media.mjs';

const WEB = 'https://api.bilibili.com';
const IM = 'https://api.vc.bilibili.com';
const SITE = 'https://www.bilibili.com';
const DYNAMIC = 'https://t.bilibili.com';
const LIVE = 'https://api.live.bilibili.com';
const COMMENT_TYPES = new Set([1, 11, 17]);
const BV = /^BV[A-Za-z0-9]{10}$/;
const API_TIMEOUT = 8_000;
const REJECTED_HTTP = new Set([400, 401, 403, 404, 405, 412, 413, 415, 422, 429]);
const REJECTED_CODE = new Set([-101, -111, -400, -401, -403, -404, -412, -509, -799]);
const RESPONSE_LIMIT_BYTES = 2 * 1024 * 1024;
const WBI_ORDER = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16,
  24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
  57, 62, 11, 36, 20, 34, 44, 52];

function exactId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[1-9]\d{0,21}$/.test(value)) return value;
  return '';
}

function checkedId(value) {
  const id = exactId(value);
  if (!id) throw biliError('BILI_INVALID_ID', 'rejected');
  return id;
}

function checkedBvid(value) {
  if (typeof value !== 'string' || !BV.test(value)) throw biliError('BILI_INVALID_BVID', 'rejected');
  return value;
}

function boundedInteger(value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw biliError('BILI_INVALID_LIMIT', 'rejected');
  return value;
}

function listItems(value) {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw biliError('BILI_CATALOG_RESPONSE_CHANGED', 'retryable');
  return value;
}

function metric(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function decodeDanmakuText(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return value.replace(/&(amp|lt|gt|quot|apos|#([0-9]{1,7})|#x([a-f0-9]{1,6}));/gi,
    (reference, entity, decimal, hex) => {
      if (decimal === undefined && hex === undefined) return named[entity] ?? reference;
      const code = decimal === undefined ? Number.parseInt(hex, 16) : Number(decimal);
      if ([9, 10, 13].includes(code) || (code >= 32 && code <= 0xd7ff) ||
          (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff)) {
        return String.fromCodePoint(code);
      }
      return reference;
    });
}

function publicUrl(path, query = {}) {
  const url = new URL(path, WEB);
  url.search = new URLSearchParams(query).toString();
  return url.href;
}

function cookieParts(raw) {
  if (typeof raw !== 'string' || raw.length > 4096 || /[^\x20-\x7e]/.test(raw)) {
    throw new TypeError('Bilibili requires a valid local Cookie value');
  }
  const jar = new Map();
  for (const part of raw.split(';')) {
    const pair = /^(SESSDATA|bili_jct|buvid3)=(\S+)$/.exec(part.trim());
    if (!pair) continue;
    if (jar.has(pair[1]) || !/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(pair[2])) {
      throw new TypeError('Bilibili Cookie has duplicate or invalid fields');
    }
    jar.set(pair[1], pair[2]);
  }
  if (!jar.get('SESSDATA') || !/^[\da-f]{32}$/i.test(jar.get('bili_jct') ?? '')) {
    throw new TypeError('Bilibili requires SESSDATA and bili_jct');
  }
  return { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '), csrf: jar.get('bili_jct') };
}

async function readJson(response) {
  const bytes = await readBounded(response, RESPONSE_LIMIT_BYTES, 'BILI_RESPONSE_TOO_LARGE');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value) && /^\d+$/.test(context.source ?? '')) {
      return context.source;
    }
    return value;
  });
}

function wbiQuery(params, account, time) {
  const key = (value) => /\/([a-f\d]{32})\.[a-z\d]+(?:\?.*)?$/i.exec(String(value))?.[1] ?? '';
  const seed = key(account?.wbi_img?.img_url) + key(account?.wbi_img?.sub_url);
  if (seed.length !== 64) throw biliError('BILI_SIGNING_UNAVAILABLE', 'retryable');
  const mixin = WBI_ORDER.map((index) => seed[index]).join('').slice(0, 32);
  const wts = String(Math.round(time / 1000));
  const fields = { ...params, wts };
  const query = Object.keys(fields).sort()
    .map((name) => `${name}=${encodeURIComponent(String(fields[name]).replace(/[!'()*]/g, ''))}`)
    .join('&');
  const signature = createHash('md5').update(query + mixin).digest('hex');
  return { params: `${query}&w_rid=${signature}`, signature, wts };
}

function dynamicObjectId(rawUri) {
  try {
    const uri = new URL(rawUri);
    const match = uri.hostname === 't.bilibili.com' ? /^\/(\d+)\/?$/.exec(uri.pathname)
      : uri.hostname === 'www.bilibili.com' ? /^\/opus\/(\d+)\/?$/.exec(uri.pathname) : null;
    return exactId(match?.[1]);
  } catch {
    return '';
  }
}

function commentCoordinates(data) {
  const type = Number(data?.business_id);
  const oid = COMMENT_TYPES.has(type) && type !== 1
    ? dynamicObjectId(data.uri) || exactId(data.subject_id_str ?? data.subject_id)
    : exactId(data?.subject_id_str ?? data?.subject_id);
  const parent = exactId(data?.source_id_str ?? data?.source_id);
  const root = exactId(data?.root_id_str ?? data?.root_id) || exactId(data?.target_id_str ?? data?.target_id) || parent;
  if (!COMMENT_TYPES.has(type) || !oid || !root || !parent) return undefined;
  return { kind: 'comment', type, oid, root, parent };
}

function commentConversation(target) {
  return `comment:${target.type}:${target.oid}:${target.root}`;
}

function commentId(target) {
  return `comment:${target.type}:${target.oid}:${target.parent}`;
}

function replyText(reply, maxLength) {
  const text = typeof reply === 'string' ? reply : reply?.text;
  if (reply?.media?.length || (Array.isArray(reply?.segments) && reply.segments.some((part) => part?.type !== 'text'))) {
    throw biliError('BILI_MEDIA_UNSUPPORTED', 'rejected');
  }
  if (typeof text !== 'string' || !text.trim() || [...text].length > maxLength) {
    throw biliError('BILI_INVALID_TEXT', 'rejected');
  }
  return text;
}

function replyReceipt(id) {
  const value = exactId(id);
  if (!value) throw biliError('BILI_RECEIPT_AMBIGUOUS', 'ambiguous');
  return { id: value };
}

function messageText(raw) {
  if (typeof raw !== 'string') return undefined;
  try {
    const decoded = JSON.parse(raw);
    if (typeof decoded === 'string') return decoded;
    return typeof decoded?.content === 'string' ? decoded.content : undefined;
  } catch {
    return raw;
  }
}

export class BiliAdapter {
  #cookie;
  #csrf;
  #protectedIds;
  #confirmedCommentTexts = new Map();
  #catalogAccount;
  #catalogPending;

  constructor({ cookie, selfId, ownerId, enableComments = false, allowWrites = false, allowDynamicPublish = false,
    allowDanmaku = false, allowDynamicReplies = false,
    allowFavorites = false, favoriteFolderId = '', protectedIds = [], maxInboundAgeMs = 10 * 60_000,
    fetchImpl = fetch, now = Date.now, timeoutMs = API_TIMEOUT } = {}) {
    const auth = cookieParts(cookie);
    this.#cookie = auth.cookie;
    this.#csrf = auth.csrf;
    this.#protectedIds = [selfId, ownerId, ...protectedIds].map(exactId).filter((id) => id.length >= 4);
    this.selfId = exactId(selfId);
    this.ownerId = exactId(ownerId);
    if (!this.selfId || (ownerId && !this.ownerId) || (this.ownerId && this.ownerId === this.selfId)) {
      throw new TypeError('Bilibili requires a pinned account and distinct owner, when configured');
    }
    if (!Number.isSafeInteger(maxInboundAgeMs) || maxInboundAgeMs < 1 || maxInboundAgeMs > 60 * 60_000
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
      throw new TypeError('Bilibili time limits are invalid');
    }
    this.enableComments = enableComments === true;
    this.allowWrites = allowWrites === true;
    this.allowDynamicPublish = allowDynamicPublish === true;
    this.allowDanmaku = allowDanmaku === true;
    this.allowDynamicReplies = allowDynamicReplies === true;
    this.allowFavorites = allowFavorites === true;
    this.favoriteFolderId = exactId(favoriteFolderId);
    if (this.allowFavorites && (!this.allowWrites || !this.favoriteFolderId)) {
      throw biliError('BILI_FAVORITE_CONFIGURATION', 'rejected');
    }
    this.maxInboundAgeMs = maxInboundAgeMs;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.timeoutMs = timeoutMs;
  }

  async #call(url, { form, json, site = SITE, referer = `${site}/`, signal } = {}) {
    const writing = form !== undefined || json !== undefined;
    const headers = { cookie: this.#cookie, referer, accept: 'application/json' };
    if (writing) headers.origin = site;
    if (form !== undefined) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (json !== undefined) headers['content-type'] = 'application/json';
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response;
    try {
      response = await this.fetchImpl(url, {
        method: writing ? 'POST' : 'GET', headers, redirect: 'error',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        body: form !== undefined ? new URLSearchParams(form).toString() : json !== undefined ? JSON.stringify(json) : undefined,
      });
    } catch {
      throw biliError('BILI_TRANSPORT_FAILED', writing ? 'ambiguous' : 'retryable');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const delivery = REJECTED_HTTP.has(response.status) ? 'rejected' : writing ? 'ambiguous' : 'retryable';
      throw biliError(`BILI_HTTP_${response.status}`, delivery);
    }
    let payload;
    try {
      payload = await readJson(response);
    } catch {
      throw biliError('BILI_INVALID_RESPONSE', writing ? 'ambiguous' : 'retryable');
    }
    if (!Number.isSafeInteger(payload?.code)) {
      throw biliError('BILI_INVALID_RESPONSE', writing ? 'ambiguous' : 'retryable');
    }
    if (payload.code !== 0) {
      const delivery = REJECTED_CODE.has(payload.code) ? 'rejected' : writing ? 'ambiguous' : 'retryable';
      throw biliError(`BILI_API_${payload.code}`, delivery);
    }
    return payload.data;
  }

  async #account(signal) {
    const account = await this.#call(`${WEB}/x/web-interface/nav`, { signal });
    if (account?.isLogin !== true || exactId(account.mid) !== this.selfId) {
      throw biliError('BILI_ACCOUNT_MISMATCH', 'rejected');
    }
    return account;
  }

  async #catalogIdentity(signal) {
    if (this.#catalogAccount?.until > this.now()) return this.#catalogAccount.value;
    if (!this.#catalogPending) {
      this.#catalogPending = this.#account(signal).then(value => {
        this.#catalogAccount = { value, until: this.now() + 60_000 };
        return value;
      }).finally(() => { this.#catalogPending = undefined; });
    }
    return this.#catalogPending;
  }

  #publicText(value, max) {
    if (typeof value !== 'string') return '';
    let result = value.slice(0, max * 2).replace(/<[^>]{1,120}>/g, '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .replace(/\b(?:SESSDATA|bili_jct|access[_ -]?token|api[_ -]?key)\s*[:=]\s*\S+/gi, '[已隐藏]');
    for (const id of this.#protectedIds) result = result.replaceAll(id, '[已隐藏]');
    return result.slice(0, max);
  }

  async video(bvid, { signal } = {}) {
    bvid = checkedBvid(bvid);
    await this.#catalogIdentity(signal);
    const data = await this.#call(publicUrl('/x/web-interface/view', { bvid }), { signal });
    const aid = exactId(data?.aid_str ?? data?.aid);
    if (data?.bvid !== bvid || !aid || typeof data.title !== 'string') {
      throw biliError('BILI_VIDEO_RESPONSE_CHANGED', 'retryable');
    }
    return {
      bvid, aid,
      title: this.#publicText(data.title, 200),
      description: this.#publicText(data.desc, 1000),
      durationSeconds: metric(data.duration),
      category: this.#publicText(data.tname, 100),
      stats: { views: metric(data.stat?.view), likes: metric(data.stat?.like), comments: metric(data.stat?.reply) },
      href: `${SITE}/video/${bvid}/`
    };
  }

  async comments(aid, { page = 1, limit = 10, rootId, signal } = {}) {
    aid = checkedId(aid);
    boundedInteger(page, 1, 5);
    boundedInteger(limit, 1, 20);
    const query = { type: 1, oid: aid, pn: page, ps: limit, sort: 2 };
    if (rootId !== undefined) query.root = checkedId(rootId);
    await this.#catalogIdentity(signal);
    const path = query.root ? '/x/v2/reply/reply' : '/x/v2/reply';
    const data = await this.#call(publicUrl(path, query), { signal });
    if (!data || (data.replies === undefined && data.page === undefined)) {
      throw biliError('BILI_COMMENTS_RESPONSE_CHANGED', 'retryable');
    }
    const project = (item, children = false) => {
      const id = exactId(item?.rpid_str ?? item?.rpid);
      if (!id) return null;
      return {
        id, text: this.#publicText(item.content?.message, 600), likes: metric(item.like),
        replyCount: metric(item.rcount),
        ...(children ? { replies: listItems(item.replies).slice(0, 3).map(reply => project(reply)).filter(Boolean) } : {})
      };
    };
    const root = project(data.root);
    if (root && rootId !== undefined && root.id !== query.root) throw biliError('BILI_COMMENT_ROOT_MISMATCH', 'rejected');
    return {
      aid, page, root: root ?? null,
      items: listItems(data.replies).slice(0, limit).map(item => project(item, !query.root)).filter(Boolean)
    };
  }

  async space(mid, { signal } = {}) {
    mid = checkedId(mid);
    const nav = await this.#catalogIdentity(signal);
    const { params } = wbiQuery({ mid }, nav, this.now());
    const data = await this.#call(`${WEB}/x/space/wbi/acc/info?${params}`, { signal });
    if (exactId(data?.mid_str ?? data?.mid) !== mid) throw biliError('BILI_SPACE_RESPONSE_CHANGED', 'retryable');
    const privacy = data.space_settings ?? {};
    return {
      summary: this.#publicText(data.sign, 500), level: metric(data.level),
      videoSectionVisible: typeof privacy.show_videos === 'boolean' ? privacy.show_videos : null
    };
  }

  async search(keyword, { page = 1, limit = 10, signal } = {}) {
    if (typeof keyword !== 'string' || !keyword.trim() || [...keyword].length > 70 ||
        /[\u0000-\u001f\u007f]/.test(keyword)) throw biliError('BILI_INVALID_KEYWORD', 'rejected');
    this.#guardText(keyword);
    boundedInteger(page, 1, 5);
    boundedInteger(limit, 1, 20);
    const nav = await this.#catalogIdentity(signal);
    const { params } = wbiQuery({ search_type: 'video', keyword, page }, nav, this.now());
    const data = await this.#call(`${WEB}/x/web-interface/wbi/search/type?${params}`, { signal });
    if (!data || (!Object.hasOwn(data, 'result') && !Object.hasOwn(data, 'numResults'))) {
      throw biliError('BILI_SEARCH_RESPONSE_CHANGED', 'retryable');
    }
    return listItems(data.result).filter(item => typeof item?.bvid === 'string' && BV.test(item.bvid)).slice(0, limit)
      .map(item => ({ bvid: item.bvid, title: this.#publicText(item.title, 200),
        description: this.#publicText(item.description, 350), href: `${SITE}/video/${item.bvid}/` }));
  }

  async dynamics(mid, { limit = 10, signal } = {}) {
    mid = checkedId(mid);
    boundedInteger(limit, 1, 20);
    await this.#catalogIdentity(signal);
    const data = await this.#call(publicUrl('/x/polymer/web-dynamic/v1/feed/space', { host_mid: mid }),
      { referer: 'https://space.bilibili.com/', signal });
    if (!data || !Object.hasOwn(data, 'items')) throw biliError('BILI_DYNAMIC_RESPONSE_CHANGED', 'retryable');
    return listItems(data.items).slice(0, limit).flatMap(item => {
      const id = exactId(item?.id_str ?? item?.id);
      if (!id) return [];
      const dynamic = item.modules?.module_dynamic;
      const archive = dynamic?.major?.archive;
      const bvid = typeof archive?.bvid === 'string' && BV.test(archive.bvid) ? archive.bvid : null;
      return [{
        id, href: `${DYNAMIC}/${id}`, bvid,
        title: this.#publicText(archive?.title, 200),
        text: this.#publicText(dynamic?.desc?.text ?? dynamic?.major?.opus?.summary?.text, 700)
      }];
    });
  }

  async dynamic(id, { signal } = {}) {
    id = checkedId(id);
    await this.#catalogIdentity(signal);
    const { item } = await this.#call(publicUrl('/x/polymer/web-dynamic/v1/detail', { id }),
      { site: DYNAMIC, signal }) ?? {};
    const author = exactId(item?.modules?.module_author?.mid);
    const basic = item?.basic;
    const oid = exactId(basic?.comment_id_str ?? basic?.comment_id);
    const type = Number(basic?.comment_type);
    if (exactId(item?.id_str ?? item?.id) !== id || !author || !oid || ![11, 17].includes(type)) {
      throw biliError('BILI_DYNAMIC_TARGET_UNVERIFIED');
    }
    const dynamic = item.modules?.module_dynamic;
    const text = dynamic?.desc?.text ?? dynamic?.major?.opus?.summary?.text ??
      dynamic?.major?.archive?.title ?? dynamic?.major?.opus?.title;
    if (typeof text !== 'string' || !text.trim() || text.length > 12000) throw biliError('BILI_DYNAMIC_TEXT_UNAVAILABLE');
    return { id, author, oid, type, text };
  }

  async videoPart(bvid, page = 1, { signal } = {}) {
    bvid = checkedBvid(bvid);
    boundedInteger(page, 1, 1000);
    await this.#catalogIdentity(signal);
    const data = await this.#call(publicUrl('/x/web-interface/view', { bvid }), { signal });
    const part = listItems(data?.pages).find(row => row.page === page);
    const cid = exactId(part?.cid_str ?? part?.cid);
    const aid = exactId(data?.aid_str ?? data?.aid);
    const durationSeconds = metric(part?.duration);
    if (data?.bvid !== bvid || !cid || !aid || !durationSeconds) throw biliError('BILI_VIDEO_PAGE_UNVERIFIED');
    return { bvid, aid, cid, page, durationSeconds, title: this.#publicText(data.title, 200) };
  }

  async danmaku(bvid, { page = 1, limit = 30, fromMs = 0, toMs = Number.MAX_SAFE_INTEGER, signal } = {}) {
    boundedInteger(limit, 1, 100);
    boundedInteger(fromMs, 0, Number.MAX_SAFE_INTEGER);
    boundedInteger(toMs, fromMs, Number.MAX_SAFE_INTEGER);
    const part = await this.videoPart(bvid, page, { signal });
    const endpoint = publicUrl('/x/v1/dm/list.so', { oid: part.cid });
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let content;
    try {
      const response = await this.fetchImpl(endpoint, {
        redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error(); }
      content = new TextDecoder('utf-8', { fatal: true }).decode(await readBounded(response, 2 * 1024 * 1024));
    } catch { throw biliError('BILI_DANMAKU_READ_FAILED', 'retryable'); }
    if (/<!DOCTYPE|<!ENTITY/i.test(content) || !/<i[\s>]/.test(content)) throw biliError('BILI_DANMAKU_FORMAT');
    const messages = [];
    const entries = content.matchAll(/<d\s+p="([^"<]{1,240})">([^<]{0,2000})<\/d>/g);
    for (const [, coordinate, item] of entries) {
      const seconds = Number(coordinate.split(',')[0]);
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > part.durationSeconds + 1) continue;
      const atMs = Math.round(seconds * 1000);
      if (atMs < fromMs || atMs > toMs) continue;
      messages.push({ atMs, text: decodeDanmakuText(item) });
      if (messages.length === limit) break;
    }
    return { ...part, messages };
  }

  async liveDanmaku(room, { limit = 20, signal } = {}) {
    room = checkedId(room);
    boundedInteger(limit, 1, 30);
    const detail = await this.#call(`${LIVE}/room/v1/Room/get_info?room_id=${room}`, { signal });
    const canonical = exactId(detail?.room_id);
    if (!canonical) throw biliError('BILI_LIVE_ROOM_UNVERIFIED');
    const data = await this.#call(`${LIVE}/xlive/web-room/v1/dM/gethistory?roomid=${canonical}&room_type=0`,
      { referer: `https://live.bilibili.com/${canonical}`, signal });
    if (!Array.isArray(data?.room)) throw biliError('BILI_DANMAKU_FORMAT');
    return { room: canonical, title: this.#publicText(detail.title, 200), live: detail.live_status === 1,
      messages: data.room.slice(-limit).flatMap(row => typeof row?.text === 'string' && row.text.length <= 500
        ? [{ text: row.text, at: typeof row.timeline === 'string' ? row.timeline.slice(0, 32) : null }] : []) };
  }

  async favorite(bvid, { signal, beforeWrite = () => {} } = {}) {
    if (!this.allowFavorites || !this.allowWrites || !this.favoriteFolderId) {
      throw biliError('BILI_FAVORITES_DISABLED', 'rejected');
    }
    await this.#account(signal);
    const video = await this.video(bvid, { signal });
    const { favoriteFolderId } = this;
    const folder = await this.#call(publicUrl('/x/v3/fav/folder/info', { media_id: favoriteFolderId }), { signal });
    if (exactId(folder?.id) !== favoriteFolderId || exactId(folder?.mid ?? folder?.upper?.mid) !== this.selfId ||
        !Number.isSafeInteger(folder?.attr) || folder.attr < 0 || (folder.attr & 1) !== 1) {
      throw biliError('BILI_FAVORITE_PRIVATE_FOLDER_REQUIRED', 'rejected');
    }
    const state = await this.#call(publicUrl('/x/v3/fav/folder/created/list-all', {
      up_mid: this.selfId, type: 2, rid: video.aid
    }), { signal });
    const target = listItems(state?.list).find(item => exactId(item?.id) === favoriteFolderId);
    if (!target || ![0, 1].includes(target.fav_state)) throw biliError('BILI_FAVORITE_STATE_UNVERIFIED', 'rejected');
    if (target.fav_state === 1) return { state: 'present' };
    await beforeWrite();
    await this.#call(`${WEB}/x/v3/fav/resource/deal`, { signal, form: {
      rid: video.aid, type: 2, add_media_ids: favoriteFolderId, del_media_ids: '', csrf: this.#csrf
    } });
    return { state: 'added' };
  }

  #freshDate(seconds, now) {
    const time = Number(seconds) * 1000;
    if (!Number.isSafeInteger(time) || time <= 0 || time < now - this.maxInboundAgeMs || time > now + 60_000) return undefined;
    return new Date(time).toISOString();
  }

  async #readOwnerDm(now, signal) {
    const data = await this.#call(`${IM}/session_svr/v1/session_svr/get_sessions?session_type=1&group_id=0&count=50&mobi_app=web`, { signal });
    const sessions = data?.session_list === null ? [] : data?.session_list;
    if (!Array.isArray(sessions)) throw biliError('BILI_INBOX_RESPONSE_CHANGED', 'retryable');
    const latest = sessions.find((session) => exactId(session?.talker_id) === this.ownerId)?.last_msg;
    if (!latest || exactId(latest.sender_uid) !== this.ownerId || Number(latest.msg_type) !== 1) return [];
    const occurredAt = this.#freshDate(latest.timestamp, now);
    const text = messageText(latest.content);
    if (!occurredAt || !text?.trim()) return [];
    const key = exactId(latest.msg_key) || exactId(latest.msg_seqno)
      || createHash('sha256').update(JSON.stringify([this.ownerId, occurredAt, text])).digest('hex');
    return [{ platform: 'bili', id: `dm:${this.ownerId}:${key}`, conversationId: `dm:${this.ownerId}`,
      actorId: this.ownerId, occurredAt, text, media: [], target: { kind: 'dm', uid: this.ownerId } }];
  }

  async #exactComment(target, actorId, signal) {
    for (let pn = 1; pn <= 2; pn += 1) {
      const query = new URLSearchParams({ type: target.type, oid: target.oid, root: target.root, ps: 20, pn });
      const thread = await this.#call(`${WEB}/x/v2/reply/reply?${query}`, { signal });
      const replies = Array.isArray(thread?.replies) ? thread.replies : [];
      const match = [thread?.root, ...replies].find((item) => exactId(item?.rpid_str ?? item?.rpid) === target.parent
        && exactId(item?.mid_str ?? item?.mid ?? item?.member?.mid) === actorId);
      if (match) return match;
      if (replies.length < 20) break;
    }
    return undefined;
  }

  async #readComments(now, signal, onError) {
    const data = await this.#call(`${WEB}/x/msgfeed/reply?platform=web&build=0&mobi_app=web`, { signal });
    const items = data?.items === null ? [] : data?.items;
    if (!Array.isArray(items)) throw biliError('BILI_INBOX_RESPONSE_CHANGED', 'retryable');
    const candidates = [];
    const seen = new Set();
    for (const item of items) {
      const target = commentCoordinates(item?.item);
      const actorId = exactId(item?.user?.mid_str ?? item?.user?.mid);
      const occurredAt = this.#freshDate(item?.reply_time, now);
      if (!target || !actorId || actorId === this.selfId || !occurredAt) continue;
      const id = commentId(target);
      if (seen.has(id)) continue;
      seen.add(id);
      candidates.push({ platform: 'bili', id, conversationId: commentConversation(target), actorId, occurredAt, target,
        replyTo: target.parent, media: [] });
      if (candidates.length >= 8) break;
    }
    const settled = await Promise.allSettled(candidates.map(async (event) => {
      const cacheKey = `${event.id}:${event.actorId}:${event.target.root}`;
      const cached = this.#confirmedCommentTexts.get(cacheKey);
      if (cached && cached.expiresAt > now) return { ...event, text: cached.text };
      let comment;
      try {
        comment = await this.#exactComment(event.target, event.actorId, signal);
      } catch (error) {
        if (['BILI_HTTP_404', 'BILI_API_-404'].includes(error.code)) return undefined;
        throw error;
      }
      const text = comment?.content?.message;
      if (typeof text !== 'string' || !text.trim()) return undefined;
      this.#confirmedCommentTexts.set(cacheKey, { text, expiresAt: now + 2 * 60_000 });
      if (this.#confirmedCommentTexts.size > 32) {
        this.#confirmedCommentTexts.delete(this.#confirmedCommentTexts.keys().next().value);
      }
      return { ...event, text };
    }));
    return settled.flatMap(result => {
      if (result.status === 'fulfilled') return result.value ? [result.value] : [];
      onError(result.reason);
      return [];
    });
  }

  async poll({ signal, onError = () => {} } = {}) {
    if (!this.ownerId && !this.enableComments) return [];
    await this.#account(signal);
    const now = this.now();
    const batches = await Promise.allSettled([
      this.ownerId ? this.#readOwnerDm(now, signal) : [],
      this.enableComments ? this.#readComments(now, signal, onError) : [],
    ]);
    return batches.flatMap(result => {
      if (result.status === 'fulfilled') return result.value;
      onError(result.reason);
      return [];
    }).sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
  }

  #guardText(text) {
    if (/\b(?:SESSDATA|bili_jct|access[_ -]?token|api[_ -]?key|authorization|cookie)\s*[:=]\s*\S+/i.test(text)
      || /(?:\bQQ|微信号|群号)\s*[:：]?\s*\d{4,}/i.test(text)
      || this.#protectedIds.some((id) => new RegExp(`(?<!\\d)${id}(?!\\d)`, 'u').test(text))) {
      throw biliError('BILI_PRIVATE_OUTPUT', 'rejected');
    }
  }

  async #sendDm(event, text, options) {
    if (!this.ownerId || event.actorId !== this.ownerId || event.target.uid !== this.ownerId
      || event.conversationId !== `dm:${this.ownerId}` || !event.id?.startsWith(`dm:${this.ownerId}:`)) {
      throw biliError('BILI_DM_DESTINATION_REJECTED', 'rejected');
    }
    const { signal } = options;
    await this.#account(signal);
    const relation = await this.#call(`${WEB}/x/relation?fid=${this.ownerId}`, { signal });
    if (Number(relation?.attribute) !== 6) throw biliError('BILI_DM_MUTUAL_FOLLOW_REQUIRED', 'rejected');
    const data = await this.#call(`${IM}/web_im/v1/web_im/send_msg`, { signal, form: {
      'msg[sender_uid]': this.selfId, 'msg[receiver_id]': this.ownerId, 'msg[receiver_type]': '1',
      'msg[msg_type]': '1', 'msg[msg_status]': '0', 'msg[timestamp]': Math.floor(this.now() / 1000),
      'msg[dev_id]': `WEB-${randomUUID().toUpperCase()}`, 'msg[content]': JSON.stringify({ content: text }),
      csrf: this.#csrf,
    } });
    return replyReceipt(data?.msg_key ?? data?.message_key);
  }

  async #sendComment(event, text, options) {
    const { target } = event;
    if (!this.enableComments || !COMMENT_TYPES.has(target.type) || !exactId(target.oid) || !exactId(target.root)
      || !exactId(target.parent) || event.conversationId !== commentConversation(target) || event.id !== commentId(target)
      || event.replyTo !== target.parent || !exactId(event.actorId) || event.actorId === this.selfId) {
      throw biliError('BILI_COMMENT_DESTINATION_REJECTED', 'rejected');
    }
    const { signal } = options;
    const account = await this.#account(signal);
    const form = { type: target.type, oid: target.oid, root: target.root, parent: target.parent,
      message: text, plat: '1', csrf: this.#csrf };
    const { signature, wts } = wbiQuery(form, account, this.now());
    const referer = target.type === 1 ? `${SITE}/video/av${target.oid}/` : `${DYNAMIC}/${target.oid}`;
    const data = await this.#call(`${WEB}/x/v2/reply/add?w_rid=${signature}&wts=${wts}`, { form, referer, signal });
    return replyReceipt(data?.rpid_str ?? data?.rpid);
  }

  async send(event, reply, options = {}) {
    if (!this.allowWrites) throw biliError('BILI_WRITES_DISABLED', 'rejected');
    if (event?.platform !== 'bili' || !['dm', 'comment', 'dynamic-root', 'video-danmaku', 'live-danmaku'].includes(event.target?.kind)) {
      throw biliError('BILI_DESTINATION_REJECTED', 'rejected');
    }
    const max = { dm: 300, comment: 1000, 'dynamic-root': 1000, 'video-danmaku': 60, 'live-danmaku': 20 };
    const text = replyText(reply, max[event.target.kind]);
    if (event.target.kind.endsWith('danmaku') && /[\r\n]/.test(text)) throw biliError('BILI_DANMAKU_SINGLE_LINE');
    this.#guardText(text);
    if (event.target.kind === 'dm') return this.#sendDm(event, text, options);
    if (event.target.kind === 'comment') return this.#sendComment(event, text, options);
    return this.#sendPublicAction(event, text, options.signal);
  }

  async #sendPublicAction(event, text, signal) {
    const { target } = event;
    if (target.kind === 'dynamic-root') {
      if (!this.allowDynamicReplies || event.id !== `dynamic-root:${target.id}`) throw biliError('BILI_DYNAMIC_REPLY_DISABLED');
      const liveTarget = await this.dynamic(target.id, { signal });
      if (liveTarget.author !== event.actorId || liveTarget.author === this.selfId ||
          liveTarget.oid !== target.oid || liveTarget.type !== target.type) throw biliError('BILI_DYNAMIC_TARGET_CHANGED');
      const account = await this.#account(signal);
      const form = { type: target.type, oid: target.oid, root: '0', parent: '0', message: text, plat: '1', csrf: this.#csrf };
      const { signature, wts } = wbiQuery(form, account, this.now());
      const data = await this.#call(`${WEB}/x/v2/reply/add?w_rid=${signature}&wts=${wts}`,
        { form, referer: `${DYNAMIC}/${target.id}`, signal });
      return replyReceipt(data?.rpid_str ?? data?.rpid);
    }
    if (!this.allowDanmaku) throw biliError('BILI_DANMAKU_WRITE_DISABLED');
    await this.#account(signal);
    if (target.kind === 'video-danmaku') {
      const part = await this.videoPart(target.bvid, target.page, { signal });
      if (target.cid !== part.cid || event.id !== `video-danmaku:${part.cid}:${target.progress}` ||
          !Number.isSafeInteger(target.progress) || target.progress < 0 || target.progress >= part.durationSeconds * 1000) {
        throw biliError('BILI_DANMAKU_TARGET_CHANGED');
      }
      const data = await this.#call(`${WEB}/x/v2/dm/post`, { signal, referer: `${SITE}/video/${part.bvid}/`,
        form: { type: 1, oid: part.cid, msg: text, progress: target.progress, color: 16777215,
          fontsize: 25, pool: 0, mode: 1, plat: 1, rnd: this.now(), csrf: this.#csrf } });
      return replyReceipt(data?.dmid_str ?? data?.dmid);
    }
    const room = checkedId(target.room);
    const live = await this.#call(`${LIVE}/room/v1/Room/get_info?room_id=${room}`, { signal });
    if (exactId(live?.room_id) !== room || live.live_status !== 1 || !event.id.startsWith(`live-danmaku:${room}:`)) {
      throw biliError('BILI_DANMAKU_TARGET_CHANGED');
    }
    await this.#call(`${LIVE}/msg/send`, { signal, site: 'https://live.bilibili.com',
      referer: `https://live.bilibili.com/${room}`,
      form: { roomid: room, msg: text, rnd: Math.floor(this.now()/1000), fontsize: 25, color: 16777215,
        mode: 1, bubble: 0, room_type: 0, csrf: this.#csrf, csrf_token: this.#csrf } });
    return { id: null };
  }

  async publishDynamic(reply, { signal } = {}) {
    if (!this.allowWrites || !this.allowDynamicPublish) throw biliError('BILI_DYNAMIC_DISABLED', 'rejected');
    const text = replyText(reply, 1000);
    this.#guardText(text);
    const account = await this.#account(signal);
    const { params } = wbiQuery({ csrf: this.#csrf }, account, this.now());
    const data = await this.#call(`${WEB}/x/dynamic/feed/create/dyn?${params}`, { signal, site: DYNAMIC, json: {
      dyn_req: {
        content: { contents: [{ raw_text: text, type: 1, biz_id: '' }] },
        scene: 1,
        meta: { app_meta: { from: 'create.dynamic.web', mobi_app: 'web' } },
      },
    } });
    return replyReceipt(data?.dyn_id_str ?? data?.dyn_id);
  }
}
