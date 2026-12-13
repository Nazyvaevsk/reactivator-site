import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorOnce, reconcile } from './alerts.mjs';
import { runOnce } from './timeweb.mjs';

const now = Date.UTC(2026, 11, 13, 21, 15);
const keys = ['monitor', 'logs', 'delivery', 'telegram', 'outbox'];
const failure = id => JSON.stringify({ event: 'application', requestId: id, stage: 'telegram-message', status: 502 });

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'reactivator-alerts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ids = Object.fromEntries(keys.map(k => [k, randomUUID()]));
  const env = { REACTIVATOR_MONITOR_DIR: dir, TIMEWEB_API_TOKEN: randomUUID(),
    MONITOR_TELEGRAM_TOKEN: '123:' + randomUUID(), MONITOR_CHAT_ID: '-123456789' };
  env.MONITOR_CRONITOR_API_KEY = randomUUID();
  for (const k of keys) env['MONITOR_CRONITOR_' + k.toUpperCase()] = ids[k];
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const f = { file: join(dir, 'timeweb-262293.json'), lines: ['noise'], ids, env,
    pings: [], messages: [], id: randomUUID(), privateText: randomUUID() };
  f.transport = async (url, init) => {
    const u = new URL(url);
    if (u.hostname === 'api.timeweb.cloud' && init.method === 'GET') {
      if (f.logsDown) throw Error(env.TIMEWEB_API_TOKEN);
      return Response.json({ app_logs: f.lines, meta: { total: f.lines.length } });
    }
    if (u.origin === 'https://cronitor.link' && init.method === 'POST' && !init.body) {
      const k = keys.find(key => u.pathname === '/p/' + env.MONITOR_CRONITOR_API_KEY + '/' + ids[key]);
      if (!k) throw Error('unknown monitor');
      f.pings.push(k + (u.search === '?state=fail' ? '-' : '+'));
      if (f.backupDown) throw Error(url);
      return new Response('OK', { status: f.throttled ? 429 : 200 });
    }
    if (u.hostname !== 'api.telegram.org' || init.method !== 'POST' ||
        !u.pathname.startsWith('/bot' + env.MONITOR_TELEGRAM_TOKEN + '/')) throw Error('unexpected');
    if (f.botDown) throw Error(url);
    if (u.pathname.endsWith('/getMe')) return Response.json({ ok: true, result: { is_bot: true } });
    f.messages.push(JSON.parse(init.body).text);
    if (f.unknown) throw Error(url + f.privateText);
    if (f.reject) return Response.json({ ok: false, description: f.privateText }, { status: 403 });
    return Response.json({ ok: true, result: { message_id: 5 } });
  };
  f.run = observations => monitorOnce({ observations, clock: () => now, transport: f.transport });
  f.crash = point => {
    const mock = `
      globalThis.fetch = async (url) => {
        if (url.includes('timeweb.cloud')) return Response.json({app_logs: ${JSON.stringify(f.lines)}, meta:{total:${f.lines.length}}});
        if (url.endsWith('/getMe')) return Response.json({ok:true,result:{is_bot:true}});
        if (url.endsWith('/sendMessage') || ${point === 'before'}) process.exit(70);
        return new Response('OK');
      };
      const {monitorOnce} = await import(${JSON.stringify(new URL('./alerts.mjs', import.meta.url).href)});
      await monitorOnce({clock:()=>${now}});
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', mock],
      { encoding: 'utf8', timeout: 8000, env: process.env });
    assert.equal(child.status, 70);
    assert.ok(!child.stdout && !child.stderr);
  };
  return f;
}

test('migration of historical v1 state, silent healthy cycles and separate heartbeats', async t => {
  const f = await setup(t);
  f.lines.push(failure(f.id));
  await runOnce({ transport: f.transport, clock: () => now });
  await f.run();
  const r = await f.run();
  assert.equal(r.source.baseline, false);
  assert.deepEqual(f.messages, []);
  assert.equal(f.pings.length, 10);
  assert.ok(f.pings.every(p => p.endsWith('+')));
  assert.equal((await runOnce({ transport: f.transport })).source.reason, 'state_io');
});

test('new commercial incident once, Omsk time, no client text, separate manual review', async t => {
  const f = await setup(t);
  await f.run();
  f.lines.push(f.privateText, failure(f.id), failure(f.id));
  const r = await f.run();
  await f.run();
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /14\.12\.(?:20)?26.*03:15:00.*Омск/);
  assert.match(f.messages[0], /Доставка текста/);
  assert.ok(!f.messages[0].includes(f.privateText) && !f.messages[0].includes(f.id));
  assert.ok(f.pings.includes('delivery-'));
  const [id] = r.notifications.review;
  await reconcile('reviewed', id);
  await f.run();
  assert.deepEqual(f.pings.filter(p => p.startsWith('delivery')), ['delivery+', 'delivery-', 'delivery-', 'delivery+']);
});

test('indistinguishable HTTP 200 for a wrong key cannot confirm mail or consume Telegram queue', async t => {
  const f = await setup(t);
  await f.run();
  f.lines.push(failure(f.id));
  f.botDown = true;
  process.env.MONITOR_CRONITOR_API_KEY = 'synthetic-wrong-key';
  const r = await monitorOnce({ clock: () => now, transport: async (url, init) =>
    new URL(url).hostname === 'cronitor.link' ? new Response('OK') : f.transport(url, init) });
  assert.equal(r.notifications.registration, 'unverified');
  assert.equal(r.notifications.emailDelivery, 'unverified');
  assert.ok(!('backupOK' in r.notifications));
  assert.deepEqual(r.notifications.cronitor.delivery, { signal: 'fail', result: 'http_200_unverified' });
  assert.equal(r.notifications.waiting, 1);
  assert.equal(r.notifications.review.length, 1);
  assert.equal((await reconcile('status')).items[0].phase, 'ready');
  f.botDown = false;
  process.env.MONITOR_CRONITOR_API_KEY = f.env.MONITOR_CRONITOR_API_KEY;
  const after = await f.run();
  assert.equal(after.notifications.cronitor.delivery.signal, 'fail');
  assert.equal(after.notifications.review.length, 1);
  assert.equal(f.messages.length, 1);
});

test('v2 retains prior provider queue and pending alarms without a sixth endpoint', async t => {
  const f = await setup(t);
  await f.run();
  const s = JSON.parse(await readFile(f.file, 'utf8'));
  s.checks.healthchecks = { down: true, streak: 0 };
  s.queue.push({ id: '0123456789ab', at: now, phase: 'uncertain', type: 'healthchecks', down: true });
  s.pendingFail = ['site', 'logs'];
  await writeFile(f.file, JSON.stringify(s));
  f.pings.length = 0;
  const r = await f.run();
  assert.deepEqual(r.notifications.uncertain, ['0123456789ab']);
  assert.deepEqual(r.notifications.down, ['cronitor_http']);
  assert.equal((await reconcile('status')).items[0].type, 'cronitor_http');
  assert.deepEqual(f.pings, ['monitor-', 'logs-', 'delivery+', 'telegram+', 'outbox-']);
  assert.equal(f.messages.length, 0);
});

test('Telegram unavailable: independent backup and retained queue across restart', async t => {
  const f = await setup(t);
  await f.run();
  f.lines.push(failure(f.id));
  f.botDown = true;
  const r = await f.run();
  assert.equal(r.notifications.waiting, 1);
  await f.run();
  assert.ok(f.pings.includes('monitor+') && f.pings.includes('delivery-') && f.pings.includes('telegram-'));
  assert.equal(f.messages.length, 0);
  f.botDown = false;
  await f.run();
  const recovered = await f.run();
  assert.equal(recovered.notifications.waiting, 0);
  assert.equal(recovered.notifications.review.length, 1);
  assert.equal(f.messages.filter(m => m.includes('Доставка текста')).length, 1);
  assert.equal(f.messages.filter(m => m.includes('восстановлена')).length, 1);
});

test('backup outage, throttling and HTTP recovery are observable in Telegram', async t => {
  const f = await setup(t);
  f.backupDown = true;
  await f.run();
  assert.equal(f.messages.length, 0);
  f.backupDown = false;
  f.throttled = true;
  const down = await f.run();
  assert.equal(down.notifications.httpFailed, true);
  assert.equal(down.notifications.cronitor.monitor.result, 'rate_limited');
  assert.equal(f.messages.length, 1);
  await f.run();
  f.throttled = false;
  await f.run();
  await f.run();
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[1], /Регистрация событий и доставка писем не проверены/);
});

test('failed backup signal is attempted before recovery, even after review', async t => {
  const f = await setup(t);
  await f.run();
  f.lines.push(failure(f.id));
  f.backupDown = true;
  const r = await f.run();
  await reconcile('reviewed', r.notifications.review[0]);
  f.backupDown = false;
  await f.run();
  await f.run();
  assert.deepEqual(f.pings.filter(p => p.startsWith('delivery')), ['delivery+', 'delivery-', 'delivery-', 'delivery+']);
});

test('confirmed outage, no repeat and two successes for recovery; missing probe is not success', async t => {
  const f = await setup(t);
  await f.run({ r2: false });
  await f.run({ r2: true });
  assert.equal(f.messages.length, 0);
  await f.run({ r2: false });
  await f.run({ r2: false });
  await f.run({ r2: false });
  await f.run();
  await f.run({ r2: true });
  assert.equal(f.messages.length, 1);
  await f.run({ r2: true });
  assert.equal(f.messages.length, 2);
  assert.deepEqual(f.pings.filter(p => p.startsWith('monitor')),
    ['monitor+', 'monitor+', 'monitor+', 'monitor-', 'monitor-', 'monitor-', 'monitor-', 'monitor+']);
});

test('Timeweb errors before baseline do not prevent watchdog or erase cursor', async t => {
  const f = await setup(t);
  f.logsDown = true;
  await f.run();
  await f.run();
  assert.ok(f.pings.includes('logs-') && f.pings.includes('monitor+'));
  f.logsDown = false;
  f.lines.push(failure(f.id));
  assert.equal((await f.run()).source.baseline, true);
  await f.run();
  assert.equal(f.messages.length, 2);
  assert.equal((await reconcile('status')).review.length, 0);
});

test('explicit rejection retained and retried, ambiguous POST frozen; no secrets', async t => {
  const f = await setup(t);
  await f.run();
  f.reject = true;
  f.lines.push(failure(f.id));
  assert.equal((await f.run()).notifications.waiting, 1);
  f.reject = false;
  f.unknown = true;
  const r = await f.run();
  const [id] = r.notifications.uncertain;
  assert.ok(id);
  await f.run();
  assert.equal(f.messages.length, 2);
  assert.ok(f.pings.includes('outbox-'));
  const data = await readFile(f.file, 'utf8') + JSON.stringify([r, f.messages]);
  for (const text of [...Object.values(f.env), f.id, f.privateText, 'api.telegram.org', 'cronitor.link']) {
    assert.ok(!data.includes(text));
  }
  f.unknown = false;
  await reconcile('retry', id);
  await f.run();
  assert.equal(f.messages.length, 3);
  assert.equal((await reconcile('status')).uncertain.length, 0);
});

for (const point of ['before', 'during']) {
  test('hard stop ' + point + ' Telegram: reclaim dead lock without replay', async t => {
    const f = await setup(t);
    await f.run();
    f.lines.push(failure(f.id));
    f.crash(point);
    const r = await f.run();
    assert.equal(r.notifications.review.length, 1);
    if (point === 'before') assert.equal(f.messages.length, 1);
    else {
      assert.equal(f.messages.length, 0);
      await reconcile('received', r.notifications.uncertain[0]);
      assert.equal((await f.run()).notifications.uncertain.length, 0);
      assert.equal(f.messages.length, 0);
    }
  });
}

test('live lock is never stolen; backpressure preserves cursor at capacity', async t => {
  const f = await setup(t);
  await f.run();
  f.lines.push(failure(f.id));
  await f.run();
  const data = JSON.parse(await readFile(f.file, 'utf8'));
  data.queue = Array.from({ length: 128 }, (_, n) => ({ ...data.queue[0], id: n.toString(16).padStart(12, '0') }));
  await writeFile(f.file, JSON.stringify(data));
  f.lines.push(failure(randomUUID()));
  assert.equal((await f.run()).source.reason, 'queue_full');
  assert.deepEqual(JSON.parse(await readFile(f.file, 'utf8')).snapshot, data.snapshot);
  await writeFile(f.file + '.lock', String(process.pid));
  assert.equal((await f.run()).source.reason, 'locked');
});

test('overlapping cycle cannot consume the same snapshot or send twice', async t => {
  const f = await setup(t);
  await f.run();
  f.lines.push(failure(f.id));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const active = monitorOnce({ clock: () => now, transport: async (url, init) => {
    if (init.method === 'GET') {
      entered.resolve();
      await release.promise;
    }
    return f.transport(url, init);
  } });
  await entered.promise;
  try { assert.equal((await f.run()).source.reason, 'locked'); }
  finally { release.resolve(); await active; }
  assert.equal(f.messages.length, 1);
  const { items } = await reconcile('status');
  assert.equal(items.length, 1);
  assert.equal(items[0].phase, 'sent');
  assert.deepEqual(items[0].counts, [1, 0, 0, 0]);
});
