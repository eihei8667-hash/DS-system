import { closeSync, existsSync, lstatSync, openSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { operationError } from './errors.mjs';

const dayMs = 86_400_000;
const miB = 1024 * 1024;
const idPattern = /^[a-f0-9]{64}$/;
const temporaryPattern = /^\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/;
const emptyStatus = () => ({ files: 0, bytes: 0, references: 0, pendingFiles: 0, removedFiles: 0, removedBytes: 0, removedReferences: 0 });

function scoped(event) {
  return event && typeof event.platform === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(event.platform) &&
    typeof event.conversationId === 'string' && event.conversationId.length > 0 && event.conversationId.length <= 512 &&
    typeof event.id === 'string' && event.id.length > 0 && event.id.length <= 512 && Array.isArray(event.media);
}

function validId(id) {
  return typeof id === 'string' && idPattern.test(id);
}

function positive(value, max) {
  return Number.isSafeInteger(value) && value > 0 && value <= max;
}

function selectStatus(db) {
  if (!db) return emptyStatus();
  const media = db.prepare(`
    SELECT count(*) AS files, coalesce(sum(bytes),0) AS bytes,
      coalesce(sum(CASE WHEN pending_until>0 AND NOT EXISTS
        (SELECT 1 FROM media_refs WHERE media_id=media_files.id) THEN 1 ELSE 0 END),0) AS pendingFiles
    FROM media_files
  `).get();
  const refs = db.prepare('SELECT count(*) AS count FROM media_refs').get();
  const removed = db.prepare(`
    SELECT coalesce(sum(files),0) AS removedFiles, coalesce(sum(bytes),0) AS removedBytes,
      coalesce(sum(references_removed),0) AS removedReferences FROM media_removals
  `).get();
  return { ...media, references: refs.count, ...removed };
}

export function mediaStatus(filename) {
  if (!existsSync(filename)) return emptyStatus();
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=4000;');
    return selectStatus(db);
  } finally {
    db.close();
  }
}

export class MediaRetention {
  constructor(directory, { stateFile, maxBytes, retentionDays = 30, conversationBytes = 256 * miB,
    globalBytes = 2 * 1024 * miB, pendingBytes = 64 * miB, pendingMs = 120_000,
    now = Date.now, log = () => {} } = {}) {
    if (typeof stateFile !== 'string' || !positive(retentionDays, 730) ||
        !positive(globalBytes, 1000 * 1024 * miB) || !positive(conversationBytes, globalBytes) ||
        !positive(pendingBytes, 256 * miB) || !positive(pendingMs, 30 * 60_000)) {
      throw operationError('MEDIA_RETENTION_INVALID');
    }
    Object.assign(this, { directory, maxBytes, retentionDays, conversationBytes, globalBytes,
      pendingBytes: Math.min(pendingBytes, globalBytes), pendingMs, now, log });
    try { closeSync(openSync(stateFile, 'wx', 0o600)); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const info = lstatSync(stateFile);
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
      throw operationError('MEDIA_INDEX_PERMISSIONS');
    }
    const db = new DatabaseSync(stateFile);
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        PRAGMA busy_timeout=4000;
        PRAGMA foreign_keys=ON;
        PRAGMA trusted_schema=OFF;
        CREATE TABLE IF NOT EXISTS media_files (
          id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, stored_at INTEGER NOT NULL, pending_until INTEGER NOT NULL,
          removing_reason TEXT
        ) WITHOUT ROWID, STRICT;
        CREATE TABLE IF NOT EXISTS media_refs (
          platform TEXT NOT NULL, conversation_id TEXT NOT NULL, event_id TEXT NOT NULL,
          media_id TEXT NOT NULL REFERENCES media_files(id) ON DELETE CASCADE, attached_at INTEGER NOT NULL,
          PRIMARY KEY (platform, conversation_id, event_id, media_id)
        ) WITHOUT ROWID, STRICT;
        CREATE INDEX IF NOT EXISTS media_refs_file ON media_refs(media_id);
        CREATE INDEX IF NOT EXISTS media_refs_expiry ON media_refs(attached_at);
        CREATE TABLE IF NOT EXISTS media_removals (
          reason TEXT PRIMARY KEY, files INTEGER NOT NULL, bytes INTEGER NOT NULL, references_removed INTEGER NOT NULL
        ) WITHOUT ROWID, STRICT;
        CREATE TABLE IF NOT EXISTS media_meta (key TEXT PRIMARY KEY) WITHOUT ROWID, STRICT;
      `);
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
  }

  #transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #stat(name) {
    const info = lstatSync(join(this.directory, name), { throwIfNoEntry: false });
    if (!info?.isFile() || !positive(info.size, this.maxBytes) ||
        (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) return null;
    return info;
  }

  initialize(legacyEvents = []) {
    const now = this.now();
    const knownFiles = this.db.prepare('SELECT id FROM media_files').all();
    const actual = new Set();
    const disk = readdirSync(this.directory, { withFileTypes: true });
    const insert = this.db.prepare('INSERT OR IGNORE INTO media_files(id,bytes,stored_at,pending_until) VALUES(?,?,?,?)');
    for (const entry of disk) {
      if (!entry.isFile()) continue;
      if (temporaryPattern.test(entry.name)) {
        this.#unlink(entry.name);
        continue;
      }
      if (!validId(entry.name)) continue;
      const stat = this.#stat(entry.name);
      if (!stat) continue;
      actual.add(entry.name);
      const modified = Math.max(0, Math.min(now, Math.floor(stat.mtimeMs)));
      insert.run(entry.name, stat.size, modified, modified + this.pendingMs);
    }
    const missing = knownFiles.filter(file => !actual.has(file.id));
    if (missing.length) this.#transaction(() => {
      const remove = this.db.prepare('DELETE FROM media_files WHERE id=?');
      for (const { id } of missing) remove.run(id);
    });
    if (!this.db.prepare("SELECT 1 FROM media_meta WHERE key='legacy_imported'").get()) {
      this.#transaction(() => {
        for (const event of legacyEvents) {
          const age = Date.parse(event.recordedAt ?? event.occurredAt);
          if (Number.isSafeInteger(age) && age <= now && age > now - this.retentionDays * dayMs) {
            this.#retain(event, age);
          }
        }
        this.db.exec("INSERT INTO media_meta(key) VALUES ('legacy_imported')");
      });
    }
    return this.sweep();
  }

  #retain(event, at) {
    if (!scoped(event) || !event.media.length) return;
    const attach = this.db.prepare(`
      INSERT OR IGNORE INTO media_refs(platform,conversation_id,event_id,media_id,attached_at)
      SELECT ?,?,?,id,? FROM media_files WHERE id=? AND removing_reason IS NULL
    `);
    for (const item of event.media) {
      if (!validId(item?.id)) continue;
      if (attach.run(event.platform, event.conversationId, event.id, at, item.id).changes) {
        this.db.prepare('UPDATE media_files SET pending_until=0 WHERE id=?').run(item.id);
      }
    }
  }

  retain(event, protectedIds) {
    if (!scoped(event) || !event.media.length) return;
    const now = this.now();
    this.#transaction(() => this.#retain(event, now));
    if (this.#scopeBytes(event.platform, event.conversationId) > this.conversationBytes) {
      this.sweep({ protectedIds, scope: event });
    }
  }

  scopeAvailable(event) {
    if (!scoped(event) || !event.media.length) return [];
    const expiry = this.now() - this.retentionDays * dayMs;
    const visible = this.db.prepare(`
      SELECT 1 FROM media_refs JOIN media_files ON media_files.id=media_refs.media_id
      WHERE platform=? AND conversation_id=? AND event_id=? AND media_id=?
        AND attached_at>? AND removing_reason IS NULL
    `);
    return event.media.filter(item => validId(item?.id) &&
      visible.get(event.platform, event.conversationId, event.id, item.id, expiry));
  }

  admit(id, bytes, activeBytes, protectedIds) {
    const existing = this.db.prepare('SELECT removing_reason FROM media_files WHERE id=?').get(id);
    if (existing && existing.removing_reason === null) return;
    if (bytes > this.globalBytes || bytes > this.pendingBytes) throw operationError('MEDIA_QUOTA_FILE');
    const pending = this.db.prepare(`
      SELECT coalesce(sum(bytes),0) AS bytes FROM media_files
      WHERE pending_until>? AND NOT EXISTS(SELECT 1 FROM media_refs WHERE media_id=media_files.id)
    `).get(this.now()).bytes;
    if (pending + activeBytes + bytes > this.pendingBytes) throw operationError('MEDIA_QUOTA_PENDING', 'retryable');
    const reserved = activeBytes + bytes;
    if (existing || this.#physicalBytes() + reserved > this.globalBytes) {
      this.sweep({ reserveBytes: reserved, protectedIds, allScopes: false });
    }
    if (this.#physicalBytes() + reserved > this.globalBytes ||
        this.db.prepare('SELECT 1 FROM media_files WHERE id=? AND removing_reason IS NOT NULL').get(id)) {
      throw operationError('MEDIA_QUOTA_GLOBAL', 'retryable');
    }
  }

  addFile(id, bytes) {
    const now = this.now();
    this.db.prepare('INSERT OR IGNORE INTO media_files(id,bytes,stored_at,pending_until) VALUES(?,?,?,?)')
      .run(id, bytes, now, now + this.pendingMs);
  }

  canRead(id) {
    return validId(id) && Boolean(this.db.prepare('SELECT 1 FROM media_files WHERE id=? AND removing_reason IS NULL').get(id));
  }

  #physicalBytes() {
    return this.db.prepare('SELECT coalesce(sum(bytes),0) AS bytes FROM media_files').get().bytes;
  }

  #unlink(name) {
    try {
      unlinkSync(join(this.directory, name));
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return true;
      return false;
    }
  }

  #remember(summaries, reason, count) {
    const { files = 0, bytes = 0, references = 0 } = count;
    if (!files && !references) return;
    const prior = summaries.get(reason) ?? { files: 0, bytes: 0, references: 0 };
    prior.files += files;
    prior.bytes += bytes;
    prior.references += references;
    summaries.set(reason, prior);
  }

  #deleteFile(row, reason, protectedIds, summaries) {
    if (!validId(row.id) || protectedIds.has(row.id)) return false;
    this.db.prepare('UPDATE media_files SET removing_reason=? WHERE id=?').run(reason, row.id);
    if (!this.#unlink(row.id)) return false;
    const refs = this.db.prepare('SELECT count(*) AS count FROM media_refs WHERE media_id=?').get(row.id).count;
    this.db.prepare('DELETE FROM media_files WHERE id=?').run(row.id);
    this.#remember(summaries, reason, { files: 1, bytes: row.bytes, references: refs });
    return true;
  }

  #scopeBytes(platform, conversation) {
    return this.db.prepare(`
      SELECT coalesce(sum(bytes),0) AS bytes FROM media_files WHERE id IN
      (SELECT media_id FROM media_refs WHERE platform=? AND conversation_id=?)
    `).get(platform, conversation).bytes;
  }

  #enforceScope(platform, conversation, summaries) {
    let remaining = this.#scopeBytes(platform, conversation) - this.conversationBytes;
    if (remaining <= 0) return;
    const eligible = this.db.prepare(`
      SELECT media_id, bytes FROM media_refs JOIN media_files ON media_files.id=media_refs.media_id
      WHERE platform=? AND conversation_id=? GROUP BY media_id, bytes
      ORDER BY max(attached_at), count(*), media_id
    `).all(platform, conversation);
    const remove = this.db.prepare('DELETE FROM media_refs WHERE platform=? AND conversation_id=? AND media_id=?');
    for (const file of eligible) {
      const references = remove.run(platform, conversation, file.media_id).changes;
      this.#remember(summaries, 'conversation_quota', { references });
      remaining -= file.bytes;
      if (remaining <= 0) break;
    }
  }

  sweep({ reserveBytes = 0, protectedIds = new Set(), allScopes = true, scope } = {}) {
    const now = this.now();
    const summaries = new Map();
    const total = this.#transaction(() => {
      const expired = this.db.prepare('DELETE FROM media_refs WHERE attached_at<=?')
        .run(now - this.retentionDays * dayMs).changes;
      this.#remember(summaries, 'retention', { references: expired });
      if (scope) this.#enforceScope(scope.platform, scope.conversationId, summaries);
      else if (allScopes) {
        const scopes = this.db.prepare('SELECT DISTINCT platform, conversation_id FROM media_refs').all();
        for (const item of scopes) this.#enforceScope(item.platform, item.conversation_id, summaries);
      }
      const garbage = this.db.prepare(`
        SELECT id, bytes, removing_reason FROM media_files WHERE removing_reason IS NOT NULL OR
          (pending_until<=? AND NOT EXISTS(SELECT 1 FROM media_refs WHERE media_id=media_files.id))
      `).all(now);
      for (const row of garbage) this.#deleteFile(row, row.removing_reason ?? 'unreferenced', protectedIds, summaries);
      let bytes = this.#physicalBytes();
      if (bytes + reserveBytes > this.globalBytes) {
        const victims = this.db.prepare(`
          SELECT f.id,f.bytes FROM media_files f JOIN media_refs r ON r.media_id=f.id
          WHERE f.removing_reason IS NULL
          GROUP BY f.id,f.bytes ORDER BY count(*), max(r.attached_at), f.stored_at, f.id
        `).all();
        for (const row of victims) {
          if (this.#deleteFile(row, 'global_quota', protectedIds, summaries)) bytes -= row.bytes;
          if (bytes + reserveBytes <= this.globalBytes) break;
        }
      }
      const record = this.db.prepare(`
        INSERT INTO media_removals(reason,files,bytes,references_removed) VALUES(?,?,?,?)
        ON CONFLICT(reason) DO UPDATE SET files=files+excluded.files, bytes=bytes+excluded.bytes,
          references_removed=references_removed+excluded.references_removed
      `);
      for (const [reason, summary] of summaries) record.run(reason, summary.files, summary.bytes, summary.references);
      return bytes;
    });
    for (const [reason, summary] of summaries) this.log('media_evicted', { reason, ...summary });
    return total;
  }

  status() {
    return selectStatus(this.db);
  }

  close() {
    this.db.close();
  }
}
