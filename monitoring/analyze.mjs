import { createHash } from 'node:crypto';

const MAX_REQUESTS = 8192;
const INCOMPLETE_MS = 120_000;
const MAX_POLL_GAP_MS = 600_000;
const stages = new Set(['telegram-message', 'telegram-photo', 'relay-message', 'relay-photo']);
const failures = new Set(['application_telegram_failed', 'application_relay_failed']);
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 32);
const validKey = key => typeof key === 'string' && /^[a-f0-9]{32}$/.test(key);
const natural = n => Number.isSafeInteger(n) && n >= 0;

// Reject unknown state instead of silently resetting the baseline after corruption.
export function validState(s) {
  return s?.version === 1 && natural(s.at) && natural(s.total) && natural(s.lines) &&
    [s.anchors, s.requests].every(a => Array.isArray(a) && a.length <= 64 && a.every(validKey)) &&
    Array.isArray(s.records) && s.records.length <= MAX_REQUESTS &&
    s.records.every(r => validKey(r?.key) && natural(r.first) && r.first <= s.at &&
      ['started', 'finished', 'failed', 'late', 'historical'].every(k => typeof r[k] === 'boolean'));
}

// Parse one flat JSON event per line. Never search inside a malformed object
// for a second object or use untrusted fields as output labels.
function eventFrom(line) {
  const start = line.indexOf('{');
  if (start < 0 || !line.includes('"application')) return null;
  const end = line.lastIndexOf('}');
  if (end < start || end - start > 4096) return false;
  let e;
  try { e = JSON.parse(line.slice(start, end + 1)); }
  catch { return false; }
  if (e.event !== 'application_start' && e.event !== 'application' && !failures.has(e.event)) return null;
  if (typeof e.requestId !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(e.requestId)) return false;
  if (e.event === 'application' && (!Number.isInteger(e.status) || e.status < 100 || e.status > 599 ||
      typeof e.stage !== 'string' || !/^[a-z-]{1,48}$/.test(e.stage))) return false;
  if (failures.has(e.event) && !stages.has(e.stage)) return false;
  return e;
}

export function analyze(payload, previous, now) {
  const lines = payload?.app_logs;
  const total = payload?.meta?.total;
  if (!Array.isArray(lines) || !natural(total) || lines.length > 50_000 ||
      !lines.every(line => typeof line === 'string')) throw new Error('invalid_snapshot');
  const groups = new Map();
  const samples = new Set();
  const stats = { starts: 0, pairs: 0, completed: 0, ordinary4xx: 0, failures: 0,
    photoFailures: 0, networkFailures: 0, upstreamErrors: 0, other5xx: 0, duplicates: 0, malformed: 0 };
  for (const line of lines) {
    samples.add(hash(line));
    const e = eventFrom(line);
    if (e === false) stats.malformed++;
    if (!e) continue;
    const key = hash(e.requestId);
    if (!groups.has(key)) groups.set(key, {});
    const group = groups.get(key);
    const field = e.event === 'application_start' ? 'start' : e.event === 'application' ? 'end' : 'error';
    if (group[field]) {
      stats.duplicates++;
      if (group[field].stage !== e.stage || group[field].status !== e.status || group[field].kind !== e.kind) {
        stats.malformed++;
        // Prefer the failed result when terminals conflict.
        if ((group[field].status ?? 0) >= (e.status ?? 0)) continue;
      }
    }
    group[field] = e;
  }
  if (groups.size > MAX_REQUESTS) throw new Error('snapshot_capacity');

  const initial = previous === null;
  const records = new Map(previous?.records.map(({ key, first, started, finished, failed, late, historical }) =>
    [key, { key, first, started, finished, failed, late, historical }]));
  const gaps = [];
  if (total !== lines.length) gaps.push('count_mismatch');
  if (previous) {
    if (total < previous.total || lines.length < previous.lines) gaps.push('history_shrank');
    if (now - previous.at > MAX_POLL_GAP_MS) gaps.push('poll_delay');
    if ((previous.lines && !previous.anchors.some(key => samples.has(key))) ||
        (previous.requests.length && !previous.requests.some(key => groups.has(key)))) gaps.push('no_overlap');
  }

  const changes = { messageUnconfirmed: 0, photoPossiblyPartial: 0, incomplete: 0,
    lateFinished: 0, processingErrors: 0, completedRequests: 0 };
  for (const [key, { start, end, error }] of groups) {
    const old = records.get(key);
    const r = old ?? { key, first: now, started: false, finished: false,
      failed: false, late: false, historical: initial };
    const failure = error ?? (end?.status >= 500 && stages.has(end.stage) ? end : null);
    // A request already in flight at startup may have a NEW outcome later.
    if (!initial && !r.finished && !r.failed && (end || error)) r.historical = false;
    if (start) stats.starts++;
    if (start && end) stats.pairs++;
    if (end?.status === 200 && end.stage === 'complete') stats.completed++;
    if ([400, 403, 409, 429].includes(end?.status)) stats.ordinary4xx++;
    if (failure) {
      stats.failures++;
      const photo = failure.stage.endsWith('-photo');
      if (photo) stats.photoFailures++;
      if (error?.kind === 'network') stats.networkFailures++;
      if (error?.kind === 'response') stats.upstreamErrors++;
      if (!r.failed && !r.historical) {
        if (photo) changes.photoPossiblyPartial++;
        else changes.messageUnconfirmed++;
      }
      r.failed = true;
    } else if (end?.status >= 500) {
      stats.other5xx++;
      if (!r.finished && !r.historical && !r.failed) changes.processingErrors++;
    }
    if (start) r.started = true;
    if (end && !r.finished) {
      if (r.late) changes.lateFinished++;
      if (!r.historical && !r.failed && end.stage === 'complete' && end.status === 200) {
        changes.completedRequests++;
      }
      r.finished = true;
    }
    // Keep visible IDs at the back, even when the API returns newest first.
    records.delete(key);
    records.set(key, r);
  }
  let evicted = 0;
  while (records.size > MAX_REQUESTS) {
    const oldest = records.values().next().value;
    if (!oldest.finished && !oldest.failed && !oldest.late && !oldest.historical &&
        !gaps.includes('pending_evicted')) gaps.push('pending_evicted');
    records.delete(oldest.key);
    evicted++;
  }
  let pending = 0;
  for (const r of records.values()) {
    if (r.historical || r.finished || r.failed || !r.started || r.late) continue;
    if (now - r.first >= INCOMPLETE_MS) {
      r.late = true;
      changes.incomplete++;
    } else pending++;
  }
  const source = { status: gaps.length || stats.malformed ? 'degraded' : 'ok',
    gaps, lines: lines.length, total, baseline: initial, evicted };
  const status = initial ? 'baseline' : changes.messageUnconfirmed || changes.photoPossiblyPartial
    ? 'unconfirmed' : changes.incomplete || changes.processingErrors ? 'unknown'
    : changes.completedRequests ? 'request_completed' : 'no_new_evidence';
  return {
    report: { source, snapshot: stats, delivery: { status, pending, changes } },
    state: { version: 1, at: now, lines: lines.length, total,
      anchors: Array.from(samples).sort().slice(0, 64),
      requests: Array.from(groups.keys()).sort().slice(0, 64), records: Array.from(records.values()) },
  };
}
