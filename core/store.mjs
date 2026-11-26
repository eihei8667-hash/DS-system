import { DatabaseSync } from 'node:sqlite';
import { indexText } from './memory.mjs';
import { classifySensitivity } from './sensitivity.mjs';
import { derivedCandidates, derivedSchema, recallDerived, saveDerived } from './derived-memory.mjs';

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

const SCHEMA_V2 = `
ALTER TABLE episodes ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'sensitive'));
ALTER TABLE episodes ADD COLUMN forgotten INTEGER NOT NULL DEFAULT 0 CHECK (forgotten IN (0, 1));
ALTER TABLE replies ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'sensitive'));
ALTER TABLE facts ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'sensitive'));
CREATE TABLE identities (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
) WITHOUT ROWID, STRICT;
CREATE TABLE actors (
  platform TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES identities(id),
  linked_at TEXT NOT NULL,
  PRIMARY KEY (platform, actor_id)
) WITHOUT ROWID, STRICT;
CREATE INDEX actors_person ON actors (person_id, platform, actor_id);
CREATE TABLE identity_facts (
  person_id TEXT NOT NULL REFERENCES identities(id),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal', 'sensitive')),
  modified_at TEXT NOT NULL,
  PRIMARY KEY (person_id, key)
) WITHOUT ROWID, STRICT;
CREATE TABLE identity_fact_scopes (
  person_id TEXT NOT NULL,
  key TEXT NOT NULL,
  platform TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  PRIMARY KEY (person_id, key, platform, conversation_id),
  FOREIGN KEY (person_id, key) REFERENCES identity_facts(person_id, key) ON DELETE CASCADE
) WITHOUT ROWID, STRICT;
CREATE INDEX identity_fact_scope ON identity_fact_scopes (person_id, platform, conversation_id);
PRAGMA user_version = 2;
`;

const SCHEMA_V3 = `
CREATE TABLE personal_wechat_cursors (
  chat_id TEXT PRIMARY KEY,
  generation TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  tail TEXT NOT NULL
) WITHOUT ROWID, STRICT;
PRAGMA user_version = 3;
`;

const SCHEMA_V5 = `
ALTER TABLE sessions ADD COLUMN last_activity_at TEXT;
ALTER TABLE sessions ADD COLUMN derived_at TEXT;
ALTER TABLE sessions ADD COLUMN idle_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN idle_after INTEGER NOT NULL DEFAULT 0;
UPDATE sessions SET last_activity_at=COALESCE(
  (SELECT MAX(e.recorded_at) FROM session_turns st JOIN episodes e ON e.id=st.episode_id WHERE st.session_id=sessions.id),
  opened_at), derived_at=sealed_at;
CREATE INDEX sessions_idle_candidates ON sessions(last_activity_at, idle_after) WHERE sealed_at IS NULL;
CREATE INDEX sessions_unprocessed_scope ON sessions(platform, conversation_id, id) WHERE derived_at IS NULL;
PRAGMA user_version = 5;
`;

const NO_ACTIVE_DELIVERIES = `NOT EXISTS (SELECT 1 FROM deliveries pending
  WHERE pending.platform=s.platform AND pending.conversation_id=s.conversation_id
    AND pending.stage IN ('queued','planning','ready','sending'))`;
const PROMPT_EPISODE = "e.sensitivity = 'normal' AND e.forgotten = 0";
const DELIVERED = "(d.stage = 'sent' OR (d.stage = 'skipped' AND d.reason_code = 'IMPORTED'))";
// Read via BLOB for Node 24 releases whose SQLite TEXT conversion stops at U+0000.
const RAW_TEXT = 'CAST(e.text AS BLOB) AS original_bytes';
const EPISODE_COLUMNS = `e.*, ${RAW_TEXT}, CASE WHEN ${DELIVERED} AND r.sensitivity = 'normal'
                                     THEN r.reply_json END AS visible_reply,
                           COALESCE(u.recall_count, 0) AS recall_count`;
const EPISODE_JOINS = `JOIN deliveries d ON d.episode_id = e.id
                       LEFT JOIN replies r ON r.episode_id = e.id
                       LEFT JOIN episode_usage u ON u.episode_id = e.id`;
const STAGES = ['queued', 'planning', 'ready', 'sending', 'sent', 'failed', 'ambiguous', 'skipped'];
const originalText = row => Buffer.from(row.original_bytes).toString('utf8');

function parseEvent(row) {
  const { sensitivity: _sensitivity, forgotten: _forgotten, ...metadata } = JSON.parse(row.metadata_json);
  return {
    ...metadata,
    platform: row.platform,
    id: row.external_id,
    conversationId: row.conversation_id,
    actorId: row.actor_id,
    occurredAt: row.occurred_at,
    text: originalText(row),
    media: JSON.parse(row.media_json),
    ...(row.sensitivity === 'sensitive' ? { sensitivity: 'sensitive' } : {}),
    ...(row.forgotten ? { forgotten: true } : {}),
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

function validatePersonId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(value)) {
    throw new TypeError('Invalid person alias');
  }
  return value;
}

function exactScopes(scopes) {
  if (!Array.isArray(scopes) || !scopes.length || scopes.length > 25) {
    throw new TypeError('Expected 1 to 25 explicit conversation scopes');
  }
  return [...new Set(scopes.map(item => JSON.stringify(scope(item?.platform, item?.conversationId))))].map(value => JSON.parse(value));
}

function factSensitivity(key, value, sensitivity) {
  identifier(key, 'fact key');
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 16_000) throw new TypeError('Invalid fact value');
  return classifySensitivity(key + ' ' + value, sensitivity);
}

export class Store {
  constructor(filename, { now = Date.now } = {}) {
    this.db = new DatabaseSync(filename);
    this.now = now;
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF;');
      this.transaction(() => {
        const { user_version: version } = this.db.prepare('PRAGMA user_version').get();
        if (version > 5) throw new Error('Unsupported database schema version');
        if (version === 0) this.db.exec(SCHEMA);
        if (version < 2) {
          this.db.exec(SCHEMA_V2);
          if (version === 1) this.upgradePrivacy();
        }
        if (version < 3) this.db.exec(SCHEMA_V3);
        if (version < 4) this.db.exec(derivedSchema);
        if (version < 5) this.db.exec(SCHEMA_V5);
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

  upgradePrivacy() {
    const markEvent = this.db.prepare("UPDATE episodes SET sensitivity = 'sensitive' WHERE id = ?");
    const markReply = this.db.prepare("UPDATE replies SET sensitivity = 'sensitive' WHERE episode_id = ?");
    const chunks = this.db.prepare(`
      SELECT e.id, ${RAW_TEXT}, e.metadata_json, r.reply_json FROM episodes e
      LEFT JOIN replies r ON r.episode_id = e.id WHERE e.id > ? ORDER BY e.id LIMIT 32
    `);
    let last = 0;
    while (true) {
      const rows = chunks.all(last);
      if (!rows.length) break;
      for (const row of rows) {
        const tag = JSON.parse(row.metadata_json).sensitivity;
        const secretText = classifySensitivity(originalText(row), tag === 'sensitive' ? tag : undefined) === 'sensitive';
        const reply = row.reply_json && JSON.parse(row.reply_json);
        const secretReply = reply && classifySensitivity(reply.text, reply.sensitivity === 'sensitive' ? reply.sensitivity : undefined) === 'sensitive';
        if (secretText) markEvent.run(row.id);
        if (secretReply) markReply.run(row.id);
        if (secretText || secretReply) this.reindexEpisode(row.id);
        last = row.id;
      }
    }
    const markFact = this.db.prepare("UPDATE facts SET sensitivity = 'sensitive' WHERE platform = ? AND conversation_id = ? AND key = ?");
    for (const fact of this.db.prepare('SELECT platform, conversation_id, key, value FROM facts').iterate()) {
      if (factSensitivity(fact.key, fact.value) === 'sensitive') markFact.run(fact.platform, fact.conversation_id, fact.key);
    }
  }

  ingest(event, { historical = false, observe = false, reply = null } = {}) {
    const { platform, id, conversationId, actorId, occurredAt, text, media = [], sensitivity, ...metadata } = event;
    scope(platform, conversationId);
    identifier(id, 'event id');
    identifier(actorId, 'actor id');
    if (typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt))) throw new TypeError('Invalid event time');
    if (typeof text !== 'string' || Buffer.byteLength(text) > 1_000_000 || !Array.isArray(media)) {
      throw new TypeError('Invalid event content');
    }
    if ((reply !== null && !historical) || (historical && observe)) throw new TypeError('Invalid episode ingress mode');
    const mediaJson = asJson(media, 250_000, 'event media');
    const metadataJson = asJson(metadata, 100_000, 'event metadata');
    const replyJson = reply === null ? null : serializeReply(reply);
    const eventSensitivity = classifySensitivity(text, sensitivity);
    const replySensitivity = reply === null ? null : classifySensitivity(reply.text, reply.sensitivity);
    const skipReason = historical ? 'IMPORTED' : observe ? 'OBSERVED' : eventSensitivity === 'sensitive' ? 'SENSITIVE_INPUT' : null;
    return this.transaction(() => {
      const inserted = this.db.prepare(`
        INSERT INTO episodes (platform, external_id, conversation_id, actor_id, occurred_at, recorded_at, text, media_json, metadata_json, sensitivity)
        VALUES (?, ?, ?, ?, ?, ?, CAST(? AS TEXT), ?, ?, ?) ON CONFLICT (platform, conversation_id, external_id) DO NOTHING
        RETURNING id
      `).get(platform, id, conversationId, actorId, new Date(occurredAt).toISOString(), this.nowIso(),
        Buffer.from(text, 'utf8'), mediaJson, metadataJson, eventSensitivity);
      if (!inserted) {
        const previous = this.db.prepare('SELECT id FROM episodes WHERE platform = ? AND conversation_id = ? AND external_id = ?')
          .get(platform, conversationId, id);
        return { episodeId: previous.id, accepted: false };
      }
      this.db.prepare('INSERT INTO deliveries (episode_id, platform, conversation_id, stage, available_at, reason_code) VALUES (?, ?, ?, ?, ?, ?)')
        .run(inserted.id, platform, conversationId, skipReason ? 'skipped' : 'queued', this.now(), skipReason);
      if (replyJson) {
        this.db.prepare('INSERT INTO replies (episode_id, reply_json, sensitivity) VALUES (?, ?, ?)')
          .run(inserted.id, replyJson, replySensitivity);
      }
      if (eventSensitivity === 'normal') {
        this.indexEpisode(inserted.id, platform, conversationId, replySensitivity === 'normal' ? text + '\n' + reply.text : text);
      }
      return { episodeId: inserted.id, accepted: true };
    });
  }

  indexEpisode(episodeId, platform, conversationId, text) {
    const { keywords, features } = indexText(text);
    if (keywords.length) this.db.prepare('INSERT INTO episode_keywords (rowid, search_text) VALUES (?, ?)').run(episodeId, keywords.join(' '));
    const feature = this.db.prepare('INSERT INTO episode_vectors (platform, conversation_id, bucket, episode_id, weight) VALUES (?, ?, ?, ?, ?)');
    for (const [bucket, weight] of features) feature.run(platform, conversationId, bucket, episodeId, weight);
  }

  reindexEpisode(episodeId) {
    const row = this.db.prepare(`
      SELECT e.platform, e.conversation_id, ${RAW_TEXT}, CASE WHEN ${DELIVERED} AND r.sensitivity = 'normal'
             THEN r.reply_json END AS visible_reply, ${PROMPT_EPISODE} AS eligible
      FROM episodes e JOIN deliveries d ON d.episode_id = e.id
      LEFT JOIN replies r ON r.episode_id = e.id WHERE e.id = ?
    `).get(episodeId);
    this.db.prepare('DELETE FROM episode_keywords WHERE rowid = ?').run(episodeId);
    this.db.prepare('DELETE FROM episode_vectors WHERE episode_id = ?').run(episodeId);
    if (row?.eligible) {
      const replyText = row.visible_reply ? JSON.parse(row.visible_reply).text : '';
      const text = originalText(row);
      this.indexEpisode(episodeId, row.platform, row.conversation_id, replyText ? text + '\n' + replyText : text);
    }
  }

  finishTurn(episodeId) {
    // An operator may retry an older terminal failure after its window has closed.
    // Preserve the reply in memory while leaving a sealed window unchanged.
    const inserted = this.db.prepare(`
      INSERT INTO session_turns (session_id, episode_id)
      SELECT s.id, d.episode_id FROM deliveries d JOIN sessions s ON s.id = d.session_id
      WHERE d.episode_id = ? AND s.sealed_at IS NULL
    `).run(episodeId);
    if (inserted.changes) this.db.prepare(`
      UPDATE sessions SET last_activity_at=?, idle_failures=0, idle_after=0
      WHERE id=(SELECT session_id FROM session_turns WHERE episode_id=?)
    `).run(this.nowIso(), episodeId);
    this.reindexEpisode(episodeId);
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
      this.db.prepare(`UPDATE deliveries SET stage='skipped', review='rejected', reason_code='REVIEW_EXPIRED'
        WHERE review='pending' AND stage='ready' AND EXISTS (
          SELECT 1 FROM episodes WHERE id=deliveries.episode_id AND occurred_at < ?
        )`).run(new Date(this.now() - 24 * 60 * 60_000).toISOString());
      const next = this.db.prepare(`
        SELECT e.*, ${RAW_TEXT}, d.stage, d.attempts, d.send_attempts, r.reply_json, r.sensitivity AS reply_sensitivity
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
        reply: next.reply_json ? {
          ...JSON.parse(next.reply_json),
          ...(next.reply_sensitivity === 'sensitive' ? { sensitivity: 'sensitive' } : {}),
        } : null,
        attempts,
        sendAttempts,
        stage,
      };
    });
  }

  prepare(episodeId, reply, sessionId = null, { requiresReview = false } = {}) {
    const replyJson = serializeReply(reply);
    const sensitivity = classifySensitivity(reply.text, reply.sensitivity);
    return this.transaction(() => {
      const transitioned = this.db.prepare(`
        UPDATE deliveries SET stage = 'ready', session_id = ?, available_at = ?, reason_code = NULL, review = ?
        WHERE episode_id = ? AND stage = 'planning'
      `).run(sessionId, requiresReview ? Number.MAX_SAFE_INTEGER : this.now(),
        requiresReview ? 'pending' : null, episodeId).changes;
      if (!transitioned) return false;
      if (sessionId !== null) {
        const assigned = this.db.prepare(`
          SELECT 1 FROM sessions s JOIN deliveries d ON d.session_id = s.id
          WHERE d.episode_id = ? AND s.platform = d.platform AND s.conversation_id = d.conversation_id AND s.sealed_at IS NULL
        `).get(episodeId);
        if (!assigned) throw new Error('Session is unavailable for this episode');
        this.db.prepare('UPDATE sessions SET last_activity_at=?, idle_failures=0, idle_after=0 WHERE id=?')
          .run(this.nowIso(), sessionId);
      }
      this.db.prepare('INSERT INTO replies (episode_id, reply_json, sensitivity) VALUES (?, ?, ?)').run(episodeId, replyJson, sensitivity);
      return true;
    });
  }

  pendingReviews() {
    return this.db.prepare(`SELECT d.episode_id AS episodeId, e.platform FROM deliveries d JOIN episodes e ON e.id=d.episode_id
      WHERE d.review='pending' AND d.stage='ready' ORDER BY d.episode_id LIMIT 30`).all();
  }

  reviewReply(episodeId, approve) {
    return Boolean(this.db.prepare(`UPDATE deliveries SET review=?, stage=?, available_at=?
      WHERE episode_id=? AND review='pending' AND stage='ready'`)
      .run(approve ? 'approved' : 'rejected', approve ? 'ready' : 'skipped', this.now(), episodeId).changes);
  }

  recordRejectedDraft(episodeId, reply, reasonCode) {
    const replyJson = serializeReply(reply);
    return this.transaction(() => {
      const changed = this.db.prepare("UPDATE deliveries SET stage = 'failed', reason_code = ? WHERE episode_id = ? AND stage = 'planning'")
        .run(reason(reasonCode), episodeId).changes;
      if (changed) {
        this.db.prepare("INSERT INTO replies (episode_id, reply_json, sensitivity) VALUES (?, ?, 'sensitive')")
          .run(episodeId, replyJson);
      }
      return Boolean(changed);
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
          AND NOT EXISTS (SELECT 1 FROM replies WHERE episode_id = deliveries.episode_id AND sensitivity = 'sensitive')
          AND EXISTS (SELECT 1 FROM episodes e WHERE e.id = deliveries.episode_id AND ${PROMPT_EPISODE})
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

  promptEligible(episodeId) {
    return Boolean(this.db.prepare(`SELECT 1 FROM episodes e WHERE e.id = ? AND ${PROMPT_EPISODE}`).get(episodeId));
  }

  sentDelivery(episodeId) {
    const row = this.db.prepare(`
      SELECT e.*, ${RAW_TEXT}, d.receipt FROM episodes e JOIN deliveries d ON d.episode_id = e.id
      WHERE e.id = ? AND d.stage = 'sent' AND length(d.receipt) > 0
    `).get(episodeId);
    return row ? { event: parseEvent(row), receipt: row.receipt } : null;
  }

  *mediaEvents() {
    const rows = this.db.prepare(`
      SELECT platform, external_id, conversation_id, occurred_at, recorded_at, media_json
      FROM episodes WHERE media_json <> '[]' ORDER BY id
    `).iterate();
    for (const row of rows) {
      const media = JSON.parse(row.media_json).filter(item => /^[a-f0-9]{64}$/.test(item?.id ?? '') &&
        typeof item?.mime === 'string' && Number.isSafeInteger(item?.size) && item.size > 0);
      if (media.length) yield {
        platform: row.platform, id: row.external_id, conversationId: row.conversation_id,
        occurredAt: row.occurred_at, recordedAt: row.recorded_at, media,
      };
    }
  }

  getPersonalWeChatCursor(id) {
    const row = this.db.prepare('SELECT generation, sequence, tail FROM personal_wechat_cursors WHERE chat_id = ?')
      .get(identifier(id, 'chat alias'));
    return row ? { generation: row.generation, sequence: row.sequence, tail: JSON.parse(row.tail) } : null;
  }

  savePersonalWeChatCursors(cursors) {
    this.transaction(() => {
      const write = this.db.prepare(`
        INSERT INTO personal_wechat_cursors (chat_id, generation, sequence, tail) VALUES (?, ?, ?, ?)
        ON CONFLICT (chat_id) DO UPDATE SET generation = excluded.generation, sequence = excluded.sequence, tail = excluded.tail
      `);
      for (const { id, generation, sequence, tail } of cursors) {
        write.run(identifier(id, 'chat alias'), identifier(generation, 'cursor generation'), sequence, asJson(tail, 12_000, 'cursor tail'));
      }
    });
  }

  resetPersonalWeChatCursor(id) {
    return Boolean(this.db.prepare('DELETE FROM personal_wechat_cursors WHERE chat_id = ?')
      .run(identifier(id, 'chat alias')).changes);
  }

  setForget(episodeId, hidden) {
    if (typeof hidden !== 'boolean') throw new TypeError('Expected forget state');
    return this.transaction(() => {
      const changed = this.db.prepare('UPDATE episodes SET forgotten = ? WHERE id = ?').run(Number(hidden), episodeId).changes;
      if (changed) this.reindexEpisode(episodeId);
      return Boolean(changed);
    });
  }

  setSensitivity({ episodeId, sensitivity, part = 'event' }) {
    if (!['normal', 'sensitive', 'public'].includes(sensitivity) || !['event', 'reply'].includes(part)) {
      throw new TypeError('Invalid sensitivity change');
    }
    return this.transaction(() => {
      const eventPart = part === 'event';
      const row = eventPart ? this.db.prepare(`SELECT ${RAW_TEXT} FROM episodes e WHERE e.id = ?`).get(episodeId)
        : this.db.prepare('SELECT reply_json FROM replies WHERE episode_id = ?').get(episodeId);
      if (!row) return false;
      const text = eventPart ? originalText(row) : JSON.parse(row.reply_json).text;
      const classified = classifySensitivity(text, sensitivity);
      if (eventPart) this.db.prepare('UPDATE episodes SET sensitivity = ? WHERE id = ?').run(classified, episodeId);
      else this.db.prepare('UPDATE replies SET sensitivity = ? WHERE episode_id = ?').run(classified, episodeId);
      this.reindexEpisode(episodeId);
      return classified;
    });
  }

  getDraft(episodeId, { platform, conversationId }) {
    const row = this.db.prepare(`
      SELECT d.stage, d.reason_code, r.reply_json, r.sensitivity, e.forgotten, e.sensitivity AS event_sensitivity
      FROM replies r JOIN episodes e ON e.id = r.episode_id JOIN deliveries d ON d.episode_id = e.id
      WHERE e.id = ? AND e.platform = ? AND e.conversation_id = ?
    `).get(episodeId, ...scope(platform, conversationId));
    if (!row) return null;
    const state = row.stage === 'skipped' && row.reason_code === 'IMPORTED' ? 'imported'
      : ['ready', 'sending'].includes(row.stage) ? 'draft' : row.stage;
    const withheld = row.forgotten === 1 || row.sensitivity === 'sensitive' || row.event_sensitivity === 'sensitive';
    return {
      episodeId, state, deliveryStage: row.stage, reasonCode: row.reason_code,
      ...(withheld ? { withheld: true } : { text: JSON.parse(row.reply_json).text }),
    };
  }

  linkActor({ personId, platform, actorId }) {
    const alias = validatePersonId(personId);
    const [provider, account] = scope(platform, actorId);
    return this.transaction(() => {
      const existing = this.getActorIdentity({ platform: provider, actorId: account });
      if (existing === alias) return false;
      if (existing) {
        const error = new Error('Unlink the existing identity before assigning another');
        error.code = 'ACTOR_ALREADY_LINKED';
        throw error;
      }
      const now = this.nowIso();
      this.db.prepare('INSERT OR IGNORE INTO identities (id, created_at) VALUES (?, ?)').run(alias, now);
      this.db.prepare('INSERT INTO actors (platform, actor_id, person_id, linked_at) VALUES (?, ?, ?, ?)').run(provider, account, alias, now);
      return true;
    });
  }

  unlinkActor({ personId, platform, actorId }) {
    return Boolean(this.db.prepare('DELETE FROM actors WHERE platform = ? AND actor_id = ? AND person_id = ?')
      .run(...scope(platform, actorId), validatePersonId(personId)).changes);
  }

  getActorIdentity({ platform, actorId }) {
    return this.db.prepare('SELECT person_id FROM actors WHERE platform = ? AND actor_id = ?')
      .get(...scope(platform, actorId))?.person_id ?? null;
  }

  operatorRecall({ scopes, personId, day, limit = 20 }) {
    const granted = exactScopes(scopes);
    const alias = personId === undefined ? null : validatePersonId(personId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new TypeError('Invalid recall limit');
    let start = null;
    let end = null;
    if (day !== undefined) {
      const timestamp = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day + 'T00:00:00.000Z') : NaN;
      if (!Number.isFinite(timestamp) || !new Date(timestamp).toISOString().startsWith(day)) throw new TypeError('Invalid UTC day');
      start = new Date(timestamp).toISOString();
      end = new Date(timestamp + 86_400_000).toISOString();
    }
    const rows = this.db.prepare(`
      SELECT e.id, e.occurred_at FROM episodes e
      LEFT JOIN actors a ON a.platform = e.platform AND a.actor_id = e.actor_id
      WHERE e.platform = ? AND e.conversation_id = ? AND ${PROMPT_EPISODE}
        AND (? IS NULL OR a.person_id = ?)
        AND (? IS NULL OR e.occurred_at >= ?) AND (? IS NULL OR e.occurred_at < ?)
      ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?
    `);
    const selected = granted.flatMap(([platform, conversationId]) => rows.all(platform, conversationId, alias, alias, start, start, end, end, limit))
      .sort((left, right) => right.occurred_at.localeCompare(left.occurred_at) || right.id - left.id)
      .slice(0, limit);
    const load = this.db.prepare(`
      SELECT e.id, e.platform, e.occurred_at, ${RAW_TEXT}, CASE WHEN ${DELIVERED} AND r.sensitivity = 'normal'
        THEN r.reply_json END AS visible_reply
      FROM episodes e JOIN deliveries d ON d.episode_id = e.id
      LEFT JOIN replies r ON r.episode_id = e.id WHERE e.id = ? AND ${PROMPT_EPISODE}
    `);
    return selected.flatMap(({ id }) => {
      const row = load.get(id);
      return row ? [{ episodeId: row.id, platform: row.platform, occurredAt: row.occurred_at,
        text: originalText(row), reply: row.visible_reply ? JSON.parse(row.visible_reply).text : null }] : [];
    });
  }

  putPersonFact({ personId, key, value, scopes, sensitivity }) {
    const alias = validatePersonId(personId);
    const visibility = factSensitivity(key, value, sensitivity);
    const granted = exactScopes(scopes);
    return this.transaction(() => {
      this.db.prepare(`
        INSERT INTO identity_facts (person_id, key, value, sensitivity, modified_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (person_id, key) DO UPDATE SET value = excluded.value, sensitivity = excluded.sensitivity, modified_at = excluded.modified_at
      `).run(alias, key, value, visibility, this.nowIso());
      this.db.prepare('DELETE FROM identity_fact_scopes WHERE person_id = ? AND key = ?').run(alias, key);
      const grant = this.db.prepare('INSERT INTO identity_fact_scopes (person_id, key, platform, conversation_id) VALUES (?, ?, ?, ?)');
      for (const [platform, conversationId] of granted) grant.run(alias, key, platform, conversationId);
      return visibility;
    });
  }

  removePersonFact({ personId, key }) {
    return Boolean(this.db.prepare('DELETE FROM identity_facts WHERE person_id = ? AND key = ?')
      .run(validatePersonId(personId), identifier(key, 'fact key')).changes);
  }

  putFact({ platform, conversationId, key, value, global = false, sensitivity }) {
    if (global && (platform !== undefined || conversationId !== undefined)) throw new TypeError('Global fact cannot include a conversation');
    const [factPlatform, factConversation] = global ? ['', ''] : scope(platform, conversationId);
    const visibility = factSensitivity(key, value, sensitivity);
    this.db.prepare(`
      INSERT INTO facts (platform, conversation_id, key, value, modified_at, sensitivity)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (platform, conversation_id, key) DO UPDATE SET value = excluded.value, modified_at = excluded.modified_at, sensitivity = excluded.sensitivity
    `).run(factPlatform, factConversation, key, value, this.nowIso(), visibility);
    return visibility;
  }

  getFacts(event, limit) {
    if (!limit) return [];
    const personFacts = this.db.prepare(`
      SELECT f.key, f.value FROM actors a
      JOIN identity_fact_scopes required ON required.person_id = a.person_id
      JOIN identity_facts f ON f.person_id = required.person_id AND f.key = required.key
      WHERE a.platform = ? AND a.actor_id = ? AND required.platform = ?
        AND required.conversation_id = ? AND f.sensitivity = 'normal'
      ORDER BY f.modified_at DESC, f.key LIMIT ?
    `).all(event.platform, event.actorId, event.platform, event.conversationId, limit)
      .map(({ key, value }) => ({ key, value, global: false }));
    if (personFacts.length === limit) return personFacts;
    const facts = this.db.prepare(`
      SELECT key, value, platform = '' AS global
      FROM facts WHERE ((platform = ? AND conversation_id = ?) OR platform = '') AND sensitivity = 'normal'
      ORDER BY (platform <> '') DESC, modified_at DESC, key LIMIT ?
    `).all(event.platform, event.conversationId, limit - personFacts.length)
      .map(({ key, value, global }) => ({ key, value, global: Boolean(global) }));
    return [...personFacts, ...facts];
  }

  recentEpisodes(event, beforeId, limit) {
    return this.db.prepare(`
      SELECT ${EPISODE_COLUMNS} FROM episodes e ${EPISODE_JOINS}
      WHERE e.platform = ? AND e.conversation_id = ? AND e.id < ? AND ${PROMPT_EPISODE}
      ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?
    `).all(event.platform, event.conversationId, beforeIdOrMaximum(beforeId), limit).reverse().map(mapEpisode);
  }

  findKeyword(event, query, beforeId, limit) {
    if (!query) return [];
    return this.db.prepare(`
      SELECT e.id FROM episode_keywords
      JOIN episodes e ON e.id = episode_keywords.rowid
      WHERE episode_keywords MATCH ? AND e.platform = ? AND e.conversation_id = ? AND e.id < ?
        AND ${PROMPT_EPISODE}
      ORDER BY rank, e.id DESC LIMIT ?
    `).all(query, event.platform, event.conversationId, beforeIdOrMaximum(beforeId), limit).map(row => row.id);
  }

  findVector(event, features, beforeId, limit) {
    if (!features.length) return [];
    return this.db.prepare(`
      SELECT p.episode_id AS id FROM json_each(?) AS term
      JOIN episode_vectors p ON p.bucket = json_extract(term.value, '$[0]')
      JOIN episodes e ON e.id = p.episode_id
      WHERE p.platform = ? AND p.conversation_id = ? AND p.episode_id < ? AND ${PROMPT_EPISODE}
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
        AND ${PROMPT_EPISODE}
    `).all(event.platform, event.conversationId, JSON.stringify(ids)).map(mapEpisode);
  }

  quotedEpisode(event) {
    if (typeof event.replyTo !== 'string') return null;
    const row = this.db.prepare(`SELECT ${EPISODE_COLUMNS} FROM episodes e ${EPISODE_JOINS}
      WHERE e.platform=? AND e.conversation_id=? AND (e.external_id=? OR d.receipt=?)
      AND ${PROMPT_EPISODE} ORDER BY e.id DESC LIMIT 1`)
      .get(event.platform, event.conversationId, event.replyTo, event.replyTo);
    return row ? mapEpisode(row) : null;
  }

  quotedBotMessage(event) {
    if (typeof event.replyTo !== 'string') return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM deliveries WHERE platform=? AND conversation_id=?
      AND stage='sent' AND receipt=? LIMIT 1`).get(event.platform, event.conversationId, event.replyTo));
  }

  getEpisodeRankDetails(event, ids) {
    if (!ids.length) return [];
    return this.db.prepare(`
      SELECT e.id AS episodeId, e.occurred_at AS occurredAt, COALESCE(u.recall_count, 0) AS recallCount,
        (e.actor_id = ? OR coalesce(a.person_id = ?, 0)) AS sameActor
      FROM episodes e LEFT JOIN episode_usage u ON u.episode_id = e.id
      LEFT JOIN actors a ON a.platform = e.platform AND a.actor_id = e.actor_id
      WHERE e.platform = ? AND e.conversation_id = ? AND e.id IN (SELECT value FROM json_each(?))
        AND ${PROMPT_EPISODE}
    `).all(event.actorId, this.getActorIdentity(event), event.platform, event.conversationId, JSON.stringify(ids));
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
      return this.db.prepare(`INSERT INTO sessions (platform, conversation_id, opened_at, last_activity_at)
        VALUES (?, ?, ?, ?) RETURNING id`).get(event.platform, event.conversationId, now, now).id;
    });
  }

  derivedFor(event) {
    return recallDerived(this.db, event);
  }

  idleWindow(idleMs, platforms) {
    if (!platforms.length) return null;
    const row = this.db.prepare(`
      SELECT s.id AS sessionId, s.platform, s.conversation_id AS conversationId, s.last_activity_at AS activity,
        s.idle_failures AS failures
      FROM sessions s WHERE s.sealed_at IS NULL AND s.last_activity_at<=? AND s.idle_after<=? AND s.idle_failures<3
        AND s.platform IN (SELECT value FROM json_each(?)) AND ${NO_ACTIVE_DELIVERIES}
      ORDER BY s.last_activity_at, s.id LIMIT 1
    `).get(new Date(this.now() - idleMs).toISOString(), this.now(), JSON.stringify(platforms));
    return row ?? null;
  }

  idleTurns({ platform, conversationId }) {
    return this.db.prepare(`
      SELECT ${EPISODE_COLUMNS} FROM session_turns st JOIN sessions s ON s.id=st.session_id
      JOIN episodes e ON e.id=st.episode_id ${EPISODE_JOINS}
      WHERE s.platform=? AND s.conversation_id=? AND s.derived_at IS NULL
        AND d.stage='sent' AND ${PROMPT_EPISODE}
      ORDER BY st.id DESC LIMIT 48
    `).all(platform, conversationId).map(mapEpisode);
  }

  idleMemoryCandidates(window) {
    return derivedCandidates(this.db, window);
  }

  finishIdle(window, rows, threshold) {
    return this.transaction(() => {
      const active = this.db.prepare(`
        SELECT 1 FROM sessions s WHERE s.id=? AND s.sealed_at IS NULL AND s.last_activity_at=?
          AND ${NO_ACTIVE_DELIVERIES}
      `).get(window.sessionId, window.activity);
      if (!active) return false;
      const now = this.nowIso();
      if (rows.length) saveDerived(this.db, window, rows, threshold, now);
      this.db.prepare('UPDATE sessions SET sealed_at=? WHERE id=?').run(now, window.sessionId);
      this.db.prepare('UPDATE sessions SET derived_at=? WHERE platform=? AND conversation_id=? AND derived_at IS NULL')
        .run(now, window.platform, window.conversationId);
      return true;
    });
  }

  postponeIdle(window, delayMs, failed = false) {
    this.db.prepare(`UPDATE sessions SET idle_after=?, idle_failures=idle_failures+?
      WHERE id=? AND sealed_at IS NULL AND last_activity_at=?`)
      .run(this.now() + delayMs, Number(failed), window.sessionId, window.activity);
  }

  sessionTurns(event, sessionId) {
    return this.db.prepare(`
      SELECT ${EPISODE_COLUMNS} FROM session_turns st
      JOIN episodes e ON e.id = st.episode_id ${EPISODE_JOINS}
      WHERE st.session_id = ? AND e.platform = ? AND e.conversation_id = ? AND d.stage = 'sent'
        AND ${PROMPT_EPISODE}
      ORDER BY st.id
    `).all(sessionId, event.platform, event.conversationId).map(mapEpisode);
  }

  close() {
    this.db.close();
  }
}
