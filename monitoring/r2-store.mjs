import { randomUUID } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { valid } from './alerts.mjs';

const bucket = 'reactivator-monitoring';
const object = { Bucket: bucket, Key: 'timeweb/262293/state.json' };
const maxBytes = 2 * 1024 * 1024;
const leaseMs = 105_000;
const timeout = 5000;

export function clientFor(env, requestHandler) {
  const endpoint = env.MONITOR_R2_ENDPOINT?.trim();
  const accessKeyId = env.MONITOR_R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.MONITOR_R2_SECRET_ACCESS_KEY?.trim();
  if (env.MONITOR_R2_BUCKET !== bucket || !accessKeyId || !secretAccessKey ||
      !/^https:\/\/[a-f0-9]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com\/?$/i.test(endpoint ?? '')) {
    throw new Error('configuration');
  }
  return new S3Client({
    region: 'auto', endpoint, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey },
    requestHandler, maxAttempts: 1, followRegionRedirects: false,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

const only = (v, names) => Object.keys(v).every(k => names.includes(k));
const natural = n => Number.isSafeInteger(n) && n >= 0;

// Fail closed on missing history, unknown fields or damaged outbox.
function checkState(s) {
  if (s?.version !== 2 || !s.snapshot || !valid(s) ||
      !only(s, ['version', 'snapshot', 'queue', 'checks', 'pendingFail']) ||
      !only(s.snapshot, ['version', 'at', 'lines', 'total', 'anchors', 'requests', 'records']) ||
      !s.snapshot.records.every(r => only(r, ['key', 'first', 'started', 'finished', 'failed', 'late', 'historical'])) ||
      new Set(s.snapshot.records.map(r => r.key)).size !== s.snapshot.records.length ||
      !Object.values(s.checks).every(v => only(v, ['down', 'streak'])) ||
      new Set(s.queue.map(q => q.id)).size !== s.queue.length ||
      !s.queue.every(q => only(q, ['id', 'type', 'phase', 'at',
        ...(q.type === 'commercial' ? ['counts', 'reviewed'] : ['down'])]))) throw new Error('invalid_state');
}

class StoreError extends Error {}

function tag(value) {
  if (typeof value !== 'string' || !/^"[^"\r\n]{1,128}"$/.test(value)) throw new StoreError('missing_etag');
  return value;
}

async function read(client) {
  const signal = AbortSignal.timeout(timeout);
  const res = await client.send(new GetObjectCommand(object), { abortSignal: signal });
  const chunks = [];
  let bytes = 0;
  try {
    if (res.ContentLength > maxBytes) throw new StoreError('size');
    for await (const part of res.Body) {
      bytes += part.length;
      if (bytes > maxBytes) throw new StoreError('size');
      chunks.push(part);
    }
  } finally { res.Body?.destroy?.(); }
  if (res.ContentLength != null && res.ContentLength !== bytes) throw new StoreError('truncated');
  const doc = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (doc.format !== 1 || !natural(doc.until) || !natural(doc.next) ||
      typeof doc.revision !== 'string' || !/^[a-f\d-]{36}$/.test(doc.revision)) throw new StoreError('format');
  checkState(doc.state);
  return { doc, etag: tag(res.ETag) };
}

async function write(client, state, until, next, etag) {
  checkState(state);
  // Unique revision avoids ABA even when the application state is unchanged.
  const body = Buffer.from(JSON.stringify({ format: 1, revision: randomUUID(), until, next, state }));
  if (body.length > maxBytes) throw new StoreError('size');
  const condition = etag === null ? { IfNoneMatch: '*' } : { IfMatch: tag(etag) };
  const res = await client.send(new PutObjectCommand({
    ...object, ...condition, Body: body, ContentType: 'application/json', CacheControl: 'no-store',
  }), { abortSignal: AbortSignal.timeout(timeout) });
  return tag(res.ETag);
}

function failure(err) {
  const code = err?.$metadata?.httpStatusCode;
  const reason = code === 409 || code === 412 ? 'conflict' : code === 404 ? 'missing' :
    err instanceof StoreError ? err.message : 'unavailable';
  return { error: 'monitor_storage', reason };
}

// Only this explicit migration path can create an object. It never overwrites.
export async function migrate(client, state) {
  try {
    checkState(state);
    const etag = await write(client, state, 0, 0, null);
    const result = await read(client);
    if (result.etag !== etag || JSON.stringify(result.doc.state) !== JSON.stringify(state)) {
      throw new StoreError('verification');
    }
    return { migrated: true, queued: state.queue.length };
  } catch (err) { return failure(err); }
}

export function r2Store(client, { clock = Date.now, mode = 'cycle' } = {}) {
  return async (_validate, work) => {
    try {
      const { doc, etag } = await read(client);
      if (mode === 'status') return await work(doc.state, () => { throw new StoreError('read_only'); });
      const started = clock();
      if (doc.until > started || (mode === 'cycle' && doc.next > started)) return { skipped: 'busy' };
      const until = started + leaseMs;
      const next = mode === 'cycle' ? started + 110_000 : doc.next;
      const assertActive = () => {
        const now = clock();
        if (now < started || now + timeout + 1000 >= until) throw new StoreError('lease_expired');
      };
      let current = await write(client, doc.state, until, next, etag);
      let committed = JSON.stringify(doc.state);
      const outcome = await work(doc.state, async state => {
        assertActive();
        const serialized = JSON.stringify(state);
        if (serialized === committed) return;
        current = await write(client, state, until, next, current);
        committed = serialized;
        assertActive();
      }, assertActive);
      // Never release on error: an ambiguous PUT may already have committed.
      // Release only the last persisted value, conditionally, not a mutable draft.
      assertActive();
      await write(client, JSON.parse(committed), 0, next, current);
      return outcome;
    } catch (err) { return failure(err); }
  };
}
