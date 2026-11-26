import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { operationError } from './errors.mjs';

const BV = /^BV[A-Za-z0-9]{10}$/;
const MID = /^[1-9][0-9]{0,21}$/;
const kinds = ['browse', 'rate', 'favorite', 'share', 'revisit', 'dynamic-draft'];
const storeSql = `
  CREATE TABLE IF NOT EXISTS bili_candidates (
    bvid TEXT PRIMARY KEY, aid TEXT NOT NULL, title TEXT NOT NULL,
    first_seen INTEGER NOT NULL, first_day TEXT NOT NULL, topic TEXT NOT NULL,
    duration INTEGER, described INTEGER NOT NULL, score INTEGER,
    score_reason TEXT, rated_day TEXT,
    revisit_at INTEGER, revisit_day TEXT, observed_comments INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS bili_candidate_ranking ON bili_candidates (score, first_seen);
  CREATE TABLE IF NOT EXISTS bili_favorites (
    bvid TEXT PRIMARY KEY REFERENCES bili_candidates(bvid),
    run_key TEXT NOT NULL UNIQUE, day TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'added', 'present', 'ambiguous', 'rejected'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS bili_shares (
    bvid TEXT PRIMARY KEY REFERENCES bili_candidates(bvid), day TEXT NOT NULL, queued_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS bili_dynamic_drafts (
    day TEXT PRIMARY KEY, body TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS bili_discovery_completed (
    run_key TEXT PRIMARY KEY, kind TEXT NOT NULL, result TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS bili_legacy_activity (
    archive_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('watch','score','favorite','share','comment')),
    bvid TEXT, occurred_at TEXT, source_format TEXT NOT NULL, raw_json TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS bili_legacy_video ON bili_legacy_activity (bvid,kind) WHERE bvid IS NOT NULL;
  CREATE TABLE IF NOT EXISTS bili_share_outbound (
    bvid TEXT NOT NULL REFERENCES bili_shares(bvid), destination TEXT NOT NULL, run_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK(status IN ('pending','sent','rejected','ambiguous')),
    PRIMARY KEY (bvid, destination)
  ) WITHOUT ROWID, STRICT;
`;

function validateOptions(options) {
  const result = {
    topics: [], sourceMids: [], favoriteAllowlist: [], perRun: 3,
    dailyBrowse: 8, dailyRate: 8, dailyFavorite: 1, dailyShare: 5, dailyRevisit: 2,
    favoriteMinScore: 4, shareMinScore: 4, timezone: 'UTC', ...options
  };
  const ranges = {
    perRun: 5, dailyBrowse: 20, dailyRate: 20, dailyFavorite: 3, dailyShare: 20,
    dailyRevisit: 5, favoriteMinScore: 5, shareMinScore: 5
  };
  const validInteger = (value, max) => Number.isInteger(value) && value >= 1 && value <= max;
  const isList = (value, max, check) => Array.isArray(value) && value.length <= max && value.every(check);
  if (!Object.entries(ranges).every(([key, max]) => validInteger(result[key], max)) ||
      !isList(result.topics, 12, topic => typeof topic === 'string' && topic.trim() === topic && topic.length >= 2 &&
        topic.length <= 50 && !/[\u0000-\u001f\u007f]/.test(topic)) ||
      !isList(result.sourceMids, 10, value => typeof value === 'string' && MID.test(value)) ||
      !isList(result.favoriteAllowlist, 100, value => typeof value === 'string' && BV.test(value))) {
    throw operationError('BILI_DISCOVERY_CONFIGURATION');
  }
  for (const field of ['topics', 'sourceMids', 'favoriteAllowlist']) result[field] = [...new Set(result[field])];
  try {
    new Intl.DateTimeFormat('en', { timeZone: result.timezone });
  } catch {
    throw operationError('BILI_DISCOVERY_TIMEZONE');
  }
  return result;
}

export const biliDiscoveryDefaults = Object.freeze({
  enabled: false, topics: Object.freeze([]), sourceMids: Object.freeze([]),
  favoriteAllowlist: Object.freeze([]), perRun: 3, dailyBrowse: 8, dailyRate: 8,
  dailyFavorite: 1, dailyShare: 5, dailyRevisit: 2, favoriteMinScore: 4, shareMinScore: 4
});

function publicHref(bvid) {
  return `https://www.bilibili.com/video/${bvid}/`;
}

function dateSelector(key, length) {
  return createHash('sha256').update(key).digest().readUInt32BE(0) % length;
}

export class BiliDiscovery {
  constructor({ filename, adapter, options = {}, beforeFavorite = () => {}, now = Date.now }) {
    this.options = validateOptions(options);
    this.adapter = adapter;
    this.beforeFavorite = beforeFavorite;
    this.now = now;
    this.confirmedFavorites = new Set(this.options.favoriteAllowlist);
    this.days = new Intl.DateTimeFormat('en-CA', {
      timeZone: this.options.timezone, year: 'numeric', month: '2-digit', day: '2-digit'
    });
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.db.exec(storeSql);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  handlers() {
    return Object.fromEntries(kinds.map(kind => [`bili.${kind}`, {
      write: kind === 'favorite', run: job => this.run(kind, job)
    }]));
  }

  day() {
    return this.days.format(this.now());
  }

  close() {
    this.db.close();
  }

  transaction(run) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  completed(key) {
    return this.db.prepare('SELECT result FROM bili_discovery_completed WHERE run_key=?').get(key);
  }

  save(key, kind, result) {
    this.db.prepare('INSERT INTO bili_discovery_completed VALUES (?, ?, ?)').run(key, kind, JSON.stringify(result));
    return result;
  }

  async run(kind, { idempotencyKey, signal } = {}) {
    if (!kinds.includes(kind) || typeof idempotencyKey !== 'string' || !idempotencyKey ||
        idempotencyKey.length > 220) throw operationError('BILI_DISCOVERY_JOB_INVALID');
    const key = kind + ':' + idempotencyKey;
    const previous = this.completed(key);
    if (previous) return JSON.parse(previous.result);
    const day = this.day();
    if (kind === 'browse') return this.browse(day, key, signal);
    if (kind === 'favorite') return this.favorite(day, key, signal);
    if (kind === 'revisit') return this.revisit(day, key, signal);
    return this.transaction(() => {
      if (kind === 'rate') return this.save(key, kind, this.rate(day));
      if (kind === 'share') return this.save(key, kind, this.share(day));
      return this.save(key, kind, this.draft(day));
    });
  }

  async browse(day, key, signal) {
    const { topics, sourceMids, perRun, dailyBrowse } = this.options;
    const existing = this.db.prepare('SELECT COUNT(*) n FROM bili_candidates WHERE first_day=?').get(day).n;
    const allowed = Math.min(perRun, dailyBrowse - existing);
    if (allowed <= 0 || (!topics.length && !sourceMids.length)) return this.save(key, 'browse', { added: 0 });
    const topic = topics.length ? topics[dateSelector(key, topics.length)] : '';
    const source = sourceMids.length ? sourceMids[dateSelector(key, sourceMids.length)] : '';
    const reads = [];
    if (topic) reads.push(this.adapter.search(topic, { limit: 12, signal }));
    if (source) reads.push(this.adapter.dynamics(source, { limit: 12, signal }));
    const results = await Promise.allSettled(reads);
    if (results.every(result => result.status === 'rejected')) throw results[0].reason;
    const candidates = new Map();
    for (const [index, result] of results.entries()) {
      if (result.status !== 'fulfilled') continue;
      const sourceTopic = topic && index === 0 ? topic : '';
      for (const item of result.value) {
        if (BV.test(item.bvid ?? '') && !candidates.has(item.bvid)) candidates.set(item.bvid, sourceTopic);
      }
    }
    const exists = this.db.prepare(`
      SELECT 1 FROM bili_candidates WHERE bvid=?
      UNION ALL SELECT 1 FROM bili_legacy_activity WHERE bvid=? AND kind IN ('watch','score') LIMIT 1
    `);
    const batch = [...candidates.keys()]
      .filter(id => !exists.get(id, id)).slice(0, allowed);
    const videos = await Promise.allSettled(batch.map(bvid => this.adapter.video(bvid, { signal })));
    if (videos.length && videos.every(video => video.status === 'rejected')) throw videos[0].reason;
    return this.transaction(() => {
      let added = 0;
      const insert = this.db.prepare(`
        INSERT INTO bili_candidates (bvid, aid, title, first_seen, first_day, topic, duration, described)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (bvid) DO NOTHING
      `);
      for (const item of videos) {
        if (item.status !== 'fulfilled') continue;
        const video = item.value;
        added += insert.run(video.bvid, video.aid, video.title, this.now(), day, candidates.get(video.bvid) ?? '',
          video.durationSeconds, Number(Boolean(video.description.trim()))).changes;
      }
      return this.save(key, 'browse', { added });
    });
  }

  rate(day) {
    const { dailyRate, perRun, topics } = this.options;
    const used = this.db.prepare('SELECT COUNT(*) n FROM bili_candidates WHERE rated_day=?').get(day).n;
    const limit = Math.max(0, Math.min(dailyRate - used, perRun));
    const pending = this.db.prepare('SELECT * FROM bili_candidates WHERE score IS NULL ORDER BY first_seen,bvid LIMIT ?').all(limit);
    const change = this.db.prepare('UPDATE bili_candidates SET score=?, score_reason=?, rated_day=? WHERE bvid=?');
    const interests = topics.map(topic => topic.normalize('NFKC').toLowerCase());
    for (const item of pending) {
      const title = item.title.normalize('NFKC').toLowerCase();
      const match = interests.some(topic => title.includes(topic));
      const duration = item.duration >= 30 && item.duration <= 1200;
      const score = 1 + (match ? 2 : item.topic ? 1 : 0) + Number(duration) + item.described;
      change.run(score, match ? 'TITLE_TOPIC' : item.topic ? 'SEARCH_SOURCE' : 'PUBLIC_FEED', day, item.bvid);
    }
    return { rated: pending.length };
  }

  share(day) {
    const { dailyShare, shareMinScore, perRun } = this.options;
    const used = this.db.prepare('SELECT COUNT(*) n FROM bili_shares WHERE day=?').get(day).n;
    const limit = Math.max(0, Math.min(dailyShare - used, perRun));
    const chosen = this.db.prepare(`
      SELECT c.bvid FROM bili_candidates c WHERE c.score>=?
      AND NOT EXISTS (SELECT 1 FROM bili_shares s WHERE s.bvid=c.bvid)
      AND NOT EXISTS (SELECT 1 FROM bili_legacy_activity l WHERE l.bvid=c.bvid AND l.kind='share')
      ORDER BY score DESC, first_seen DESC, bvid LIMIT ?
    `).all(shareMinScore, limit);
    const insert = this.db.prepare('INSERT INTO bili_shares VALUES (?, ?, ?)');
    for (const item of chosen) insert.run(item.bvid, day, this.now());
    return { queued: chosen.length };
  }

  async deliverShare(job, { send, beforeSend }) {
    const group = job.payload?.group;
    const key = job.idempotencyKey;
    if (!/^group:[1-9][0-9]{0,15}$/.test(group ?? '') || typeof key !== 'string') {
      throw operationError('BILI_SHARE_TARGET_REJECTED');
    }
    const selected = this.transaction(() => {
      const prior = this.db.prepare('SELECT status FROM bili_share_outbound WHERE run_key=?').get(key);
      if (prior?.status === 'sent') return null;
      if (prior?.status === 'rejected') throw operationError('BILI_SHARE_DELIVERY_FAILED');
      if (prior?.status === 'pending' || prior?.status === 'ambiguous') {
        throw operationError('BILI_SHARE_RECONCILE', 'ambiguous');
      }
      const item = this.db.prepare(`SELECT c.bvid, c.title FROM bili_shares s JOIN bili_candidates c ON c.bvid=s.bvid
        WHERE NOT EXISTS (SELECT 1 FROM bili_share_outbound o WHERE o.destination=? AND o.bvid=s.bvid)
          AND NOT EXISTS (SELECT 1 FROM bili_legacy_activity l WHERE l.kind='share' AND l.bvid=s.bvid)
        ORDER BY s.queued_at DESC, c.score DESC, c.bvid LIMIT 1`).get(group);
      if (item) this.db.prepare("INSERT INTO bili_share_outbound VALUES (?,?,?,'pending')").run(item.bvid, group, key);
      return item;
    });
    if (!selected) return { sent: 0 };
    try {
      const text = selected.title + '\nhttps://www.bilibili.com/video/' + selected.bvid;
      await beforeSend(text);
      await send(group, text);
      this.db.prepare("UPDATE bili_share_outbound SET status='sent' WHERE run_key=?").run(key);
      return { sent: 1 };
    } catch (error) {
      if (['retryable', 'deferred'].includes(error.delivery)) {
        this.db.prepare('DELETE FROM bili_share_outbound WHERE run_key=?').run(key);
        throw error;
      }
      const status = error.delivery === 'rejected' ? 'rejected' : 'ambiguous';
      this.db.prepare('UPDATE bili_share_outbound SET status=? WHERE run_key=?').run(status, key);
      throw operationError('BILI_SHARE_DELIVERY_FAILED', status);
    }
  }

  async favorite(day, key, signal) {
    if (!this.adapter.allowFavorites || !this.confirmedFavorites.size) return this.save(key, 'favorite', { state: 'disabled' });
    const selected = this.transaction(() => {
      const prior = this.db.prepare('SELECT bvid,state FROM bili_favorites WHERE run_key=?').get(key);
      if (prior) throw operationError('BILI_FAVORITE_RECONCILE', 'ambiguous');
      const used = this.db.prepare("SELECT COUNT(*) n FROM bili_favorites WHERE day=? AND state<>'rejected'").get(day).n;
      if (used >= this.options.dailyFavorite) return null;
      const possible = this.db.prepare(`
        SELECT c.bvid FROM bili_candidates c WHERE c.score>=?
        AND NOT EXISTS (SELECT 1 FROM bili_favorites f WHERE f.bvid=c.bvid)
        AND NOT EXISTS (SELECT 1 FROM bili_legacy_activity l WHERE l.bvid=c.bvid AND l.kind='favorite')
        AND c.bvid IN (${[...this.confirmedFavorites].map(() => '?').join(',')})
        ORDER BY score DESC,first_seen DESC,bvid LIMIT 1
      `).get(this.options.favoriteMinScore, ...this.confirmedFavorites);
      if (!possible) return null;
      this.db.prepare("INSERT INTO bili_favorites VALUES (?,?,?,'pending')").run(possible.bvid, key, day);
      return possible.bvid;
    });
    if (!selected) return this.save(key, 'favorite', { state: 'no_candidate_or_quota' });
    try {
      const { state } = await this.adapter.favorite(selected, { signal, beforeWrite: this.beforeFavorite });
      if (state !== 'present' && state !== 'added') throw operationError('BILI_FAVORITE_UNCONFIRMED', 'ambiguous');
      return this.transaction(() => {
        this.db.prepare('UPDATE bili_favorites SET state=? WHERE run_key=?').run(state, key);
        return this.save(key, 'favorite', { state });
      });
    } catch (error) {
      if (['retryable', 'deferred'].includes(error.delivery)) {
        this.db.prepare("DELETE FROM bili_favorites WHERE run_key=? AND state='pending'").run(key);
      } else {
        const state = error.delivery === 'rejected' ? 'rejected' : 'ambiguous';
        this.db.prepare("UPDATE bili_favorites SET state=? WHERE run_key=? AND state='pending'").run(state, key);
      }
      throw error;
    }
  }

  async revisit(day, key, signal) {
    const count = this.db.prepare('SELECT COUNT(*) n FROM bili_candidates WHERE revisit_day=?').get(day).n;
    const selected = count >= this.options.dailyRevisit ? null : this.db.prepare(`
      SELECT bvid,aid FROM bili_candidates WHERE score IS NOT NULL AND (revisit_at IS NULL OR revisit_at<=?)
      ORDER BY revisit_at,score DESC,first_seen DESC LIMIT 1
    `).get(this.now() - 7 * 86_400_000);
    if (!selected) return this.save(key, 'revisit', { revisited: 0 });
    const comments = await this.adapter.comments(selected.aid, { limit: 5, signal });
    return this.transaction(() => {
      this.db.prepare('UPDATE bili_candidates SET revisit_at=?,revisit_day=?,observed_comments=? WHERE bvid=?')
        .run(this.now(), day, comments.items.length, selected.bvid);
      return this.save(key, 'revisit', { revisited: 1 });
    });
  }

  draft(day) {
    if (this.db.prepare('SELECT 1 FROM bili_dynamic_drafts WHERE day=?').get(day)) return { drafted: false };
    const links = this.db.prepare('SELECT bvid FROM bili_shares WHERE day=? ORDER BY queued_at,bvid LIMIT 5').all(day);
    if (!links.length) return { drafted: false };
    const body = '小肥鱼的今日片单\n' + links.map(({ bvid }) => publicHref(bvid)).join('\n');
    this.db.prepare('INSERT INTO bili_dynamic_drafts VALUES (?, ?)').run(day, body);
    return { drafted: true };
  }

  list({ limit = 10 } = {}) {
    boundedLimit(limit);
    return this.db.prepare(`
      SELECT c.bvid,c.score,c.score_reason AS reason,s.day
      FROM bili_shares s JOIN bili_candidates c ON c.bvid=s.bvid
      ORDER BY s.queued_at DESC,s.bvid LIMIT ?
    `).all(limit).map(row => ({ ...row, href: publicHref(row.bvid) }));
  }

  latestDraft() {
    return this.db.prepare('SELECT day,body FROM bili_dynamic_drafts ORDER BY day DESC LIMIT 1').get() ?? null;
  }

  addLegacyActivity({ archiveId, kind, bvid = null, occurredAt = null, sourceFormat, rawJson }) {
    return Boolean(this.db.prepare(`
      INSERT INTO bili_legacy_activity (archive_id,kind,bvid,occurred_at,source_format,raw_json)
      VALUES (?,?,?,?,?,?) ON CONFLICT (archive_id) DO NOTHING
    `).run(archiveId, kind, bvid, occurredAt, sourceFormat, rawJson).changes);
  }

  legacyActivityCounts() {
    const rows = this.db.prepare(`
      SELECT kind,COUNT(*) count,SUM(bvid IS NULL) unindexed FROM bili_legacy_activity GROUP BY kind
    `).all();
    const counts = Object.fromEntries(['watch', 'score', 'favorite', 'share', 'comment']
      .map(kind => [kind, { count: 0, unindexed: 0 }]));
    for (const { kind, count, unindexed } of rows) counts[kind] = { count, unindexed };
    return counts;
  }

  favoriteIssues() {
    return this.db.prepare(`
      SELECT bvid,state FROM bili_favorites WHERE state IN ('pending','ambiguous','rejected') ORDER BY day,bvid LIMIT 30
    `).all();
  }

  resolveFavorite(bvid, outcome) {
    if (!BV.test(bvid ?? '') || !['present', 'absent', 'skip'].includes(outcome)) {
      throw operationError('BILI_FAVORITE_RESOLUTION_INVALID');
    }
    const result = outcome === 'absent'
      ? this.db.prepare("DELETE FROM bili_favorites WHERE bvid=? AND state IN ('pending','ambiguous','rejected')").run(bvid)
      : this.db.prepare("UPDATE bili_favorites SET state=? WHERE bvid=? AND state IN ('pending','ambiguous')")
        .run(outcome === 'skip' ? 'rejected' : 'present', bvid);
    return result.changes > 0;
  }
}

function boundedLimit(value) {
  if (!Number.isInteger(value) || value < 1 || value > 30) throw operationError('BILI_INVALID_LIMIT');
}
