import { DatabaseSync } from 'node:sqlite';
import { indexText } from './memory.mjs';

const SCHEMA = `
CREATE TABLE episodes (
  id INTEGER PRIMARY KEY,
  platform TEXT NOT NULL,
  external_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  text TEXT NOT NULL,
  media_json TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  UNIQUE (platform, conversation_id, external_id)
) STRICT;
CREATE INDEX episodes_scope_time ON episodes (platform, conversation_id, occurred_at DESC, id DESC);
CREATE INDEX episodes_scope_sequence ON episodes (platform, conversation_id, id);
CREATE VIRTUAL TABLE episode_keywords USING fts5(search_text, tokenize = 'unicode61');
CREATE TABLE episode_vectors (
  platform TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  episode_id INTEGER NOT NULL REFERENCES episodes(id),
  weight REAL NOT NULL,
  PRIMARY KEY (platform, conversation_id, bucket, episode_id)
) WITHOUT ROWID, STRICT;
CREATE INDEX episode_vectors_episode ON episode_vectors (episode_id);
CREATE TABLE episode_usage (
  episode_id INTEGER PRIMARY KEY REFERENCES episodes(id),
  recall_count INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE deliveries (
  episode_id INTEGER PRIMARY KEY REFERENCES episodes(id),
  platform TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  session_id INTEGER REFERENCES sessions(id),
  stage TEXT NOT NULL CHECK (stage IN ('queued', 'planning', 'ready', 'sending', 'sent', 'failed', 'ambiguous', 'skipped')),
  available_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  send_attempts INTEGER NOT NULL DEFAULT 0,
  reason_code TEXT,
  receipt TEXT
) STRICT;
CREATE INDEX deliveries_work ON deliveries (available_at, episode_id) WHERE stage IN ('queued', 'ready');
CREATE INDEX deliveries_pending_scope ON deliveries (platform, conversation_id, episode_id)
  WHERE stage IN ('queued', 'planning', 'ready', 'sending', 'ambiguous');
CREATE TABLE replies (
  episode_id INTEGER PRIMARY KEY REFERENCES episodes(id),
  reply_json TEXT NOT NULL
) STRICT;
CREATE TABLE facts (
  platform TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  modified_at TEXT NOT NULL,
  PRIMARY KEY (platform, conversation_id, key),
  CHECK ((platform = '' AND conversation_id = '') OR (platform <> '' AND conversation_id <> ''))
) WITHOUT ROWID, STRICT;
CREATE TABLE sessions (
  id INTEGER PRIMARY KEY,
  platform TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  sealed_at TEXT
) STRICT;
CREATE UNIQUE INDEX sessions_active ON sessions (platform, conversation_id) WHERE sealed_at IS NULL;
CREATE TABLE session_turns (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  episode_id INTEGER NOT NULL UNIQUE REFERENCES episodes(id)
) STRICT;
CREATE INDEX session_turns_order ON session_turns (session_id, id);
PRAGMA user_version = 1;
`;

const EPISODE_COLUMNS = `e.*, CASE WHEN d.stage = 'sent' OR (d.stage = 'skipped' AND d.reason_code = 'IMPORTED')
                                     THEN r.reply_json END AS visible_reply,
                           COALESCE(u.recall_count, 0) AS recall_count`;
const EPISODE_JOINS = `JOIN deliveries d ON d.episode_id = e.id
                       LEFT JOIN replies r ON r.episode_id = e.id
                       LEFT JOIN episode_usage u ON u.episode_id = e.id`;
const STAGES = ['queued', 'planning', 'ready', 'sending', 'sent', 'failed', 'ambiguous', 'skipped'];

function parseEvent(row) {
  return {
    ...JSON.parse(row.metadata_json),
    platform: row.platform,
    id: row.external_id,
    conversationId: row.conversation_id,
    actorId: row.actor_id,
    occurredAt: row.occurred_at,
    text: row.text,
    media: JSON.parse(row.media_json),
  };
}

function mapEpisode(row) {
  return {
    episodeId: row.id,
    event: parseEvent(row),
    reply: row.visible_reply ? JSON.parse(row.visible_reply) : null,
    recallCount: row.recall_count,
  };
}

function reason(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/i.test(value) ? value.toUpperCase() : 'UNSPECIFIED';
}

function identifier(value, field) {
  if (typeof value !== 'string' || !value || value.length > 512 || /[\u0000-\u001f]/u.test(value)) {
    throw new TypeError('Invalid ' + field);
  }
  return value;
}

function scope(platform, conversationId) {
  if (typeof platform !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(platform)) {
    throw new TypeError('Invalid platform');
  }
  return [platform, identifier(conversationId, 'conversationId')];
}

function asJson(value, limit, label) {
  const json = JSON.stringify(value);
  if (typeof json !== 'string' || Buffer.byteLength(json) > limit) throw new TypeError('Invalid ' + label);
  return json;
}

function serializeReply(reply) {
  if (typeof reply?.text !== 'string' || (reply.media !== undefined && !Array.isArray(reply.media))) {
    throw new TypeError('Invalid reply');
  }
  return asJson(reply, 1_000_000, 'reply');
}

function receiptId(receipt) {
  const id = typeof receipt === 'object' && receipt !== null ? (receipt.id ?? receipt.messageId) : receipt;
  return typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\u0000-\u001f]/u.test(id) ? id : null;
}

function beforeIdOrMaximum(beforeId) {
  return beforeId ?? Number.MAX_SAFE_INTEGER;
}

export class Store {
  constructor(filename, { now = Date.now } = {}) {
    this.db = new DatabaseSync(filename);
    this.now = now;
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF;');
      this.transaction(() => {
        const { user_version: version } = this.db.prepare('PRAGMA user_version').get();
        if (version === 0) this.db.exec(SCHEMA);
        else if (version !== 1) throw new Error('Unsupported database schema version');
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  nowIso() {
    return new Date(this.now()).toISOString();
  }

  ingest(event, { historical = false, reply = null } = {}) {
    const { platform, id, conversationId, actorId, occurredAt, text, media = [], ...metadata } = event;
    scope(platform, conversationId);
    identifier(id, 'event id');
    identifier(actorId, 'actor id');
    if (typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt))) throw new TypeError('Invalid event time');
    if (typeof text !== 'string' || Buffer.byteLength(text) > 1_000_000 || !Array.isArray(media)) {
      throw new TypeError('Invalid event content');
    }
    if (reply !== null && !historical) throw new TypeError('Only historical imports can include a reply');
    const mediaJson = asJson(media, 250_000, 'event media');
    const metadataJson = asJson(metadata, 100_000, 'event metadata');
    const replyJson = reply === null ? null : serializeReply(reply);
    return this.transaction(() => {
      const inserted = this.db.prepare(`
        INSERT INTO episodes (platform, external_id, conversation_id, actor_id, occurred_at, recorded_at, text, media_json, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (platform, conversation_id, external_id) DO NOTHING
        RETURNING id
      `).get(platform, id, conversationId, actorId, new Date(occurredAt).toISOString(), this.nowIso(), text, mediaJson, metadataJson);
      if (!inserted) {
        const previous = this.db.prepare('SELECT id FROM episodes WHERE platform = ? AND conversation_id = ? AND external_id = ?')
          .get(platform, conversationId, id);
        return { episodeId: previous.id, accepted: false };
      }
      this.db.prepare('INSERT INTO deliveries (episode_id, platform, conversation_id, stage, available_at, reason_code) VALUES (?, ?, ?, ?, ?, ?)')
        .run(inserted.id, platform, conversationId, historical ? 'skipped' : 'queued', this.now(), historical ? 'IMPORTED' : null);
      if (replyJson) this.db.prepare('INSERT INTO replies (episode_id, reply_json) VALUES (?, ?)').run(inserted.id, replyJson);
      this.indexEpisode(inserted.id, platform, conversationId, reply ? text + '\n' + reply.text : text);
      return { episodeId: inserted.id, accepted: true };
    });
  }

  indexEpisode(episodeId, platform, conversationId, text) {
    const { keywords, features } = indexText(text);
    if (keywords.length) this.db.prepare('INSERT INTO episode_keywords (rowid, search_text) VALUES (?, ?)').run(episodeId, keywords.join(' '));
    const feature = this.db.prepare('INSERT INTO episode_vectors (platform, conversation_id, bucket, episode_id, weight) VALUES (?, ?, ?, ?, ?)');
    for (const [bucket, weight] of features) feature.run(platform, conversationId, bucket, episodeId, weight);
  }

  indexConfirmedReply(episodeId) {
    const row = this.db.prepare(`
      SELECT e.platform, e.conversation_id, e.text, r.reply_json
      FROM episodes e JOIN replies r ON r.episode_id = e.id WHERE e.id = ?
    `).get(episodeId);
    const replyText = row && JSON.parse(row.reply_json).text;
    if (!replyText) return;
    this.db.prepare('DELETE FROM episode_keywords WHERE rowid = ?').run(episodeId);
    this.db.prepare('DELETE FROM episode_vectors WHERE episode_id = ?').run(episodeId);
    this.indexEpisode(episodeId, row.platform, row.conversation_id, row.text + '\n' + replyText);
  }

  finishTurn(episodeId) {
    // An operator may retry an older terminal failure after its window has closed.
    // Preserve the reply in memory while leaving a sealed window unchanged.
    this.db.prepare(`
      INSERT INTO session_turns (session_id, episode_id)
      SELECT s.id, d.episode_id FROM deliveries d JOIN sessions s ON s.id = d.session_id
      WHERE d.episode_id = ? AND s.sealed_at IS NULL
    `).run(episodeId);
    this.indexConfirmedReply(episodeId);
  }

  recover() {
    return this.transaction(() => {
      const resumed = this.db.prepare("UPDATE deliveries SET stage = 'queued', available_at = ?, reason_code = 'PLANNING_INTERRUPTED' WHERE stage = 'planning'")
        .run(this.now()).changes;
      const quarantined = this.db.prepare("UPDATE deliveries SET stage = 'ambiguous', reason_code = 'SEND_INTERRUPTED' WHERE stage = 'sending'")
        .run().changes;
      return { resumed, quarantined };
    });
  }

  claim() {
    return this.transaction(() => {
      const next = this.db.prepare(`
        SELECT e.*, d.stage, d.attempts, d.send_attempts, r.reply_json
        FROM deliveries d
        JOIN episodes e ON e.id = d.episode_id
        LEFT JOIN replies r ON r.episode_id = e.id
        WHERE d.stage IN ('queued', 'ready') AND d.available_at <= ?
          AND NOT EXISTS (
            SELECT 1 FROM deliveries pending
            WHERE pending.platform = d.platform AND pending.conversation_id = d.conversation_id AND pending.episode_id < d.episode_id
              AND pending.stage IN ('queued', 'planning', 'ready', 'sending', 'ambiguous')
          )
        ORDER BY e.id LIMIT 1
      `).get(this.now());
      if (!next) return null;
      const stage = next.stage === 'queued' ? 'planning' : 'sending';
      const attempts = next.attempts + Number(stage === 'planning');
      const sendAttempts = next.send_attempts + Number(stage === 'sending');
      this.db.prepare('UPDATE deliveries SET stage = ?, attempts = ?, send_attempts = ?, reason_code = NULL WHERE episode_id = ?')
        .run(stage, attempts, sendAttempts, next.id);
      return {
        episodeId: next.id,
        event: parseEvent(next),
        reply: next.reply_json ? JSON.parse(next.reply_json) : null,
        attempts,
        sendAttempts,
        stage,
      };
    });
  }

  prepare(episodeId, reply, sessionId = null) {
    const replyJson = serializeReply(reply);
    return this.transaction(() => {
      const transitioned = this.db.prepare(`
        UPDATE deliveries SET stage = 'ready', session_id = ?, available_at = ?, reason_code = NULL
        WHERE episode_id = ? AND stage = 'planning'
      `).run(sessionId, this.now(), episodeId).changes;
      if (!transitioned) return false;
      if (sessionId !== null) {
        const assigned = this.db.prepare(`
          SELECT 1 FROM sessions s JOIN deliveries d ON d.session_id = s.id
          WHERE d.episode_id = ? AND s.platform = d.platform AND s.conversation_id = d.conversation_id AND s.sealed_at IS NULL
        `).get(episodeId);
        if (!assigned) throw new Error('Session is unavailable for this episode');
      }
      this.db.prepare('INSERT INTO replies (episode_id, reply_json) VALUES (?, ?)').run(episodeId, replyJson);
      return true;
    });
  }

  sent(episodeId, receipt) {
    return this.transaction(() => {
      const sent = this.db.prepare("UPDATE deliveries SET stage = 'sent', receipt = ?, reason_code = NULL WHERE episode_id = ? AND stage = 'sending'")
        .run(receiptId(receipt), episodeId).changes;
      if (sent) this.finishTurn(episodeId);
      return Boolean(sent);
    });
  }

  defer(episodeId, delayMs) {
    const when = this.now() + delayMs;
    if (!Number.isSafeInteger(delayMs) || delayMs < 0 || !Number.isSafeInteger(when)) throw new TypeError('Invalid deferral');
    return Boolean(this.db.prepare(`
      UPDATE deliveries SET
        stage = CASE stage WHEN 'sending' THEN 'ready' ELSE 'queued' END,
        attempts = attempts - CASE stage WHEN 'planning' THEN 1 ELSE 0 END,
        send_attempts = send_attempts - CASE stage WHEN 'sending' THEN 1 ELSE 0 END,
        available_at = ?, reason_code = 'DEFERRED'
      WHERE episode_id = ? AND stage IN ('planning', 'sending')
    `).run(when, episodeId).changes);
  }

  fail(episodeId, reasonCode, { retryMs, ambiguous = false } = {}) {
    const now = this.now();
    const retry = Number.isSafeInteger(retryMs) && retryMs >= 0 && Number.isSafeInteger(now + retryMs);
    return Boolean(this.db.prepare(`
      UPDATE deliveries SET stage = CASE
        WHEN stage = 'sending' AND ? = 1 THEN 'ambiguous'
        WHEN stage = 'sending' AND ? = 1 THEN 'ready'
        WHEN stage = 'planning' AND ? = 1 THEN 'queued'
        ELSE 'failed' END,
        available_at = ?, reason_code = ?
      WHERE episode_id = ? AND stage IN ('planning', 'sending')
    `).run(Number(ambiguous), Number(retry), Number(retry), now + (retry ? retryMs : 0), reason(reasonCode), episodeId).changes);
  }

  skip(episodeId, reasonCode = 'SKIPPED') {
    const code = reason(reasonCode);
    // Call only while processing the claim and before invoking the adapter.
    return Boolean(this.db.prepare("UPDATE deliveries SET stage = 'skipped', reason_code = ? WHERE episode_id = ? AND stage IN ('planning', 'sending')")
      .run(code === 'IMPORTED' ? 'SKIPPED' : code, episodeId).changes);
  }

  resolve(episodeId, outcome) {
    if (outcome === 'retry') {
      return Boolean(this.db.prepare(`
        UPDATE deliveries SET stage = CASE
          WHEN EXISTS (SELECT 1 FROM replies WHERE episode_id = deliveries.episode_id) THEN 'ready'
          ELSE 'queued' END,
          available_at = ?, attempts = 0, send_attempts = 0, reason_code = 'OPERATOR_RETRY'
        WHERE episode_id = ? AND stage IN ('ambiguous', 'failed')
      `).run(this.now(), episodeId).changes);
    }
    if (outcome === 'skip') {
      return Boolean(this.db.prepare("UPDATE deliveries SET stage = 'skipped', reason_code = 'OPERATOR_SKIP' WHERE episode_id = ? AND stage IN ('ambiguous', 'failed')")
        .run(episodeId).changes);
    }
    if (outcome === 'sent') {
      return this.transaction(() => {
        const sent = this.db.prepare("UPDATE deliveries SET stage = 'sent', reason_code = 'OPERATOR_CONFIRMED' WHERE episode_id = ? AND stage = 'ambiguous'")
          .run(episodeId).changes;
        if (sent) this.finishTurn(episodeId);
        return Boolean(sent);
      });
    }
    throw new TypeError('Invalid delivery resolution');
  }

  retry(episodeId) {
    return this.resolve(episodeId, 'retry');
  }

  status() {
    const counts = Object.fromEntries(STAGES.map(stage => [stage, 0]));
    for (const row of this.db.prepare('SELECT stage, COUNT(*) AS count FROM deliveries GROUP BY stage').all()) counts[row.stage] = row.count;
    return counts;
  }

  deliveryIssues(limit = 20) {
    return this.db.prepare(`
      SELECT episode_id AS episodeId, stage, attempts, send_attempts AS sendAttempts
      FROM deliveries WHERE stage IN ('failed', 'ambiguous') ORDER BY episode_id LIMIT ?
    `).all(limit).map(row => ({ ...row }));
  }

  exportEpisodes() {
    return { formatVersion: 1, deliveries: this.status() };
  }

  putFact({ platform, conversationId, key, value, global = false }) {
    if (global && (platform !== undefined || conversationId !== undefined)) throw new TypeError('Global fact cannot include a conversation');
    const [factPlatform, factConversation] = global ? ['', ''] : scope(platform, conversationId);
    identifier(key, 'fact key');
    if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 16_000) throw new TypeError('Invalid fact value');
    this.db.prepare(`
      INSERT INTO facts (platform, conversation_id, key, value, modified_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (platform, conversation_id, key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at
    `).run(factPlatform, factConversation, key, value, this.nowIso());
  }

  getFacts(event, limit) {
    return this.db.prepare(`
      SELECT key, value, platform = '' AS global
      FROM facts WHERE (platform = ? AND conversation_id = ?) OR platform = ''
      ORDER BY (platform <> '') DESC, modified_at DESC, key LIMIT ?
    `).all(event.platform, event.conversationId, limit)
      .map(({ key, value, global }) => ({ key, value, global: Boolean(global) }));
  }

  recentEpisodes(event, beforeId, limit) {
    return this.db.prepare(`
      SELECT ${EPISODE_COLUMNS} FROM episodes e ${EPISODE_JOINS}
      WHERE e.platform = ? AND e.conversation_id = ? AND e.id < ?
      ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?
    `).all(event.platform, event.conversationId, beforeIdOrMaximum(beforeId), limit).reverse().map(mapEpisode);
  }

  findKeyword(event, query, beforeId, limit) {
    if (!query) return [];
    return this.db.prepare(`
      SELECT e.id FROM episode_keywords
      JOIN episodes e ON e.id = episode_keywords.rowid
      WHERE episode_keywords MATCH ? AND e.platform = ? AND e.conversation_id = ? AND e.id < ?
      ORDER BY rank, e.id DESC LIMIT ?
    `).all(query, event.platform, event.conversationId, beforeIdOrMaximum(beforeId), limit).map(row => row.id);
  }

  findVector(event, features, beforeId, limit) {
    if (!features.length) return [];
    return this.db.prepare(`
      SELECT p.episode_id AS id FROM json_each(?) AS term
      JOIN episode_vectors p ON p.bucket = json_extract(term.value, '$[0]')
      WHERE p.platform = ? AND p.conversation_id = ? AND p.episode_id < ?
      GROUP BY p.episode_id
      HAVING SUM(p.weight * json_extract(term.value, '$[1]')) >= 0.12
      ORDER BY SUM(p.weight * json_extract(term.value, '$[1]')) DESC, p.episode_id DESC LIMIT ?
    `).all(JSON.stringify(features), event.platform, event.conversationId, beforeIdOrMaximum(beforeId), limit).map(row => row.id);
  }

  getEpisodes(event, ids) {
    if (!ids.length) return [];
    return this.db.prepare(`
      SELECT ${EPISODE_COLUMNS} FROM episodes e ${EPISODE_JOINS}
      WHERE e.platform = ? AND e.conversation_id = ? AND e.id IN (SELECT value FROM json_each(?))
    `).all(event.platform, event.conversationId, JSON.stringify(ids)).map(mapEpisode);
  }

  getEpisodeRankDetails(event, ids) {
    if (!ids.length) return [];
    return this.db.prepare(`
      SELECT e.id AS episodeId, e.occurred_at AS occurredAt, COALESCE(u.recall_count, 0) AS recallCount
      FROM episodes e LEFT JOIN episode_usage u ON u.episode_id = e.id
      WHERE e.platform = ? AND e.conversation_id = ? AND e.id IN (SELECT value FROM json_each(?))
    `).all(event.platform, event.conversationId, JSON.stringify(ids));
  }

  touchRecall(ids) {
    if (!ids.length) return;
    this.db.prepare(`
      INSERT INTO episode_usage (episode_id, recall_count)
      SELECT value, 1 FROM json_each(?) WHERE true
      ON CONFLICT (episode_id) DO UPDATE SET recall_count = recall_count + 1
    `).run(JSON.stringify([...new Set(ids)]));
  }

  activeSession(event) {
    return this.db.prepare('SELECT id FROM sessions WHERE platform = ? AND conversation_id = ? AND sealed_at IS NULL')
      .get(event.platform, event.conversationId)?.id ?? null;
  }

  openSession(event, previousSessionId) {
    return this.transaction(() => {
      const active = this.activeSession(event);
      if (active !== previousSessionId) throw new Error('Active session changed during planning');
      const now = this.nowIso();
      if (active !== null) this.db.prepare('UPDATE sessions SET sealed_at = ? WHERE id = ?').run(now, active);
      return this.db.prepare('INSERT INTO sessions (platform, conversation_id, opened_at) VALUES (?, ?, ?) RETURNING id')
        .get(event.platform, event.conversationId, now).id;
    });
  }

  sessionTurns(event, sessionId) {
    return this.db.prepare(`
      SELECT ${EPISODE_COLUMNS} FROM session_turns st
      JOIN episodes e ON e.id = st.episode_id ${EPISODE_JOINS}
      WHERE st.session_id = ? AND e.platform = ? AND e.conversation_id = ? AND d.stage = 'sent'
      ORDER BY st.id
    `).all(sessionId, event.platform, event.conversationId).map(mapEpisode);
  }

  close() {
    this.db.close();
  }
}
