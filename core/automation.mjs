import { DatabaseSync } from 'node:sqlite';
import { operationError } from './errors.mjs';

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

  reserve({ requests = 0, tokens = 0, sends = 0 }) {
    const day = this.dayFormat.format(this.now());
    const caps = this.options;
    this.db.exec('BEGIN IMMEDIATE');
    try {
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
