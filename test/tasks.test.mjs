import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { operationError } from '../core/errors.mjs';
import { resolveTask, TaskScheduler, taskStatus } from '../core/tasks.mjs';

const minute = 60_000;
const initialTime = Date.parse('2026-11-21T04:45:00Z');
const definition = { id: 'browse', type: 'bili.browse', intervalMs: minute, dailyLimit: 8 };

async function fixture(t, options = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'ds-tasks-'));
  const filename = join(folder, 'tasks.sqlite');
  let now = initialTime;
  let subject;
  t.after(async () => {
    subject?.close();
    await rm(folder, { recursive: true, force: true });
  });
  return {
    filename,
    clock: () => now,
    advance: ms => { now += ms; },
    open() {
      subject?.close();
      subject = new TaskScheduler(filename, { now: () => now, ...options });
      return subject;
    },
    shutdown() {
      subject.close();
      subject = null;
    }
  };
}

test('job slots and stable idempotency keys persist across restarts and only one tick runs at once', async t => {
  const local = await fixture(t);
  const seen = [];
  let release;
  const first = new Promise(resolve => { release = resolve; });
  const run = async task => { seen.push(task); await first; };
  let scheduler = local.open().register('bili.browse', { run }).define(definition);
  const inflight = scheduler.tick();
  assert.equal(inflight, scheduler.tick());
  release();
  assert.equal(await inflight, true);
  assert.equal(seen[0].scheduledAt, new Date(initialTime).toISOString());
  assert.equal(seen[0].payload.constructor, Object);
  assert.ok(seen[0].signal instanceof AbortSignal);
  scheduler = local.open().register('bili.browse', { run }).define(definition);
  assert.equal(await scheduler.tick(), false);
  local.advance(8 * minute);
  assert.equal(await scheduler.tick(), true);
  assert.notEqual(seen[0].idempotencyKey, seen[1].idempotencyKey);
  assert.equal(seen.length, 2, 'missed slots do not run in a burst');
  assert.equal(taskStatus(local.filename).counts.succeeded, 2);
});

test('task retries obey shared daily limits, quiet hours and the configured local day', async t => {
  let limit = 1;
  const local = await fixture(t, { timezone: 'America/New_York', globalLimit: () => limit });
  const keys = [];
  const run = ({ idempotencyKey }) => {
    keys.push(idempotencyKey);
    if (keys.length === 1) throw operationError('READ_NOT_READY', 'retryable');
  };
  const scheduler = local.open().register('bili.browse', { run }).define({ ...definition, dailyLimit: 1 });
  assert.equal(await scheduler.tick({ quiet: true }), false);
  assert.equal(await scheduler.tick({ paused: type => type.startsWith('bili.') }), false);
  assert.equal(await scheduler.tick(), true);
  limit = 2;
  local.advance(minute);
  assert.equal(await scheduler.tick(), false, 'per-task limit independent of global override');
  local.advance(14 * minute);
  assert.equal(await scheduler.tick(), true, 'New York local midnight admits the retry');
  assert.equal(keys[0], keys[1]);
  assert.deepEqual(scheduler.status().counts, {
    queued: 0, running: 0, succeeded: 1, failed: 0, ambiguous: 0, skipped: 0
  });
});

test('a scheduled write keeps its retry key and waits for the next allowed local hour', async t => {
  const local = await fixture(t, { timezone: 'America/New_York' });
  const keys = [];
  const scheduler = local.open().register('bili.share-delivery', {
    write: true,
    run: job => {
      keys.push(job.idempotencyKey);
      if (keys.length === 1) throw operationError('QQ_NOT_REACHED', 'retryable');
    }
  }).define({ id: 'evening-share', type: 'bili.share-delivery', intervalMs: 60 * minute, dailyLimit: 1, localHour: 23 });
  local.advance(14 * minute + 59_000);
  assert.equal(await scheduler.tick(), true);
  local.advance(minute);
  assert.equal(await scheduler.tick(), false);
  assert.equal(scheduler.status().counts.queued, 1);
  local.advance(23 * 60 * minute);
  assert.equal(await scheduler.tick(), true);
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.equal(await scheduler.tick(), false);
});

test('writes stop at an ambiguous delivery and require a verified manual resolution', async t => {
  const logs = [];
  const local = await fixture(t, { log: (...entry) => logs.push(entry) });
  let calls = 0;
  const run = () => {
    calls += 1;
    if (calls === 1) throw operationError('PLATFORM_RESPONSE_LOST', 'ambiguous');
  };
  const scheduler = local.open().register('bili.browse', { run, write: true }).define({
    ...definition, payload: { text: 'synthetic payload excluded from logs' }
  });
  await scheduler.tick();
  local.advance(10 * minute);
  assert.equal(await scheduler.tick(), false);
  assert.equal(calls, 1);
  const [issue] = scheduler.status().issues;
  assert.deepEqual(issue, { runId: 1, type: 'bili.browse', stage: 'ambiguous', attempts: 1, code: 'PLATFORM_RESPONSE_LOST' });
  assert.doesNotMatch(JSON.stringify(logs), /synthetic payload/);
  assert.equal(resolveTask(local.filename, issue.runId, 'skip', local.clock), true);
  assert.equal(resolveTask(local.filename, issue.runId, 'skip', local.clock), false);
  assert.equal(await scheduler.tick(), true);
  assert.equal(calls, 2);
});

test('crash recovery does not replay writes, and disabled definitions are retired', async t => {
  const local = await fixture(t);
  const scheduler = local.open().register('bili.browse', {
    run: () => { throw operationError('SAFE_PRECHECK_RETRY', 'retryable'); },
    write: true
  }).define(definition);
  await scheduler.tick();
  local.shutdown();
  // Simulate a process exiting after it wrote the running claim and before a terminal result.
  const database = new DatabaseSync(local.filename);
  database.exec("UPDATE task_runs SET stage='running'");
  database.close();
  const recovered = local.open().register('bili.browse', { run: () => assert.fail('write replayed'), write: true });
  recovered.define({ ...definition, enabled: false });
  assert.equal(await recovered.tick(), false);
  assert.equal(recovered.status().issues[0].code, 'TASK_WRITE_INTERRUPTED');

  local.shutdown();
  const old = new DatabaseSync(local.filename);
  old.exec("UPDATE task_runs SET stage='queued'");
  old.close();
  const removed = local.open();
  assert.equal(removed.reconcile(), 1);
  assert.equal(removed.status().counts.skipped, 1);
  assert.equal(await removed.tick(), false);
});
