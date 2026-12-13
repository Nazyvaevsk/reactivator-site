import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyze } from './analyze.mjs';
import { monitorOnce, reconcile, valid } from './alerts.mjs';
import { clientFor, migrate, r2Store } from './r2-store.mjs';
import { runR2 } from './r2.mjs';

// Intercept the serialized, signed SDK requests before any network I/O.
function fixture(t) {
  const secret = randomUUID();
  const env = {
    MONITOR_R2_ENDPOINT: 'https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com',
    MONITOR_R2_BUCKET: 'reactivator-monitoring', MONITOR_R2_ACCESS_KEY_ID: randomUUID(),
    MONITOR_R2_SECRET_ACCESS_KEY: secret,
  };
  const f = { at: 1000, puts: 0, gets: 0, env, secret, lines: ['prefix'], sent: 0, calls: 0 };
  const vars = { TIMEWEB_API_TOKEN: randomUUID(), MONITOR_CHAT_ID: '123',
    MONITOR_TELEGRAM_TOKEN: '123:' + randomUUID() };
  for (const k of ['API_KEY', 'LOGS', 'MONITOR', 'OUTBOX', 'TELEGRAM', 'DELIVERY']) vars['MONITOR_CRONITOR_' + k] = randomUUID();
  for (const [k,v] of Object.entries(vars)) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
  }
  const reply = (statusCode, body = '', headers = {}) => ({
    response: { statusCode, headers, body: Readable.from([Buffer.from(body)]) },
  });
  f.handler = { async handle(req) {
    if (req.path !== '/reactivator-monitoring/timeweb/262293/state.json') throw Error('wrong object');
    if (req.method === 'GET') {
      f.gets++;
      if (f.offline) throw Error(secret);
      if (!f.body) return reply(404);
      const value = f.body, tag = f.tag;
      if (f.beforeRead) await f.beforeRead();
      return reply(200, value, f.noTag ? {} : { etag: tag });
    }
    if (req.method !== 'PUT') throw Error('wrong method');
    f.puts++;
    const create = req.headers['if-none-match'] === '*';
    const match = req.headers['if-match'];
    if ((!create && !match) || (create && match)) throw Error('unguarded write');
    if (f.reject === f.puts) throw Error(secret);
    if (f.conflict || (create ? f.body : !f.tag || match !== f.tag)) return reply(412);
    f.body = Buffer.from(req.body).toString();
    f.tag = '"' + randomUUID() + '"';
    if (f.ambiguous === f.puts) throw Error(secret);
    return reply(200, '', { etag: f.tag });
  } };
  f.client = clientFor(env, f.handler);
  t.after(() => f.client.destroy());
  const clock = () => f.at;
  f.store = (mode = 'cycle') => r2Store(f.client, { clock, mode });
  f.state = { version: 2, queue: [], pendingFail: [], checks: {},
    snapshot: analyze({ app_logs: f.lines, meta: { total: 1 } }, null, f.at).state };
  f.transport = async url => {
    f.calls++;
    if (url.includes('timeweb.cloud')) return Response.json({ app_logs: f.lines, meta: {total: f.lines.length} });
    if (url.endsWith('/sendMessage')) {
      f.sent++;
      if (f.crashAfterSend) f.reject = f.puts + 1;
      return Response.json({ ok: true, result: { message_id: 42 } });
    }
    if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { is_bot: true } });
    return new Response('OK');
  };
  f.error = () => f.lines.push(JSON.stringify({ requestId: randomUUID(), event: 'application',
    stage: 'telegram-message', status: 502 }));
  f.run = () => monitorOnce({ clock, transport: f.transport, store: f.store() });
  f.status = () => reconcile('status', undefined, f.store('status'));
  f.init = async () => {
    assert.equal((await migrate(f.client, f.state)).migrated, true);
    f.gets = f.puts = 0;
    f.at += 120000;
  };
  return f;
}

test('SDK conditional headers, explicit migration preserves v2 queue and rejects overwrite', async t => {
  const f = fixture(t);
  f.state.queue.push({ id: '0123456789ab', type: 'commercial', phase: 'uncertain',
    at: 10, counts: [1,0,0,0], reviewed: false });
  await f.init();
  const old = f.body;
  assert.equal((await migrate(f.client, f.state)).reason, 'conflict');
  assert.equal(f.body, old);
  assert.deepEqual((await f.status()).uncertain, ['0123456789ab']);
  assert.equal((await f.run()).notifications.uncertain.length, 1);
  assert.equal(f.sent, 0);
});

test('file migration, loss of local disk, remote reconciliation and restart', async t => {
  const f = fixture(t);
  const dir = await mkdtemp(join(tmpdir(), 'sec08-migration-'));
  const old = process.env.REACTIVATOR_MONITOR_DIR;
  process.env.REACTIVATOR_MONITOR_DIR = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.REACTIVATOR_MONITOR_DIR;
    else process.env.REACTIVATOR_MONITOR_DIR = old;
    await rm(dir, { recursive: true, force: true });
  });
  const command = (action, id) => runR2(action, id, f.env, f.handler);
  const id = '0123456789ab';
  f.state.queue.push({ id, type: 'commercial', phase: 'uncertain',
    at: 10, counts: [1,0,0,0], reviewed: false });
  const path = join(dir, 'timeweb-262293.json');
  await writeFile(path, JSON.stringify(f.state));
  assert.equal((await command('migrate')).migrated, true);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), f.state);
  await rm(dir, { recursive: true });
  assert.deepEqual((await command('status')).uncertain, [id]);
  assert.equal((await command('received', id)).uncertain.length, 0);
  assert.deepEqual((await command('status')).review, [id]);
  await command('reviewed', id);
  assert.equal((await command('status')).items.length, 0);
  assert.equal(f.calls, 0);
  assert.equal((await f.run()).source.baseline, false);
});

test('missing state, damaged snapshot, missing ETag and outage never seed a baseline', async t => {
  const f = fixture(t);
  assert.equal((await f.run()).reason, 'missing');
  await f.init();
  f.offline = true;
  const old = f.body;
  const result = await f.run();
  assert.equal(result.error, 'monitor_storage');
  assert.ok(!JSON.stringify(result).includes(f.secret));
  assert.equal(f.body, old);
  f.offline = false;
  f.noTag = true;
  assert.equal((await f.run()).reason, 'missing_etag');
  f.body = '{';
  assert.equal((await f.run()).error, 'monitor_storage');
  assert.equal(f.calls, 0);
  assert.equal(f.puts, 0);
});

test('normal cycle uses 1 GET and 3 PUTs, no files; deployment overlap skips poll', async t => {
  const f = fixture(t);
  await f.init();
  assert.equal((await f.run()).source.baseline, false);
  assert.deepEqual([f.gets, f.puts], [1, 5]); // first observations of both channels
  f.at += 120000;
  f.puts = f.gets = 0;
  await f.run();
  assert.deepEqual([f.gets, f.puts], [1, 3]);
  assert.equal((await f.run()).skipped, 'busy');
  assert.deepEqual([f.gets, f.puts], [2, 3]);
  assert.ok(!f.body.includes(f.secret));
});

test('concurrent readers with identical ETag: one worker wins, no retry on conflict', async t => {
  const f = fixture(t);
  await f.init();
  const gate = Promise.withResolvers();
  f.beforeRead = () => { if (f.gets === 2) gate.resolve(); return gate.promise; };
  f.error();
  const results = await Promise.all([f.run(), f.run()]);
  assert.equal(results.filter(r => r.reason === 'conflict').length, 1);
  assert.equal(f.sent, 1);
  assert.equal(f.gets, 2);
});

test('expired old worker cannot resume or overwrite a successor', async t => {
  const f = fixture(t);
  await f.init();
  let latest;
  const result = await f.store()(valid, async (s, save) => {
    assert.equal((await f.run()).skipped, 'busy');
    f.at += 120000;
    f.error();
    assert.equal((await f.run()).notifications.review.length, 1);
    latest = f.body;
    s.snapshot.at++;
    await save(s);
  });
  assert.equal(result.reason, 'lease_expired');
  assert.equal(f.body, latest);
});

test('conditional save fails closed even if clock suggests the lease is active', async t => {
  const f = fixture(t);
  await f.init();
  const out = await f.store()(valid, async (s, save) => {
    f.tag = '"new-owner"';
    s.snapshot.at++;
    await save(s);
  });
  assert.equal(out.reason, 'conflict');
  assert.equal(f.puts, 2);
  assert.equal(JSON.parse(f.body).state.snapshot.at, 1000);
});

test('write outage before cursor commit: original snapshot remains, next cycle recovers', async t => {
  const f = fixture(t);
  await f.init();
  f.error();
  f.reject = 2;
  assert.equal((await f.run()).error, 'monitor_storage');
  assert.deepEqual(JSON.parse(f.body).state, f.state);
  assert.equal(f.sent, 0);
  f.at += 120000;
  assert.equal((await f.run()).notifications.review.length, 1);
  assert.equal(f.sent, 1);
});

test('lost PUT reply after enqueue: restart with a fresh SDK client drains once', async t => {
  const f = fixture(t);
  await f.init();
  f.error();
  f.ambiguous = 2;
  assert.equal((await f.run()).error, 'monitor_storage');
  assert.equal(f.sent, 0);
  assert.equal(JSON.parse(f.body).state.queue[0].phase, 'ready');
  f.client.destroy();
  f.client = clientFor(f.env, f.handler);
  f.at += 120000;
  await f.run();
  f.at += 120000;
  await f.run();
  assert.equal(f.sent, 1);
});

test('crash after Telegram acceptance but before acknowledgement is saved: no replay', async t => {
  const f = fixture(t);
  await f.init();
  f.error();
  f.crashAfterSend = true;
  assert.equal((await f.run()).error, 'monitor_storage');
  f.at += 120000;
  assert.equal((await f.run()).notifications.uncertain.length, 1);
  assert.equal(f.sent, 1);
});

test('no default SDK credentials, wrong bucket, untrusted endpoint or extra migration data', async t => {
  const f = fixture(t);
  for (const overrides of [{ MONITOR_R2_BUCKET: 'other' }, { MONITOR_R2_ENDPOINT: 'https://example.invalid' },
    { MONITOR_R2_ACCESS_KEY_ID: '', R2_ACCESS_KEY_ID: f.secret }]) {
    assert.throws(() => clientFor({ ...f.env, ...overrides }, f.handler), /configuration/);
  }
  assert.equal((await migrate(f.client, { ...f.state, extra: f.secret })).error, 'monitor_storage');
  assert.equal(f.puts, 0);
});
