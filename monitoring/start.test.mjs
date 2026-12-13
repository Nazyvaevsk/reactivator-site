import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { supervise } from './start.mjs';

function fixture() {
  const f = { timers: new Map(), calls: [], events: new EventEmitter(), signals: [], logs: [], now: 0 };
  f.run = ms => {
    const entry = Array.from(f.timers).find(([,delay]) => delay === ms);
    assert.ok(entry, 'missing timer ' + ms);
    f.timers.delete(entry[0]);
    f.now += ms;
    entry[0]();
  };
  supervise({
    env: { PATH: 'test', MONITOR_R2_SECRET_ACCESS_KEY: randomUUID(), TIMEWEB_API_TOKEN: randomUUID(),
      TELEGRAM_TOKEN: randomUUID(), R2_ACCESS_KEY_ID: randomUUID(), PORT: '3000' },
    launch(cmd, args, opts) {
      if (f.failSpawn) throw Error('simulated launch error');
      const child = Object.assign(new EventEmitter(), { pid: f.calls.length + 1 });
      f.calls.push({ cmd, args, opts, child });
      return child;
    },
    lowerPriority() {}, send(child, sig) { f.signals.push([child.pid, sig]); },
    now: () => f.now, events: f.events, later(fn, ms) { f.timers.set(fn, ms); return fn; },
    cancel(fn) { f.timers.delete(fn); }, finish(code) { f.code = code; }, log(s) { f.logs.push(s); },
  });
  return f;
}

test('npm start first; environment isolated; no concurrent workers; cadence includes elapsed time', () => {
  const f = fixture();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].cmd, 'npm');
  assert.deepEqual(f.calls[0].args, ['start']);
  assert.deepEqual(Object.keys(f.calls[0].opts.env), ['PATH', 'TELEGRAM_TOKEN', 'R2_ACCESS_KEY_ID', 'PORT']);
  f.run(0);
  const worker = f.calls[1];
  assert.deepEqual(Object.keys(worker.opts.env), ['PATH', 'MONITOR_R2_SECRET_ACCESS_KEY', 'TIMEWEB_API_TOKEN']);
  assert.ok(worker.args.includes('--max-old-space-size=128'));
  assert.deepEqual([...f.timers.values()], [95000]);
  f.now += 2300;
  worker.child.emit('exit', 1);
  f.run(117700);
  assert.equal(f.calls.length, 3);
  assert.equal(f.signals.length, 0);
});

test('bounded crash backoff and recovery never restart the site', () => {
  const f = fixture();
  f.run(0);
  for (const delay of [120000, 240000, 480000, 900000, 900000]) {
    f.calls.at(-1).child.emit('exit', null, 'SIGKILL');
    f.run(delay);
  }
  f.calls.at(-1).child.emit('exit', 0);
  f.run(120000);
  assert.equal(f.calls.filter(c => c.cmd === 'npm').length, 1);
  assert.deepEqual(f.signals, []);
});

test('failed spawn and stuck worker do not signal the web process', () => {
  const f = fixture();
  f.failSpawn = true;
  f.run(0);
  f.failSpawn = false;
  f.run(120000);
  f.run(95000);
  assert.deepEqual(f.signals, [[2, 'SIGKILL']]);
  assert.equal(f.timers.size, 0);
  f.calls[1].child.emit('exit', null);
  f.run(240000);
  assert.equal(f.calls.length, 3);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(signal + ' forwards to both groups and disables future cycles', () => {
    const f = fixture();
    f.run(0);
    f.events.emit(signal);
    f.events.emit(signal);
    assert.deepEqual(f.signals, [[2, signal], [1, signal]]);
    f.calls[1].child.emit('exit', null);
    f.calls[0].child.emit('exit', null);
    assert.equal(f.timers.size, 0);
    assert.equal(f.code, 0);
  });
}

test('site failure stops scheduling and preserves npm exit code', () => {
  const f = fixture();
  f.calls[0].child.emit('exit', 17);
  assert.equal(f.timers.size, 0);
  assert.equal(f.code, 17);
});

test('separate OS processes: terminated worker is replaced while same site process stays alive',
  { timeout: 10000 }, async t => {
    const events = new EventEmitter();
    const children = [];
    const progress = new EventEmitter();
    t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
    supervise({
      env: {}, events, log() {}, lowerPriority() {}, send: child => child.kill(),
      later: (fn, ms) => setTimeout(fn, ms === 120000 ? 10 : ms),
      finish: code => progress.emit('finished', code),
      launch() {
        const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'],
          { env: {}, stdio: 'ignore', windowsHide: true });
        children.push(child);
        if (children.length > 1) child.once('spawn', () => progress.emit('spawn', child));
        return child;
      },
    });
    const site = children[0];
    await once(progress, 'spawn');
    const replacement = once(progress, 'spawn');
    children[1].kill();
    const [worker] = await replacement;
    assert.notEqual(worker.pid, children[1].pid);
    assert.equal(site.exitCode, null);
    assert.equal(site.signalCode, null);
    const finished = once(progress, 'finished');
    events.emit('SIGTERM');
    await finished;
  });
