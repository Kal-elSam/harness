// Child-process worker for launch-authority-processes.test.js: runs ONE authority operation against a shared HOME and prints one JSON line.
// `node --test` also loads helper files; without an operation argument this file does nothing, so it never counts as a test.
import { issueGrant, consumeGrant, settleGrant, reconcile } from '../../src/global/team/launch-authority.js';

const raw = process.argv[2];
if (raw) {
  const { op, ...args } = JSON.parse(raw);
  const operations = {
    issue: () => issueGrant(args),
    consume: () => consumeGrant(args),
    settle: () => settleGrant(args),
    // The launch-row lookup is injected as a constant: this helper simulates "no launch row exists" or "a launch row exists".
    reconcile: () => reconcile({ ...args, hasLaunchRow: async () => args.launch === true }),
  };
  try {
    const result = await operations[op]();
    console.log(JSON.stringify({ ok: true, grantId: result?.grantId ?? null, replayed: result?.replayed ?? false }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, code: error.code ?? 'error', message: String(error.message).slice(0, 200) }));
  }
}
