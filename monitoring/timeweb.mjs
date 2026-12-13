import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, rename, unlink, lstat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { analyze, validState } from './analyze.mjs';

const endpoint = 'https://api.timeweb.cloud/api/v1/apps/262293/logs';
const maxBytes = 8 * 1024 * 1024;
const unavailable = reason => ({ source: { status: 'unavailable', reason }, delivery: { status: 'unknown' } });

async function fetchSnapshot(token, transport) {
  const signal = AbortSignal.timeout(15_000);
  try {
    const response = await transport(endpoint, {
      method: 'GET', redirect: 'error', cache: 'no-store', signal,
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    });
    if (response.status !== 200 || Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) return { reason: 'authorization' };
      if (response.status === 429) return { reason: 'rate_limited' };
      return { reason: response.status === 200 ? 'oversize' : 'http_error' };
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) return { reason: 'oversize' };
      chunks.push(chunk);
    }
    try {
      return { payload: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) };
    } catch { return { reason: 'invalid_json' }; }
  } catch { return { reason: signal.aborted ? 'timeout' : 'network' }; }
}

async function readState(file, validate) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('unsafe_state');
    const state = JSON.parse(await readFile(file, 'utf8'));
    if (!validate(state)) throw new Error('invalid_state');
    return state;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function replaceState(file, state) {
  const data = JSON.stringify(state);
  if (Buffer.byteLength(data) > 2 * 1024 * 1024) throw new Error('capacity');
  const tmp = file + '.' + randomUUID() + '.tmp';
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally { await handle.close(); }
    await rename(tmp, file);
    if (process.platform === 'linux') {
      const parent = await open(join(file, '..'), 'r');
      try { await parent.sync(); } finally { await parent.close(); }
    }
  } finally { await unlink(tmp).catch(() => {}); }
}

// Kernel mutex serializes stale marker recovery. No TCP port, no request handler.
// Use only on one machine in one OS namespace, with a private local directory.
export async function withStore(validate, work) {
  const dir = process.env.REACTIVATOR_MONITOR_DIR;
  if (!dir || !isAbsolute(dir)) return unavailable('configuration');
  const file = join(dir, 'timeweb-262293.json');
  const lock = file + '.lock';
  const guard = createServer(socket => socket.destroy());
  let owned = false;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (!info.isDirectory() || (process.platform !== 'win32' &&
        (info.uid !== process.getuid() || (info.mode & 0o077)))) return unavailable('unsafe_directory');
    const name = 'reactivator-' + createHash('sha256').update(await realpath(dir)).digest('hex').slice(0, 32);
    guard.listen(process.platform === 'win32' ? '\\\\.\\pipe\\' + name : '\0' + name);
    await once(guard, 'listening');
    try {
      const marker = await lstat(lock);
      if (!marker.isFile() || marker.size > 64) return unavailable('locked');
      const pid = await readFile(lock, 'utf8');
      if (!/^[1-9]\d{0,8}$/.test(pid)) return unavailable('locked');
      try { process.kill(Number(pid), 0); return unavailable('locked'); }
      catch (err) { if (err.code !== 'ESRCH') return unavailable('locked'); }
      await unlink(lock);
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    // Publish only a fully written marker, never an empty lock after a crash.
    const tmp = lock + '.' + randomUUID();
    const handle = await open(tmp, 'wx', 0o600);
    try {
      try { await handle.writeFile(String(process.pid)); } finally { await handle.close(); }
      await rename(tmp, lock);
      owned = true;
    } finally { await unlink(tmp).catch(() => {}); }
    const previous = await readState(file, validate);
    let committed = JSON.stringify(previous);
    return await work(previous, async state => {
      if (!validate(state)) throw new Error('invalid_state');
      const data = JSON.stringify(state);
      if (data === committed) return;
      await replaceState(file, state);
      committed = data;
    });
  } catch (err) {
    return unavailable(['EEXIST', 'EADDRINUSE'].includes(err?.code) ? 'locked' : 'state_io');
  }
  finally {
    if (owned) await unlink(lock).catch(() => {});
    if (guard.listening) await new Promise(done => guard.close(done));
  }
}

export async function poll(previous, transport, clock) {
  const token = process.env.TIMEWEB_API_TOKEN?.trim();
  if (!token) return { report: unavailable('configuration') };
  const snapshot = await fetchSnapshot(token, transport);
  if (snapshot.reason) return { report: unavailable(snapshot.reason) };
  const now = clock();
  if (previous && previous.at > now) return { report: unavailable('clock') };
  try { return analyze(snapshot.payload, previous, now); }
  catch (err) { return { report: unavailable(err.message === 'snapshot_capacity' ? 'capacity' : 'invalid_snapshot') }; }
}

// Never let the legacy CLI discard an active outbox or advance its cursor.
export async function runOnce({ transport = fetch, clock = Date.now } = {}) {
  return withStore(validState, async (previous, save) => {
    const result = await poll(previous, transport, clock);
    if (result.state) await save(result.state);
    return result.report;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const report = await runOnce().catch(() => unavailable('internal'));
  console.log(JSON.stringify(report));
  process.exitCode = report.source.status === 'unavailable' ? 2 :
    report.source.status !== 'ok' || ['unconfirmed', 'unknown'].includes(report.delivery.status) ? 1 : 0;
}
