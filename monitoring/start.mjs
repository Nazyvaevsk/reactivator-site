import { spawn } from 'node:child_process';
import { setPriority } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const period = 120_000;
const worker = fileURLToPath(new URL('./r2.mjs', import.meta.url));
const monitorKey = k => k.startsWith('MONITOR_') || k === 'TIMEWEB_API_TOKEN' || k === 'REACTIVATOR_MONITOR_DIR';
const base = ['PATH', 'HOME', 'LANG', 'TZ', 'TMPDIR', 'SystemRoot', 'TEMP', 'TMP', 'NODE_EXTRA_CA_CERTS'];
export function environments(env) {
  const entries = Object.entries(env);
  return {
    site: Object.fromEntries(entries.filter(([k]) => !monitorKey(k))),
    monitor: Object.fromEntries(entries.filter(([k]) => monitorKey(k) || base.includes(k))),
  };
}

// Debian container entry point. Keep the existing npm lifecycle, including prestart.
export function supervise({
  launch = spawn, events = process, env = process.env, later = setTimeout, cancel = clearTimeout,
  now = Date.now, finish = code => { process.exitCode = code; },
  log = status => console.info(JSON.stringify({ event: 'monitor_cycle', status })),
  lowerPriority = pid => setPriority(pid, 10),
  send = (child, signal) => process.kill(-child.pid, signal),
} = {}) {
  const vars = environments(env);
  const site = launch('npm', ['start'], { env: vars.site, detached: true, stdio: 'inherit' });
  let job, timer, deadline, killTimer, stopping = false, crashes = 0, siteDone = false;
  const stopChild = (child, signal) => {
    if (child?.pid) {
      try { send(child, signal); }
      catch { try { child.kill(signal); } catch { /* already gone */ } }
    }
  };
  function stop(signal) {
    if (stopping) return;
    stopping = true;
    cancel(timer);
    cancel(deadline);
    stopChild(job, signal);
    stopChild(site, signal);
    killTimer = later(() => {
      stopChild(job, 'SIGKILL');
      stopChild(site, 'SIGKILL');
    }, 10_000);
    killTimer.unref?.();
  }
  const term = () => stop('SIGTERM');
  const interrupt = () => stop('SIGINT');
  events.on('SIGTERM', term);
  events.on('SIGINT', interrupt);
  function cleanup() {
    if (siteDone && !job) {
      cancel(killTimer);
      events.off('SIGTERM', term);
      events.off('SIGINT', interrupt);
    }
  }
  function endSite(code) {
    if (siteDone) return;
    siteDone = true;
    finish(stopping ? 0 : (code ?? 1));
    stop('SIGTERM');
    cleanup();
  }
  site.once('error', () => endSite(1));
  site.once('exit', endSite);

  function cycle() {
    if (stopping || job) return;
    const started = now();
    let done = false;
    function ended(code) {
      if (done) return;
      done = true;
      cancel(deadline);
      job = undefined;
      if (stopping) return cleanup();
      const crashed = code !== 0 && code !== 1 && code !== 2;
      crashes = crashed ? Math.min(crashes + 1, 4) : 0;
      const delay = crashed ? Math.min(period * 2 ** (crashes - 1), 900_000)
        : Math.max(15_000, period - (now() - started));
      log(crashed ? 'crashed' : ['cycle_complete_unverified', 'attention', 'unavailable'][code]);
      timer = later(cycle, delay);
    }
    try {
      job = launch(process.execPath, ['--max-old-space-size=128', worker],
        { env: vars.monitor, detached: true, stdio: 'ignore' });
    } catch { return ended(null); }
    job.once('error', () => ended(null));
    job.once('exit', ended);
    try { if (job.pid) lowerPriority(job.pid); } catch { /* optional niceness */ }
    deadline = later(() => stopChild(job, 'SIGKILL'), 95_000);
  }
  timer = later(cycle, 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) supervise();
