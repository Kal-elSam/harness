// Child-process runner (node --experimental-strip-types --import ./register-loader.mjs). It loads the UNMODIFIED
// integrations/claude-code/kairo-router/hooks/register.ts, drives one Agent launch through the registered handlers and
// prints what the hook did as JSON. The route answer it serves to process.run is the file named by T0_ROUTE_ANSWER
// (a captured real core answer or a labeled fixture); every other kairo subcommand gets a neutral success.
import { readFileSync } from 'node:fs';
const answerPath = process.env.T0_ROUTE_ANSWER;
if (!answerPath) process.exit(0); // collected by `node --test` as a file; nothing to do without an answer
const { register } = await import(process.env.T0_REGISTER_TS);
const answer = JSON.parse(readFileSync(answerPath, 'utf8'));
const handlers = [];
register((name, opts, fn) => { if (typeof opts === 'function') { fn = opts; opts = {}; } handlers.push({ name, opts: opts ?? {}, fn }); }, {});
const runs = [], toasts = [];
const ok = stdout => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
const $ = {
  env: { get: async name => (name === 'HOME' ? process.env.T0_HOME : undefined) },
  fs: { read: async () => { throw new Error('ENOENT'); } },
  clock: { now: async () => Date.now() },
  plugin: { root: '/nonexistent' },
  process: { run: async (argv, options) => {
    runs.push({ argv, options });
    const sub = argv[2];
    // S122: the hook negotiates first. The captured core answer is a LEGACY route answer, so the negotiated read is answered with the valid,
    // attempt-bound contract_inactive envelope that sends the hook to the legacy route read this fixture serves.
    if (sub === 'route' && argv.includes('--launch-protocol')) {
      const facts = JSON.parse(argv[argv.indexOf('--launch-facts') + 1] ?? '{}');
      return ok(JSON.stringify({ schema: 'kairo.launch-envelope/v1', state: 'contract_inactive', protocolVersion: 'kairo.launch-directive/v1', detail: 'disabled', sessionId: facts.sessionId ?? null, attemptId: facts.attemptId ?? null }));
    }
    if (sub === 'route') return ok(typeof answer.stdout === 'string' ? answer.stdout : JSON.stringify(answer));
    if (sub === 'check-agent') return ok('{"allowed":true}');
    if (sub === 'detect-exhaustion') return ok('null');
    return ok('');
  }, spawn: async () => ({}) },
  session: { model: async () => undefined, usage: async () => undefined, append: async () => undefined },
  ui: { toast: text => { toasts.push(text); }, open: async () => undefined, close: async () => undefined, panes: async () => [] },
  command: { register: async () => undefined },
};
const chain = (name, matcher, event, last) => {
  const hs = handlers.filter(h => h.name === name && Object.entries(h.opts).every(([k, v]) => matcher[k] === v));
  const run = index => (e) => index < hs.length ? hs[index].fn($, e, run(index + 1)) : last(e);
  return run(0)(event);
};
await chain('session.start', {}, { cwd: process.env.T0_PROJECT }, async e => e);
const event = JSON.parse(process.env.T0_AGENT_EVENT);
const result = await chain('tool.call', { tool: 'Agent' }, event, async e => ({ passedThrough: e }));
await new Promise(resolve => setTimeout(resolve, 50));
console.log(JSON.stringify({ handlers: handlers.map(h => `${h.name}${JSON.stringify(h.opts)}`), result, runs: runs.map(r => r.argv), toasts }));
