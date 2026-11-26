import { DatabaseSync } from 'node:sqlite';
import { operationError } from './errors.mjs';

export const quotaRanges = {
  modelRequestsPerDay: [1, 10_000],
  estimatedTokensPerDay: [1, 100_000_000],
  sendsPerDay: [1, 10_000],
  taskRunsPerDay: [1, 10_000]
};
export const platforms = ['qq', 'qq-official', 'bili', 'wechat', 'wechat-personal'];

export function acquireWorker(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;');
  } catch (error) {
    db.close();
    if (/locked|busy/i.test(error.message)) throw operationError('WORKER_ALREADY_RUNNING');
    throw error;
  }
  return () => {
    db.exec('ROLLBACK');
    db.close();
  };
}

export class Automation {
  constructor(path, options, now = Date.now) {
    this.options = options;
    this.now = now;
    this.hourFormat = new Intl.DateTimeFormat('en', {
      timeZone: options.timezone, hourCycle: 'h23', hour: '2-digit'
    });
    this.dayFormat = new Intl.DateTimeFormat('en-CA', {
      timeZone: options.timezone, year: 'numeric', month: '2-digit', day: '2-digit'
    });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS daily_use (
        day TEXT PRIMARY KEY, requests INTEGER NOT NULL, tokens INTEGER NOT NULL, sends INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS platform_pauses (platform TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS quota_overrides (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
    `);
  }

  quietDelay() {
    const range = this.options.quietHours;
    if (!range) return 0;
    const hour = Number(this.hourFormat.format(this.now()));
    const quiet = range.start < range.end
      ? hour >= range.start && hour < range.end
      : hour >= range.start || hour < range.end;
    return quiet ? 60_000 : 0;
  }

  isPaused(platform) {
    return Boolean(this.db.prepare('SELECT 1 FROM platform_pauses WHERE platform=?').get(platform));
  }

  setPaused(platform, paused) {
    if (!platforms.includes(platform) || typeof paused !== 'boolean') {
      throw operationError('PAUSE_INVALID');
    }
    if (paused) this.db.prepare('INSERT OR IGNORE INTO platform_pauses VALUES (?)').run(platform);
    else this.db.prepare('DELETE FROM platform_pauses WHERE platform=?').run(platform);
    return { platform, paused };
  }

  pauses() {
    return Object.fromEntries(platforms.map(platform => [platform, this.isPaused(platform)]));
  }

  usage() {
    return this.db.prepare('SELECT requests, tokens, sends FROM daily_use WHERE day=?')
      .get(this.dayFormat.format(this.now())) ?? { requests: 0, tokens: 0, sends: 0 };
  }

  quotas() {
    const values = Object.fromEntries(Object.keys(quotaRanges).map(key => [key, this.options[key] ?? null]));
    for (const { key, value } of this.db.prepare('SELECT key, value FROM quota_overrides').all()) values[key] = value;
    return values;
  }

  setQuota(key, value) {
    if (!Object.hasOwn(quotaRanges, key)) throw operationError('QUOTA_INVALID');
    if (value === null) this.db.prepare('DELETE FROM quota_overrides WHERE key=?').run(key);
    else {
      const [min, max] = quotaRanges[key];
      if (!Number.isInteger(value) || value < min || value > max) throw operationError('QUOTA_INVALID');
      this.db.prepare('INSERT INTO quota_overrides VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
    }
    return this.quotas();
  }

  reserve({ requests = 0, tokens = 0, sends = 0 }) {
    const day = this.dayFormat.format(this.now());
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const caps = this.quotas();
      const prior = this.db.prepare('SELECT requests, tokens, sends FROM daily_use WHERE day=?').get(day);
      const next = {
        requests: (prior?.requests ?? 0) + requests,
        tokens: (prior?.tokens ?? 0) + tokens,
        sends: (prior?.sends ?? 0) + sends
      };
      if (next.requests > caps.modelRequestsPerDay || next.tokens > caps.estimatedTokensPerDay ||
          next.sends > caps.sendsPerDay) throw operationError('DAILY_BUDGET', 'deferred');
      this.db.prepare(`
        INSERT INTO daily_use(day, requests, tokens, sends) VALUES (?, ?, ?, ?)
        ON CONFLICT(day) DO UPDATE SET requests=excluded.requests, tokens=excluded.tokens, sends=excluded.sends
      `).run(day, next.requests, next.tokens, next.sends);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    this.db.close();
  }
}
