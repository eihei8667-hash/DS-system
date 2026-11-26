import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { operationError, safeCode } from './errors.mjs';

const dayMs = 86_400_000;
const idPattern = /^[a-z][a-z0-9_.-]{0,47}$/;
const stages = ['queued', 'running', 'succeeded', 'failed', 'ambiguous', 'skipped'];

const schema = `
  CREATE TABLE IF NOT EXISTS task_markers (
    task_id TEXT PRIMARY KEY, type TEXT NOT NULL, scheduled_at INTEGER NOT NULL
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE IF NOT EXISTS task_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL, type TEXT NOT NULL, scheduled_at INTEGER NOT NULL,
    payload TEXT NOT NULL, writes INTEGER NOT NULL CHECK (writes IN (0,1)),
    max_attempts INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    stage TEXT NOT NULL CHECK (stage IN ('queued', 'running', 'succeeded', 'failed', 'ambiguous', 'skipped')),
    available_at INTEGER NOT NULL, finished_at INTEGER, code TEXT,
    UNIQUE (task_id, scheduled_at)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS task_ready ON task_runs (task_id, stage, available_at, id);
  CREATE INDEX IF NOT EXISTS task_finished ON task_runs (finished_at);
  CREATE TABLE IF NOT EXISTS task_daily (
    day TEXT NOT NULL, task_id TEXT NOT NULL, attempts INTEGER NOT NULL,
    PRIMARY KEY (day, task_id)
  ) WITHOUT ROWID, STRICT;
`;

function boundedInteger(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function identifier(value) {
  return typeof value === 'string' && idPattern.test(value);
}

function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function counts(db) {
  const result = Object.fromEntries(stages.map(stage => [stage, 0]));
  if (db) for (const row of db.prepare('SELECT stage, count(*) AS count FROM task_runs GROUP BY stage').all()) {
    result[row.stage] = row.count;
  }
  return result;
}

function issues(db, limit = 25) {
  return db ? db.prepare(`
    SELECT id AS runId, type, stage, attempts, code FROM task_runs
    WHERE stage IN ('ambiguous','failed') ORDER BY id LIMIT ?
  `).all(limit).map(row => ({ ...row })) : [];
}

export function taskStatus(filename) {
  if (!existsSync(filename)) return { counts: counts(null), issues: [] };
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=4000;');
    return { counts: counts(db), issues: issues(db) };
  } finally {
    db.close();
  }
}

export function resolveTask(filename, runId, resolution, now = Date.now) {
  if (!boundedInteger(runId, 1, Number.MAX_SAFE_INTEGER) || !['succeeded', 'skip'].includes(resolution)) {
    throw operationError('TASK_RESOLUTION_INVALID');
  }
  if (!existsSync(filename)) return false;
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA busy_timeout=4000;');
    const stage = resolution === 'skip' ? 'skipped' : 'succeeded';
    return Boolean(db.prepare(`
      UPDATE task_runs SET stage=?, finished_at=?, code='OPERATOR_RECONCILED'
      WHERE id=? AND stage='ambiguous'
    `).run(stage, now(), runId).changes);
  } finally {
    db.close();
  }
}

export class TaskScheduler {
  #types = new Map();
  #specs = new Map();
  #running = null;
  #cleanedDay = '';

  constructor(filename, { timezone = 'UTC', now = Date.now, globalLimit = 100, log = () => {} } = {}) {
    if (typeof globalLimit !== 'function' && !boundedInteger(globalLimit, 0, 10_000)) {
      throw operationError('TASK_GLOBAL_LIMIT_INVALID');
    }
    this.dayFormat = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'
    });
    this.hourFormat = new Intl.DateTimeFormat('en', { timeZone: timezone, hourCycle: 'h23', hour: '2-digit' });
    Object.assign(this, { now, globalLimit, log });
    const db = new DatabaseSync(filename);
    try {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=4000; PRAGMA trusted_schema=OFF;');
      db.exec(schema);
      db.prepare(`
        UPDATE task_runs SET
          stage=CASE WHEN writes=1 THEN 'ambiguous' WHEN attempts>=max_attempts THEN 'failed' ELSE 'queued' END,
          finished_at=CASE WHEN writes=1 OR attempts>=max_attempts THEN ? ELSE NULL END,
          available_at=?, code=CASE WHEN writes=1 THEN 'TASK_WRITE_INTERRUPTED' ELSE 'TASK_READ_INTERRUPTED' END
        WHERE stage='running'
      `).run(now(), now());
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
  }

  register(type, { run, write = false, maxAttempts = 3, timeoutMs = 60_000 } = {}) {
    if (!identifier(type) || this.#types.has(type) || typeof run !== 'function' || typeof write !== 'boolean' ||
        !boundedInteger(maxAttempts, 1, 6) || !boundedInteger(timeoutMs, 1000, 10 * 60_000)) {
      throw operationError('TASK_TYPE_INVALID');
    }
    this.#types.set(type, { run, write, maxAttempts, timeoutMs });
    return this;
  }

  define({ id, type, intervalMs, dailyLimit, payload = {}, enabled = true, localHour = null } = {}) {
    const registered = this.#types.get(type);
    if (!identifier(id) || !registered || this.#specs.has(id) ||
        !boundedInteger(intervalMs, 1000, 30 * dayMs) || !boundedInteger(dailyLimit, 1, 1000) ||
        typeof enabled !== 'boolean' || (localHour !== null && !boundedInteger(localHour, 0, 23)) ||
        !payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw operationError('TASK_DEFINITION_INVALID');
    }
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized) > 24_000) throw operationError('TASK_PAYLOAD_TOO_LARGE');
    const prior = this.db.prepare('SELECT type FROM task_markers WHERE task_id=?').get(id);
    if (prior && prior.type !== type) throw operationError('TASK_ID_TYPE_CHANGED');
    this.#specs.set(id, { id, type, intervalMs, dailyLimit, enabled, localHour, serialized, ...registered });
    return this;
  }

  reconcile() {
    return transaction(this.db, () => {
      const available = this.db.prepare("SELECT id, task_id, type, writes, payload FROM task_runs WHERE stage='queued'").all();
      const retire = this.db.prepare(`
        UPDATE task_runs SET stage='skipped', finished_at=?, code='TASK_DEFINITION_DISABLED'
        WHERE id=? AND stage='queued'
      `);
      let retired = 0;
      for (const row of available) {
        const spec = this.#specs.get(row.task_id);
        if (!spec?.enabled || spec.type !== row.type || Number(spec.write) !== row.writes ||
            spec.serialized !== row.payload) {
          retired += retire.run(this.now(), row.id).changes;
        }
      }
      return retired;
    });
  }

  #enqueue(spec, now, hour) {
    if (spec.localHour !== null && spec.localHour !== hour) return;
    const slot = spec.localHour === null
      ? now - now % spec.intervalMs
      : this.#localHourSlot(now, hour, spec.intervalMs);
    transaction(this.db, () => {
      const previous = this.db.prepare('SELECT scheduled_at FROM task_markers WHERE task_id=?').get(spec.id);
      if (previous && previous.scheduled_at >= slot) return;
      const open = this.db.prepare(`
        SELECT 1 FROM task_runs WHERE task_id=? AND stage IN ('queued','running','ambiguous') LIMIT 1
      `).get(spec.id);
      if (open) return;
      this.db.prepare(`
        INSERT INTO task_runs(task_id,type,scheduled_at,payload,writes,max_attempts,stage,available_at)
        VALUES(?,?,?,?,?,?,'queued',?)
      `).run(spec.id, spec.type, slot, spec.serialized, Number(spec.write), spec.maxAttempts, now);
      this.db.prepare(`
        INSERT INTO task_markers(task_id,type,scheduled_at) VALUES(?,?,?)
        ON CONFLICT(task_id) DO UPDATE SET scheduled_at=excluded.scheduled_at
      `).run(spec.id, spec.type, slot);
    });
  }

  #localHourSlot(now, hour, intervalMs) {
    if (intervalMs < dayMs) return now - now % intervalMs;
    const localDay = this.dayFormat.format(now);
    // Fold repeated wall-clock hours into one calendar slot during daylight-saving transitions.
    const nominal = Date.parse(localDay + 'T00:00:00Z');
    return nominal - nominal % intervalMs + hour * 3_600_000;
  }

  #claim(specs, now, day) {
    const limit = typeof this.globalLimit === 'function' ? this.globalLimit() : this.globalLimit;
    if (!boundedInteger(limit, 0, 10_000)) throw operationError('TASK_GLOBAL_LIMIT_INVALID');
    return transaction(this.db, () => {
      const global = this.db.prepare('SELECT coalesce(sum(attempts),0) AS used FROM task_daily WHERE day=?').get(day);
      if (global.used >= limit) return null;
      const used = this.db.prepare('SELECT attempts FROM task_daily WHERE day=? AND task_id=?');
      const next = this.db.prepare(`
        SELECT * FROM task_runs WHERE task_id=? AND type=? AND writes=? AND stage='queued'
          AND available_at<=? ORDER BY available_at,id LIMIT 1
      `);
      let selected;
      let spec;
      for (const candidate of specs) {
        if ((used.get(day, candidate.id)?.attempts ?? 0) >= candidate.dailyLimit) continue;
        const row = next.get(candidate.id, candidate.type, Number(candidate.write), now);
        if (!row || (selected && selected.id <= row.id)) continue;
        selected = row;
        spec = candidate;
      }
      if (!selected) return null;
      this.db.prepare("UPDATE task_runs SET stage='running', attempts=attempts+1, code=NULL WHERE id=?").run(selected.id);
      this.db.prepare(`
        INSERT INTO task_daily(day,task_id,attempts) VALUES(?,?,1)
        ON CONFLICT(day,task_id) DO UPDATE SET attempts=attempts+1
      `).run(day, spec.id);
      return { row: { ...selected, attempts: selected.attempts + 1 }, spec };
    });
  }

  #finish(row, stage, code, retryMs = 0) {
    const now = this.now();
    this.db.prepare(`
      UPDATE task_runs SET stage=?, available_at=?, finished_at=?, code=?
      WHERE id=? AND stage='running'
    `).run(stage, now + retryMs, stage === 'queued' ? null : now, code, row.id);
  }

  #defer(row, day, code) {
    transaction(this.db, () => {
      this.db.prepare("UPDATE task_runs SET attempts=attempts-1 WHERE id=? AND stage='running'").run(row.id);
      this.db.prepare('UPDATE task_daily SET attempts=attempts-1 WHERE task_id=? AND day=?').run(row.task_id, day);
      this.#finish(row, 'queued', code, 15 * 60_000);
    });
  }

  #cleanup(now, day) {
    if (this.#cleanedDay === day) return;
    this.db.prepare("DELETE FROM task_runs WHERE finished_at<? AND stage IN ('succeeded','failed','skipped')")
      .run(now - 90 * dayMs);
    this.db.prepare('DELETE FROM task_daily WHERE day<?').run(this.dayFormat.format(now - 45 * dayMs));
    this.#cleanedDay = day;
  }

  async #run({ paused, quiet, signal }) {
    if ((typeof quiet === 'function' ? quiet() : quiet) || signal?.aborted) return false;
    const specs = [...this.#specs.values()].filter(spec => spec.enabled && !paused(spec.type));
    const now = this.now();
    const day = this.dayFormat.format(now);
    const hour = Number(this.hourFormat.format(now));
    this.#cleanup(now, day);
    for (const spec of specs) this.#enqueue(spec, now, hour);
    const claim = this.#claim(specs, now, day);
    if (!claim) return false;
    const { row, spec } = claim;
    const deadline = AbortSignal.timeout(spec.timeoutMs);
    try {
      await spec.run({
        taskId: row.task_id, runId: row.id, idempotencyKey: `${row.task_id}:${row.scheduled_at}`,
        scheduledAt: new Date(row.scheduled_at).toISOString(), payload: JSON.parse(row.payload),
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline
      });
      this.#finish(row, 'succeeded', null);
    } catch (error) {
      const code = safeCode(error, 'TASK_FAILED');
      if (error?.delivery === 'deferred') this.#defer(row, day, code);
      else {
        const ambiguous = row.writes === 1 && !['rejected', 'retryable'].includes(error?.delivery);
        const retry = !ambiguous && error?.delivery !== 'rejected' && row.attempts < row.max_attempts;
        this.#finish(row, ambiguous ? 'ambiguous' : retry ? 'queued' : 'failed', code,
          retry ? 5000 * 2 ** (row.attempts - 1) : 0);
        this.log('task_failed', { code, stage: ambiguous ? 'ambiguous' : retry ? 'queued' : 'failed' });
      }
    }
    return true;
  }

  tick({ paused = () => false, quiet = false, signal } = {}) {
    this.#running ??= Promise.resolve().then(() => this.#run({ paused, quiet, signal }))
      .finally(() => { this.#running = null; });
    return this.#running;
  }

  status() {
    return { counts: counts(this.db), issues: issues(this.db) };
  }

  close() {
    if (this.#running) throw operationError('TASK_STILL_RUNNING');
    this.db.close();
  }
}
