import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Automation, acquireWorker } from '../core/automation.mjs';
import { loadConfig } from '../core/config.mjs';
import { start } from '../server.mjs';

const fixtureSecret = 'fixture-outside-production-secret';

test('HTTP gateway verifies OneBot raw body and replies once from a persisted job', async () => {
  const runtimeDirectory = await mkdtemp(join(tmpdir(), 'ds-service-'));
  let application;
  try {
    const config = loadConfig({ env: {} });
    config.runtimeDirectory = runtimeDirectory;
    config.listen.port = 0;
    config.secrets.qqWebhook = fixtureSecret;
    config.secrets.qqAccess = 'fixture-onebot-access';
    config.secrets.model = 'fixture-model-key';
    Object.assign(config.qq, { enabled: true, selfId: '123456789', eventWebSocket: '',
      conversations: ['private:987654321', 'group:333333'] });
    const requests = [];
    const logs = [];
    application = await start(config, {
      log: (...entry) => logs.push(entry),
      fetchImpl: async (endpoint, params) => {
        const request = JSON.parse(params.body);
        requests.push({ url: String(endpoint), request });
        if (String(endpoint) === config.model.endpoint) {
          return Response.json({ choices: [{ message: { content: '  第一行\n\n[第二行]  ' }, finish_reason: 'stop' }] });
        }
        return Response.json({ status: 'ok', retcode: 0, data: { message_id: 710 } });
      }
    });
    const { port } = application.server.address();
    const incoming = {
      time: Math.floor(Date.now() / 1000), post_type: 'message', message_type: 'private',
      message_id: 402, user_id: 987654321, self_id: 123456789,
      message: [{ type: 'text', data: { text: '  前缀\n\n后缀  ' } }]
    };
    const send = (event, valid = true) => {
      const body = JSON.stringify(event);
      const sig = valid ? createHmac('sha1', fixtureSecret).update(body).digest('hex') : '0'.repeat(40);
      return fetch(`http://127.0.0.1:${port}/events/qq`, {
        method: 'POST', headers: { 'X-Signature': 'sha1=' + sig }, body
      });
    };
    assert.equal((await send(incoming, false)).status, 403);
    assert.equal((await send({ ...incoming, user_id: 121212 })).status, 200);
    assert.equal((await send({ ...incoming, message_type: 'group', group_id: 333333 })).status, 200);
    assert.equal((await send(incoming)).status, 200);
    assert.equal((await send(incoming)).status, 200);
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 4500;
      const wait = setInterval(() => {
        if (!application.store.status().sent && Date.now() < deadline) return;
        clearInterval(wait);
        if (application.store.status().sent) resolve();
        else reject(new Error('Queue did not complete'));
      }, 25);
    });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].request.messages.at(-1).content, '  前缀\n\n后缀  ');
    assert.equal(requests[1].request.message[0].data.text, '  第一行\n\n[第二行]  ');
    assert.equal(application.store.status().sent, 1);
    assert.doesNotMatch(JSON.stringify(logs), /987654321|fixture|前缀|第一行/);
  } finally {
    await application?.close();
    await rm(runtimeDirectory, { force: true, recursive: true });
  }
});

test('daily budgets persist across restarts and independently cover sends', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ds-quota-'));
  let quota;
  let unlock;
  try {
    const file = join(directory, 'usage.sqlite');
    let time = Date.parse('2026-02-03T00:05:00Z');
    const options = {
      timezone: 'UTC', quietHours: { start: 23, end: 8 }, modelRequestsPerDay: 1,
      estimatedTokensPerDay: 100, sendsPerDay: 1
    };
    const worker = join(directory, 'worker.sqlite');
    unlock = acquireWorker(worker);
    assert.throws(() => acquireWorker(worker), { code: 'WORKER_ALREADY_RUNNING' });
    quota = new Automation(file, options, () => time);
    assert.equal(quota.quietDelay(), 60_000);
    quota.reserve({ requests: 1, tokens: 40 });
    quota.close();
    quota = new Automation(file, options, () => time);
    assert.throws(() => quota.reserve({ requests: 1, tokens: 1 }), { code: 'DAILY_BUDGET' });
    quota.reserve({ sends: 1 });
    assert.throws(() => quota.reserve({ sends: 1 }), { code: 'DAILY_BUDGET' });
    time += 34 * 60 * 60_000;
    assert.equal(quota.quietDelay(), 0);
    quota.reserve({ requests: 1, tokens: 100, sends: 1 });
  } finally {
    quota?.close();
    unlock?.();
    await rm(directory, { force: true, recursive: true });
  }
});

test('offline database backup is self-contained and marked complete after verification', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ds-backup-'));
  try {
    const config = join(directory, 'config.json');
    await writeFile(config, JSON.stringify({ runtimeDirectory: 'runtime' }));
    const script = fileURLToPath(new URL('../tools/admin.mjs', import.meta.url));
    const admin = (...args) => spawnSync(process.execPath, [script, ...args], {
      env: { ...process.env, DS_CONFIG: config }, encoding: 'utf8'
    });
    const seeded = admin('status');
    assert.equal(seeded.status, 0, seeded.stderr);
    const destination = join(directory, 'snapshot');
    const snapshot = admin('backup', destination);
    assert.equal(snapshot.status, 0, snapshot.stderr);
    assert.deepEqual((await readdir(destination)).sort(), ['COMPLETE', 'brain.sqlite']);
    const recovered = new DatabaseSync(join(destination, 'brain.sqlite'), { readOnly: true });
    try {
      assert.equal(recovered.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      assert.equal(recovered.prepare('SELECT COUNT(*) AS count FROM episodes').get().count, 0);
    } finally {
      recovered.close();
    }
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
