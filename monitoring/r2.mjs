import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { monitorOnce, printResult, reconcile, valid } from './alerts.mjs';
import { clientFor, migrate, r2Store } from './r2-store.mjs';
import { withStore } from './timeweb.mjs';

export async function runR2(action, id, env = process.env, requestHandler) {
  let client;
  try {
    client = clientFor(env, requestHandler);
    if (action === 'migrate') {
      return await withStore(valid, async state => {
        if (!state) return { error: 'local_state_missing' };
        // Promote the owner's existing analyzer checkpoint without polling.
        const v2 = state.version === 1
          ? { version: 2, snapshot: state, queue: [], checks: {}, pendingFail: [] } : state;
        return migrate(client, v2);
      });
    }
    if (action) {
      if (!['status', 'received', 'reviewed', 'retry'].includes(action)) return { error: 'invalid_action' };
      return await reconcile(action, id, r2Store(client, { mode: action === 'status' ? 'status' : 'manual' }));
    }
    return await monitorOnce({ store: r2Store(client) });
  } catch { return { error: 'monitor_configuration' }; }
  finally { client?.destroy(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  printResult(await runR2(process.argv[2], process.argv[3]).catch(() => ({ error: 'monitor_internal' })));
}
