import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validState } from './analyze.mjs';
import { withStore, poll } from './timeweb.mjs';
import { channels, components } from './channels.mjs';

const limit = 128;
const optional = ['site', 'bot', 'chat', 'r2'];
const codes = ['monitor', 'delivery', 'outbox', 'logs', 'telegram', ...optional];
const idOK = id => typeof id === 'string' && /^[a-f0-9]{12}$/.test(id);
const timeOK = n => Number.isSafeInteger(n) && n >= 0 && n <= 8640000000000000;
const empty = () => ({ version: 2, snapshot: null, queue: [], checks: {}, pendingFail: [] });
export function valid(s) {
  if (validState(s)) return true;
  return s?.version === 2 && (s.snapshot === null || validState(s.snapshot)) &&
    Array.isArray(s.pendingFail) && s.pendingFail.length <= codes.length &&
    s.pendingFail.every(k => codes.includes(k)) &&
    s.checks && typeof s.checks === 'object' && !Array.isArray(s.checks) &&
    Object.entries(s.checks).every(([k, v]) => Object.hasOwn(components, k) &&
      typeof v?.down === 'boolean' && [0, 1].includes(v.streak)) &&
    Array.isArray(s.queue) && s.queue.length <= limit &&
    s.queue.every(q => idOK(q?.id) && timeOK(q.at) && ['ready', 'uncertain', 'sent'].includes(q.phase) &&
      (q.type === 'commercial' ? Array.isArray(q.counts) && q.counts.length === 4 &&
        q.counts.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 16384) &&
        typeof q.reviewed === 'boolean' : Object.hasOwn(components, q.type) && typeof q.down === 'boolean'));
}

function enqueue(s, at, fields) {
  s.queue.push({ id: randomUUID().slice(0, 13).replace('-', ''), at, phase: 'ready', ...fields });
}

function observe(s, key, healthy, now) {
  const check = s.checks[key] ??= { down: false, streak: 0 };
  if (healthy !== check.down) check.streak = 0;
  else if (++check.streak === 2) {
    check.down = !healthy;
    check.streak = 0;
    enqueue(s, now, { type: key, down: check.down });
  }
}

function compact(s) {
  s.queue = s.queue.filter(q => q.phase !== 'sent' || (q.type === 'commercial' && !q.reviewed));
}

const publicType = k => k === 'healthchecks' ? 'cronitor_http' : k;

function summary(s) {
  return {
    waiting: s.queue.filter(q => q.phase === 'ready').length,
    uncertain: s.queue.filter(q => q.phase === 'uncertain').map(q => q.id),
    review: s.queue.filter(q => q.type === 'commercial' && !q.reviewed).map(q => q.id),
    down: Object.keys(s.checks).filter(k => s.checks[k].down).map(publicType),
    backupHttpPending: s.pendingFail.length,
    registration: 'unverified', emailDelivery: 'unverified',
  };
}

// Explicit local reconciliation only. Never repeats any customer operation.
export function reconcile(action, id, store = withStore) {
  return store(valid, async (s, save) => {
    if (s?.version !== 2) return { error: 'no_outbox' };
    if (action === 'status') {
      return { ...summary(s), items: s.queue.map(q => ({
        id: q.id, type: publicType(q.type), phase: q.phase,
        ...(q.type === 'commercial' ? { counts: q.counts, reviewed: q.reviewed } : { down: q.down }),
        omsk: new Date(q.at).toLocaleString('ru-RU', { timeZone: 'Asia/Omsk' }),
      })) };
    }
    const item = s.queue.find(q => q.id === id);
    if (!item || !idOK(id)) return { error: 'unknown_id' };
    if (action === 'reviewed' && item.type === 'commercial') item.reviewed = true;
    else if (item.phase === 'uncertain' && ['received', 'retry'].includes(action)) {
      item.phase = action === 'received' ? 'sent' : 'ready';
    } else return { error: 'invalid_action' };
    compact(s);
    await save(s);
    return summary(s);
  });
}

// pendingFail tracks HTTP retries only, never a delivery acknowledgement.
// Preserve the order of failure and recovery across transport outages.
async function signal(s, states, ping, save) {
  for (const [key, down] of Object.entries(states)) {
    if (down && !s.pendingFail.includes(key)) s.pendingFail.push(key);
  }
  await save(s);
  const results = await Promise.all(Object.keys(states).map(async key => {
    const down = s.pendingFail.includes(key);
    const result = await ping(key, down);
    if (down && result === 'http_200_unverified') s.pendingFail = s.pendingFail.filter(k => k !== key);
    return [key, { signal: down ? 'fail' : 'tick', result }];
  }));
  await save(s);
  return Object.fromEntries(results);
}

async function flush(s, api, save) {
  // Write the uncertainty marker BEFORE the non-idempotent call. A hard stop
  // after acceptance must not cause automatic replay of a Telegram message.
  const batch = s.queue.filter(q => q.phase === 'ready').slice(0, 4);
  for (const item of batch) {
    item.phase = 'uncertain';
    await save(s);
    const outcome = await api.telegram(item);
    if (outcome === 'accepted') item.phase = 'sent';
    if (outcome === 'rejected') item.phase = 'ready';
    compact(s);
    await save(s);
    if (outcome !== 'accepted') break;
  }
}

// Optional probes supply only booleans. Missing observations never imply recovery.
export function monitorOnce({ transport = fetch, clock = Date.now, observations = {}, store = withStore } = {}) {
  return store(valid, async (previous, save, assertActive = () => {}) => {
    const s = previous?.version === 2 ? previous : { ...empty(), snapshot: previous };
    const api = channels((...args) => {
      assertActive();
      return transport(...args);
    });
    // Reserve space for a commercial batch and at most one transition per check.
    // Stop consuming the log cursor before capacity is exhausted.
    const full = s.queue.length + Object.keys(components).length + 1 > limit;
    const result = full ? null : await poll(s.snapshot, transport, clock);
    const now = clock();
    const report = result?.report;
    if (result?.state) s.snapshot = result.state;
    const c = report?.delivery.changes;
    if (c) {
      const counts = [c.messageUnconfirmed, c.photoPossiblyPartial, c.incomplete, c.processingErrors];
      if (counts.some(Boolean)) enqueue(s, now, { type: 'commercial', counts, reviewed: false });
    }
    if (!full) {
      observe(s, 'logs', report.source.status === 'ok', now);
      for (const key of optional) {
        if (typeof observations[key] === 'boolean') observe(s, key, observations[key], now);
      }
    }
    // Only five configured destinations. Fold optional probe incidents and
    // legacy pending flags into Monitor without creating new Cronitor monitors.
    const extraDown = optional.some(k => s.checks[k]?.down || s.pendingFail.includes(k));
    s.pendingFail = s.pendingFail.filter(k => !optional.includes(k));
    const states = {
      monitor: full || extraDown, logs: full || s.checks.logs.down,
      delivery: s.queue.some(q => q.type === 'commercial' && !q.reviewed),
    };
    // signal commits cursor, incidents and pending failure flags together
    // before the first external call. No dependency on Telegram availability.
    const backup = await signal(s, states, api.ping, save);
    const botOK = await api.telegram() === 'accepted';
    if (!full) observe(s, 'telegram', botOK, now);
    await save(s);
    if (botOK) await flush(s, api, save);
    const channel = await signal(s, {
      telegram: s.checks.telegram?.down ?? false,
      outbox: full || s.queue.some(q => q.phase !== 'sent'),
    }, api.ping, save);
    const cronitor = { ...backup, ...channel };
    const httpFailed = Object.values(cronitor).some(p => p.result !== 'http_200_unverified');
    if (!full) {
      const before = s.queue.length;
      observe(s, 'healthchecks', !httpFailed, now);
      await save(s);
      if (botOK && before === 0 && s.queue.length) await flush(s, api, save);
    }
    return {
      ...(report ?? { source: { status: 'unavailable', reason: 'queue_full' } }),
      notifications: { ...summary(s), full, cronitor, httpFailed, botOK },
    };
  });
}

export function printResult(output) {
  console.log(JSON.stringify(output));
  const n = output.notifications;
  process.exitCode = output.error || output.source?.status === 'unavailable' ? 2 :
    n && (n.httpFailed || !n.botOK || n.down.length || n.waiting || n.uncertain.length ||
      n.review.length || output.source.status === 'degraded') ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , action, id] = process.argv;
  printResult(await (action ? reconcile(action, id) : monitorOnce()).catch(() => ({ error: 'internal' })));
}
