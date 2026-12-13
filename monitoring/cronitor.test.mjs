import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configuration, cronitor } from './cronitor.mjs';
import { environments } from './start.mjs';

const names = ['monitor', 'logs', 'delivery', 'telegram', 'outbox'];
const variables = ['api_key', ...names].map(x => 'MONITOR_CRONITOR_' + x.toUpperCase());
function setup(t) {
  const env = {};
  for (const key of variables) {
    const old = process.env[key];
    env[key] = 'MixedCase_' + randomUUID();
    process.env[key] = env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  return env;
}

test('exactly five case-sensitive destinations, tick and fail, fixed HTTPS without redirects or payload', async t => {
  const env = setup(t);
  const requests = [];
  const ping = cronitor(async (url, options) => {
    requests.push({ url, options });
    return new Response('OK');
  });
  for (const name of names) {
    for (const down of [false, true]) {
      assert.equal(await ping(name, down), 'http_200_unverified');
      const { url, options } = requests.at(-1);
      assert.ok(url === 'https://cronitor.link/p/' + env.MONITOR_CRONITOR_API_KEY + '/' +
        env['MONITOR_CRONITOR_' + name.toUpperCase()] + (down ? '?state=fail' : ''));
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(options.cache, 'no-store');
      assert.ok(options.signal instanceof AbortSignal && !options.body && !options.headers);
    }
  }
  assert.equal(await ping('other', false), 'configuration_error');
  assert.equal(requests.length, 10);
});

test('reject full URLs, traversal, duplicate keys and absent secrets before transport', async t => {
  const env = setup(t);
  let calls = 0;
  const request = async () => { calls++; return new Response('OK'); };
  for (const bad of ['', ' ', '../x', '..', 'https://example.invalid/', 'X?state=fail', 'x%2Fy',
    'id#x', 'name\n', 'x\\y', 'a'.repeat(256), env.MONITOR_CRONITOR_API_KEY, env.MONITOR_CRONITOR_LOGS]) {
    process.env.MONITOR_CRONITOR_OUTBOX = bad;
    assert.equal(await cronitor(request)('outbox', true), 'configuration_error');
  }
  delete process.env.MONITOR_CRONITOR_API_KEY;
  assert.equal(await cronitor(request)('monitor', false), 'configuration_error');
  assert.equal(calls, 0);
  assert.ok(configuration({}).invalid.length === 6);
});

test('response text, status errors and exceptions cannot prove registration or expose URLs', async t => {
  const env = setup(t);
  for (const [status, result] of [[200, 'http_200_unverified'], [301, 'http_error'], [403, 'http_error'],
    [429, 'rate_limited'], [503, 'http_error'], [0, 'network_error']]) {
    const ping = cronitor(async url => {
      if (!status) throw Error(url);
      return new Response(env.MONITOR_CRONITOR_API_KEY, { status });
    });
    assert.equal(await ping('delivery', true), result);
  }
});

test('offline configuration checker prints no credentials and supervisor isolates all six variables', t => {
  const env = setup(t);
  assert.deepEqual(environments(env).site, {});
  assert.ok(variables.every(k => environments(env).monitor[k] === env[k]));
  for (const ok of [true, false]) {
    if (!ok) delete env.MONITOR_CRONITOR_LOGS;
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./cronitor.mjs', import.meta.url))],
      { env, encoding: 'utf8', timeout: 5000 });
    assert.ok(!child.stderr && Object.values(env).every(value => !child.stdout.includes(value)));
    assert.equal(child.status, ok ? 0 : 2);
    assert.deepEqual(JSON.parse(child.stdout), { syntaxOnly: true,
      invalid: ok ? [] : ['MONITOR_CRONITOR_LOGS'], registration: 'unverified' });
  }
});
