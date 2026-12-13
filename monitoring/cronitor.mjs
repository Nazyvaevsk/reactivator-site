import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const monitors = ['monitor', 'logs', 'delivery', 'telegram', 'outbox'];
const variable = key => 'MONITOR_CRONITOR_' + key.toUpperCase();
// Deliberately restrict values to single, case-sensitive URL path segments.
const segment = value => typeof value === 'string' && /^[A-Za-z0-9_~-][A-Za-z0-9_.~-]{0,254}$/.test(value);

export function configuration(env = process.env) {
  const key = env.MONITOR_CRONITOR_API_KEY;
  const ids = monitors.map(name => env[variable(name)]);
  const invalid = monitors.filter((_, i) => !segment(ids[i]) || ids[i] === key ||
    ids.indexOf(ids[i]) !== ids.lastIndexOf(ids[i])).map(variable);
  if (!segment(key)) invalid.unshift('MONITOR_CRONITOR_API_KEY');
  return { invalid };
}

// The ingestion service authenticates asynchronously. There is deliberately
// no "delivered" or "registered" result in this write-only adapter.
export function cronitor(transport) {
  const env = process.env;
  const { invalid } = configuration(env);
  const key = env.MONITOR_CRONITOR_API_KEY;
  const ids = new Map(monitors.map(name => [name, env[variable(name)]]));
  return async (name, down) => {
    if (!ids.has(name) || invalid.includes('MONITOR_CRONITOR_API_KEY') ||
        invalid.includes(variable(name))) return 'configuration_error';
    try {
      const url = 'https://cronitor.link/p/' + key + '/' + ids.get(name) + (down ? '?state=fail' : '');
      const response = await transport(url, {
        method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      if (response.status === 429) return 'rate_limited';
      return response.status === 200 && !response.redirected ? 'http_200_unverified' : 'http_error';
    } catch { return 'network_error'; }
  };
}

// Offline preflight: print variable names only. Never test or echo a key.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { invalid } = configuration();
  console.log(JSON.stringify({ syntaxOnly: true, invalid, registration: 'unverified' }));
  process.exitCode = invalid.length ? 2 : 0;
}
