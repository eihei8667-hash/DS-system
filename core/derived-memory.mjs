import { createHash } from 'node:crypto';
import { operationError } from './errors.mjs';
import { indexText } from './memory.mjs';
import { classifySensitivity } from './sensitivity.mjs';

export const derivedSchema = `
CREATE TABLE derived_memory (
  id INTEGER PRIMARY KEY, platform TEXT NOT NULL, conversation_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('fact','pending','topic')), key TEXT NOT NULL,
  title TEXT NOT NULL, value TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('open','closed')),
  first_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(platform, conversation_id, kind, key)
) STRICT;
CREATE TABLE derived_sources (
  memory_id INTEGER NOT NULL REFERENCES derived_memory(id), episode_id INTEGER NOT NULL REFERENCES episodes(id),
  PRIMARY KEY(memory_id,episode_id)
) WITHOUT ROWID, STRICT;
ALTER TABLE deliveries ADD COLUMN review TEXT CHECK(review IN ('pending','approved','rejected'));
CREATE INDEX deliveries_reviews ON deliveries(episode_id) WHERE review='pending' AND stage='ready';
PRAGMA user_version=4;
`;

const normalized = text => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
const fingerprint = text => createHash('sha256').update(normalized(text)).digest('hex');
const kinds = new Set(['fact', 'pending', 'topic']);
const eligible = `NOT EXISTS (
  SELECT 1 FROM derived_sources ds JOIN episodes e ON e.id=ds.episode_id
  LEFT JOIN replies r ON r.episode_id=e.id
  WHERE ds.memory_id=m.id AND (e.forgotten=1 OR e.sensitivity='sensitive' OR r.sensitivity='sensitive')
)`;

function similar(left, right) {
  const a = new Map(indexText(left).features);
  return indexText(right).features.reduce((sum, [key, weight]) => sum + (a.get(key) ?? 0) * weight, 0);
}

export function derivedCandidates(db, { platform, conversationId }) {
  return db.prepare(`SELECT m.id, m.kind, m.title, m.value, m.state FROM derived_memory m
    WHERE m.platform=? AND m.conversation_id=? AND ${eligible}
    ORDER BY m.updated_at DESC, m.id DESC LIMIT 30`).all(platform, conversationId);
}

export function parseDerived(text, sourceIds, matchedCandidates = []) {
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { throw operationError('ROLLOVER_MEMORY_INVALID', 'retryable'); }
  if (!Array.isArray(parsed?.entries) || parsed.entries.length > 12) {
    throw operationError('ROLLOVER_MEMORY_INVALID', 'retryable');
  }
  const matches = new Map(matchedCandidates.map(item => [item.id, item.kind]));
  return parsed.entries.flatMap(row => {
    if (!kinds.has(row?.kind) || typeof row.title !== 'string' || !row.title.trim() || row.title.length > 90 ||
        typeof row.value !== 'string' || !row.value.trim() || row.value.length > 320 ||
        !Array.isArray(row.sources) || !row.sources.length || row.sources.length > 8 ||
        !row.sources.every(sourceId => Number.isSafeInteger(sourceId) && sourceIds.has(sourceId)) ||
        (row.state !== undefined && (row.kind !== 'pending' || !['open', 'closed'].includes(row.state)))) {
      throw operationError('ROLLOVER_MEMORY_INVALID', 'retryable');
    }
    if (classifySensitivity(row.title + '\n' + row.value) !== 'normal') return [];
    return [{ kind: row.kind, title: row.title, value: row.value, sources: [...new Set(row.sources)],
      state: row.state ?? 'open', ...(Number.isSafeInteger(row.match) && matches.get(row.match) === row.kind
        ? { match: row.match } : {}) }];
  });
}

export function saveDerived(db, event, rows, threshold, now) {
  const candidates = db.prepare(`SELECT m.id, m.key, m.title FROM derived_memory m
    WHERE platform=? AND conversation_id=? AND kind=? AND ${eligible} ORDER BY updated_at DESC LIMIT 120`);
  const existing = db.prepare(`SELECT m.id FROM derived_memory m WHERE platform=? AND conversation_id=?
    AND kind=? AND key=?`);
  const verifiedMatch = db.prepare(`SELECT m.key FROM derived_memory m WHERE platform=? AND conversation_id=?
    AND kind=? AND m.id=? AND ${eligible}`);
  const save = db.prepare(`INSERT INTO derived_memory(platform,conversation_id,kind,key,title,value,state,first_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(platform,conversation_id,kind,key) DO UPDATE SET
    title=excluded.title, value=excluded.value, state=excluded.state, updated_at=excluded.updated_at RETURNING id`);
  const source = db.prepare('INSERT OR IGNORE INTO derived_sources VALUES (?,?)');
  for (const row of rows) {
    let key = fingerprint(row.title);
    const scope = [event.platform, event.conversationId, row.kind];
    if (!existing.get(...scope, key)) {
      const matched = row.match === undefined ? null : verifiedMatch.get(...scope, row.match);
      if (matched) key = matched.key;
      else {
        const matches = candidates.all(...scope).map(item => ({ ...item, score: similar(row.title, item.title) }))
          .filter(item => item.score >= threshold).sort((a, b) => b.score - a.score);
        if (matches.length) key = matches[0].key;
      }
    }
    const { id } = save.get(...scope, key, row.title, row.value, row.state, now, now);
    for (const episodeId of row.sources) source.run(id, episodeId);
  }
}

export function recallDerived(db, event) {
  const rows = db.prepare(`SELECT m.kind, m.title, m.value FROM derived_memory m
    WHERE platform=? AND conversation_id=? AND state='open' AND ${eligible}
    ORDER BY m.updated_at DESC LIMIT 80`).all(event.platform, event.conversationId);
  const topics = rows.filter(row => row.kind !== 'pending')
    .map(row => ({ ...row, score: similar(event.text, row.title + ' ' + row.value) }))
    .filter(row => row.score > 0.08).sort((a, b) => b.score - a.score).slice(0, 5)
    .map(({ kind, title, value }) => ({ kind, title, value }));
  const pending = rows.filter(row => row.kind === 'pending').slice(0, 8).map(({ title, value }) => ({ title, value }));
  return { topics, pending };
}
