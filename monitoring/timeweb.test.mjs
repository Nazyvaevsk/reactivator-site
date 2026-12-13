import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyze, validState } from './analyze.mjs';
import { runOnce } from './timeweb.mjs';

const line = (requestId, event, fields) => '2026-12-13T03:00:00Z stdout ' +
  JSON.stringify({ requestId, event, ...fields });
const start = id => line(id, 'application_start');
const end = (id, status = 200, stage = 'complete') =>
  line(id, 'application', { stage, status, durationMs: 40, at: '2026-12-13T03:00:01Z' });
const fail = (id, stage = 'telegram-message', kind = 'network') =>
  line(id, stage.startsWith('relay') ? 'application_relay_failed' : 'application_telegram_failed',
    { stage, kind, status: kind === 'response' ? 403 : undefined });
const snapshot = lines => ({ app_logs: lines, meta: { total: lines.length }, response_id: randomUUID() });
const baseline = () => analyze(snapshot([]), null, 0).state;
const cycle = (lines, previous = baseline(), now = 1000) => analyze(snapshot(lines), previous, now);

test('first snapshot: 346 lines, 10 historical pairs, 3/5/2, no new incidents', () => {
  const lines = Array(326).fill('unrelated');
  for (let i = 0; i < 10; i++) {
    const id = 'req-' + i;
    lines.push(start(id), i < 3 ? end(id) : i < 8 ? end(id, 502, 'relay-message') : end(id, 409, 'session'));
  }
  const { report, state } = cycle(lines, null);
  assert.equal(report.delivery.status, 'baseline');
  const { pairs, completed, failures, ordinary4xx } = report.snapshot;
  assert.deepEqual([pairs, completed, failures, ordinary4xx], [10, 3, 5, 2]);
  assert.ok(Object.values(report.delivery.changes).every(n => n === 0));
  assert.equal(cycle(lines.reverse(), state).report.delivery.status, 'no_new_evidence');
});

test('success, reversed order, repeated lines and overlapping polls', () => {
  const lines = [end('A'), start('A'), end('A')];
  const { report, state } = cycle(lines);
  assert.equal(report.snapshot.pairs, 1);
  assert.equal(report.snapshot.duplicates, 1);
  assert.equal(report.delivery.changes.completedRequests, 1);
  assert.equal(cycle(lines.reverse(), state).report.delivery.changes.completedRequests, 0);
});

test('upstream error and application 502 count as one unconfirmed message', () => {
  const lines = [end('x', 502, 'telegram-message'), fail('x', 'telegram-message', 'response'), start('x')];
  const { report, state } = cycle(lines);
  assert.equal(report.snapshot.upstreamErrors, 1);
  assert.equal(report.delivery.changes.messageUnconfirmed, 1);
  assert.equal(cycle(lines.reverse(), state).report.delivery.changes.messageUnconfirmed, 0);
});

test('network failure without terminal event; delayed 502, no second incident', () => {
  const first = cycle([start('x'), fail('x')]);
  assert.equal(first.report.snapshot.networkFailures, 1);
  assert.equal(first.report.delivery.status, 'unconfirmed');
  const next = cycle([end('x', 502, 'telegram-message')], first.state, 160_000);
  assert.equal(next.report.delivery.changes.messageUnconfirmed, 0);
  assert.equal(next.report.delivery.changes.incomplete, 0);
});

test('legacy relay and current photo failures; partial is possible, not certain', () => {
  const { report } = cycle([end('a', 502, 'relay-message'), fail('b', 'relay-photo'),
    fail('c', 'telegram-photo'), end('c', 502, 'telegram-photo')]);
  assert.equal(report.delivery.changes.messageUnconfirmed, 1);
  assert.equal(report.delivery.changes.photoPossiblyPartial, 2);
});

test('ordinary 4xx, unrelated 503, idle period', () => {
  const lines = [400, 403, 409, 429].map(n => end('r' + n, n, 'session'));
  assert.equal(cycle(lines).report.delivery.status, 'no_new_evidence');
  const result = cycle([...lines, end('y', 503, 'validate-photo')]);
  assert.equal(result.report.delivery.changes.processingErrors, 1);
  assert.equal(result.report.snapshot.failures, 0);
  assert.equal(cycle([], baseline(), 120_000).report.source.status, 'ok');
});

test('malformed events are isolated, valid events survive', () => {
  const { report } = cycle(['prefix {"event":"application",', 'noise', end('a'),
    line('b', 'application', { stage: 'complete', status: '200' })]);
  assert.equal(report.source.status, 'degraded');
  assert.equal(report.snapshot.malformed, 2);
  assert.equal(report.delivery.changes.completedRequests, 1);
});

test('incomplete after two minutes, one report, later completion', () => {
  const first = cycle([start('a')]);
  assert.equal(first.report.delivery.pending, 1);
  const late = cycle([start('a')], first.state, 121_000);
  assert.equal(late.report.delivery.changes.incomplete, 1);
  const still = cycle([start('a')], late.state, 122_000);
  assert.equal(still.report.delivery.changes.incomplete, 0);
  assert.equal(cycle([end('a')], still.state, 123_000).report.delivery.changes.lateFinished, 1);
});

test('start in first snapshot is silent, subsequent new error is reported', () => {
  const first = cycle([start('a')], null);
  assert.equal(cycle([start('a')], first.state, 150_000).report.delivery.changes.incomplete, 0);
  assert.equal(cycle([fail('a')], first.state).report.delivery.changes.messageUnconfirmed, 1);
});

test('shrinking window, rotation, delayed polling and inconsistent totals are visible', () => {
  const first = cycle([start('a'), end('a')]);
  assert.ok(cycle([end('a')], first.state).report.source.gaps.includes('history_shrank'));
  const rotated = cycle([start('b'), end('b')], first.state, 700_000);
  assert.deepEqual(rotated.report.source.gaps, ['poll_delay', 'no_overlap']);
  assert.equal(rotated.report.delivery.status, 'request_completed');
  assert.ok(analyze({ app_logs: [], meta: { total: 50 } }, null, 1).report.source.gaps.includes('count_mismatch'));
});

test('bounded history and explicit overflow', () => {
  const lines = Array.from({ length: 8192 }, (_, i) => end('id-' + i));
  const { state } = cycle(lines);
  assert.ok(validState(state));
  assert.ok(JSON.stringify(state).length < 2 * 1024 * 1024);
  assert.equal(cycle([end('new')], state).report.source.evicted, 1);
  assert.throws(() => cycle([...lines, end('new')]), /snapshot_capacity/);
});

test('common noise does not mask rotated request history', () => {
  const prev = cycle(['server ready', start('before')]);
  const current = cycle(['server ready', start('after')], prev.state);
  assert.ok(current.report.source.gaps.includes('no_overlap'));
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sec08-'));
  const token = randomUUID();
  const env = { REACTIVATOR_MONITOR_DIR: dir, TIMEWEB_API_TOKEN: token };
  for (const [name, value] of Object.entries(env)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'timeweb-262293.json');
  return { file, dir, token, run: transport => runOnce({ transport, clock: () => 1000 }) };
}

test('only fixed GET, environment auth, restart, atomic state and no sensitive output', async t => {
  const { run, dir, file, token } = await fixture(t);
  const id = randomUUID();
  const raw = 'private-data-' + randomUUID();
  let calls = 0;
  const get = async (url, options) => {
    assert.ok(url === 'https://api.timeweb.cloud/api/v1/apps/262293/logs');
    assert.ok(options.method === 'GET' && options.redirect === 'error' && !options.body);
    assert.ok(options.headers.Authorization === 'Bearer ' + token);
    calls++;
    return Response.json(snapshot(calls === 1 ? [] : [raw + token, start(id), fail(id)]));
  };
  assert.equal((await run(get)).delivery.status, 'baseline');
  const second = await run(get);
  assert.equal(second.delivery.changes.messageUnconfirmed, 1);
  const restarted = await run(get);
  assert.equal(restarted.delivery.changes.messageUnconfirmed, 0);
  assert.equal(calls, 3);
  const disk = await readFile(file, 'utf8');
  assert.deepEqual(await readdir(dir), ['timeweb-262293.json']);
  assert.ok([id, token, raw].every(s => !(disk + JSON.stringify([second, restarted])).includes(s)));
});

test('API errors keep previous state; no diagnostic text escapes', async t => {
  const { run, file, token } = await fixture(t);
  await run(() => Response.json(snapshot([])));
  const original = await readFile(file, 'utf8');
  for (const [transport, reason] of [
    [() => { throw Error(token); }, 'network'],
    ...[401, 403, 429, 503].map(status => [() => new Response(token, { status }),
      status === 503 ? 'http_error' : status === 429 ? 'rate_limited' : 'authorization']),
    [() => new Response(token), 'invalid_json'],
    [() => Response.json({ app_logs: [null], meta: { total: 1 } }), 'invalid_snapshot'],
    [() => new Response(token, { headers: { 'content-length': '9000000' } }), 'oversize'],
  ]) {
    const report = await run(transport);
    assert.ok(!JSON.stringify(report).includes(token));
    assert.equal(report.source.reason, reason);
    assert.equal(report.delivery.status, 'unknown');
    assert.ok((await readFile(file, 'utf8')) === original);
  }
});

test('no access without token, on corrupt state or competing process', async t => {
  const { run, file, token } = await fixture(t);
  let calls = 0;
  const get = () => { calls++; return Response.json(snapshot([])); };
  delete process.env.TIMEWEB_API_TOKEN;
  assert.equal((await run(get)).source.reason, 'configuration');
  process.env.TIMEWEB_API_TOKEN = token;
  await writeFile(file, '{');
  assert.equal((await run(get)).source.reason, 'state_io');
  await writeFile(file + '.lock', '');
  assert.equal((await run(get)).source.reason, 'locked');
  assert.equal(calls, 0);
});

test('CLI across separate processes: sanitized stdout/stderr and exit codes 0/1/0/2', async t => {
  const { token } = await fixture(t);
  const script = fileURLToPath(new URL('./timeweb.mjs', import.meta.url));
  const mock = `
    globalThis.fetch = async () => {
      const { MOCK, TIMEWEB_API_TOKEN } = process.env;
      if (MOCK === 'error') throw Error(TIMEWEB_API_TOKEN);
      return Response.json({app_logs: [TIMEWEB_API_TOKEN, MOCK], meta:{total:2}});
    };
  `;
  const id = randomUUID();
  for (const [value, code] of [['noise', 0], [fail(id), 1], [fail(id), 0], ['error', 2]]) {
    const result = spawnSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(mock), script,
    ], { env: { ...process.env, MOCK: value }, encoding: 'utf8', timeout: 5000 });
    const output = result.stdout + result.stderr;
    assert.ok(!output.includes(token) && !output.includes(id));
    assert.equal(result.status, code);
    assert.ok(!result.stderr && JSON.parse(result.stdout).source);
  }
});
