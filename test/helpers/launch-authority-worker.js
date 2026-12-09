// Child-process worker for launch-authority-processes.test.js: runs ONE authority operation against a shared HOME and prints one JSON line.
// It forwards only the documented production parameters (never the internal test seams or any cost). The lock always uses the real clock.
// `node --test` also loads helper files; without an operation argument this file does nothing, so it never counts as a test.
import { setTimeout as delay } from 'node:timers/promises';
import { issueGrant, consumeGrant, settleGrant, reconcile } from '../../src/global/team/launch-authority.js';

const pick = (source, keys) => Object.fromEntries(keys.filter(key => source[key] !== undefined).map(key => [key, source[key]]));
const raw = process.argv[2];
if (raw) {
  const { op, ...args } = JSON.parse(raw);
  const operations = {
    issue: () => issueGrant(pick(args, ['homeDir', 'binding', 'now', 'ttlMs', 'requestId'])),
    consume: () => consumeGrant(pick(args, ['homeDir', 'grantId', 'request', 'now', 'executionId', 'maxRunMs'])),
    settle: () => settleGrant(pick(args, ['homeDir', 'grantId', 'outcome', 'observed', 'now'])),
    // The launch-row lookup is injected as a constant ("no launch row" or "a launch row exists"), optionally slow: it runs outside the lock.
    reconcile: () => reconcile({ ...pick(args, ['homeDir', 'now']), hasLaunchRow: async () => { if (args.delayMs) await delay(args.delayMs); return args.launch === true; } }),
  };
  try {
    const result = await operations[op]();
    console.log(JSON.stringify({ ok: true, grantId: result?.grantId ?? null, replayed: result?.replayed ?? false, released: result?.released?.length ?? null, finishedAt: Date.now() }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, code: error.code ?? 'error', message: String(error.message).slice(0, 200), finishedAt: Date.now() }));
  }
}
