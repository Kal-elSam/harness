// Integrated core -> hook -> simulated launch (T2, U4). Child-process runner: it loads the UNMODIFIED
// integrations/claude-code/kairo-router/hooks/register.ts through the T0 resolver and stub, drives Agent launches through the
// registered handlers, and answers every `kairo ...` process the hook runs by spawning the REAL bin/kairo.js (or the scenario's
// alternative core) under a scratch HOME, HARNESS_HOME and TMPDIR. The host launch (the last `next`) is a recorder: no model runs.
// Fault injection mutates or replaces the REAL core answer of one numbered route call, so a tampered directive still carries the
// attempt id the hook generated. Output: one JSON line with what reached the host launch, what was denied and what the hook ran.
import { readFileSync, writeFileSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';

const scenario = JSON.parse(readFileSync(process.env.T2_SCENARIO, 'utf8'));
const { register } = await import(scenario.registerTs);

// L47 (R3-002): the hook asks check-agent about the wrapper a launch is about to dispatch to. An installed wrapper pins its own model in its definition (`model: haiku`), so billing
// resolves it without a parent message; the scratch HOME has no definitions, so the fixture installs the two transport wrappers exactly as a real install renders them (never over a file a scenario wrote).
const { renderWrapperAgent } = await import(new URL('../../../src/global/hosts/claude-code.js', import.meta.url).href);
for (const provider of ['codex', 'claude']) {
  const file = join(scenario.coreEnv.HOME, '.claude', 'agents', `kairo-${provider}.md`);
  if (!existsSync(file)) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, renderWrapperAgent(provider).content); }
}

const MUTATIONS = {
  expired: d => ({ ...d, stamps: { ...d.stamps, issuedAt: new Date(Date.now() - 600_000).toISOString(), expiresAt: new Date(Date.now() - 300_000).toISOString() } }),
  'other-attempt': d => ({ ...d, stamps: { ...d.stamps, attemptId: 'attempt-of-another-launch' } }),
  'other-session': d => ({ ...d, stamps: { ...d.stamps, sessionId: 'another-session' } }),
  'other-project': d => ({ ...d, stamps: { ...d.stamps, projectKey: 'f'.repeat(64) } }),
  'long-window': d => ({ ...d, stamps: { ...d.stamps, expiresAt: new Date(Date.now() + 86_400_000).toISOString() } }),
  'no-attempt': d => ({ ...d, stamps: { ...d.stamps, attemptId: null } }),
  'credit-on-keep': d => ({ ...d, credit: { selection: 'provisional', independence: 'provisional' } }),
  'row-lie': d => ({ ...d, row: 'P12' }),
  'unlisted-combination': d => ({ ...d, reasonCode: 'CONTINUITY_KEEP' }),
  'unmappable-target': d => ({ ...d, target: { ...d.target, provider: 'claude', model: 'zzz-unmappable-9' }, qualification: { ...d.qualification, eligible: [...new Set([...d.qualification.eligible, 'claude'])], qualified: [...new Set([...d.qualification.qualified, 'claude'])] } }),
  'target-model-opus': d => ({ ...d, target: { ...d.target, model: 'opus' } }),
  'gentle-redirect': d => ({ ...d, row: 'P12', action: 'redirect', target: { provider: 'codex', model: 'sol', agent: null, effort: null }, credit: { selection: 'provisional', independence: 'provisional' } }),
  'envelope-inactive-other-attempt': d => ({ ...d, attemptId: 'attempt-of-another-launch' }),
  'envelope-no-version': d => ({ ...d, protocolVersion: null }),
};
const raw = {
  truncate: out => out.slice(0, Math.floor(out.length / 2)),
  garbage: () => 'this is not json',
  empty: () => '',
  array: () => '[]',
  'unknown-schema': () => JSON.stringify({ schema: 'kairo.launch-directive/v9' }),
  'unsupported-envelope': () => JSON.stringify({ schema: 'kairo.launch-envelope/v1', state: 'protocol_unsupported', protocolVersion: null }),
};

const runs = [], toasts = [], launches = [], traces = [], timings = [];
let clockOffset = 0; // the hook's clock only; the core always uses the real one
const routeCalls = []; // the real stdout of each negotiated route call, in order
let routeCount = 0;

// The transport is asynchronous and honors the deadline the hook asks for (options.timeoutMs, 2000 ms for every negotiated call): a child that
// outlives it is killed and the answer is { timedOut: true } exactly as a real transport reports it, so a late reply can never be applied.
// Calls are queued one at a time, as the synchronous transport serialized them, so the fire-and-forget writes do not contend for the core's locks.
let queue = Promise.resolve();
// check-agent is read-only (it takes no lock), so it runs at once instead of waiting behind queued fire-and-forget writes: since L12 the hook
// denies a launch whose check-agent does not answer within its deadline, and time spent in this harness queue is not core time.
function runKairo(argv, timeoutMs = 60000, stdin = undefined) {
  const start = argv[2] === 'check-agent' ? Promise.resolve() : queue;
  const job = start.then(() => new Promise(resolve => {
    const started = performance.now();
    const child = spawn(process.execPath, [scenario.kairoBin, ...argv.slice(1)], { cwd: scenario.project, env: scenario.coreEnv });
    let stdout = '', stderr = '', timedOut = false;
    // L2 U1: the real transport carries `stdin` to the process (the hook hands a wrapper task to `kairo team task-stash` this way); this runner dropped it.
    if (stdin !== undefined) child.stdin.end(stdin);
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => {
      clearTimeout(timer);
      timings.push({ sub: argv[2] === 'admission' ? 'status' : argv[2], ms: Math.round(performance.now() - started), timedOut });
      resolve(timedOut ? { exitCode: 0, stdout: '', stderr: '', timedOut: true } : { exitCode: code ?? 1, stdout, stderr, timedOut: false });
    });
  }));
  if (argv[2] !== 'check-agent') queue = job.catch(() => undefined);
  return job;
}

function faulty(argv, answer) {
  const sub = argv[2] === 'admission' ? 'status' : argv[2];
  const index = sub === 'route' && argv.includes('--launch-protocol') ? ++routeCount : undefined;
  const fault = (scenario.faults ?? []).find(f => f.sub === sub && (f.nth === undefined || f.nth === index));
  if (index !== undefined) routeCalls.push(answer.stdout);
  if (!fault) return answer;
  if (fault.mode === 'advance') { clockOffset += fault.ms; return answer; } // the hook's clock moves while the reply is in flight
  if (fault.mode === 'timeout') return { exitCode: 0, stdout: '', stderr: '', timedOut: true };
  if (fault.mode === 'crash') return { exitCode: 137, stdout: '', stderr: 'killed', timedOut: false };
  if (fault.mode === 'replay') return { ...answer, stdout: routeCalls[fault.of - 1] ?? answer.stdout };
  if (fault.mode === 'status-enabled-no-record') return { ...answer, stdout: JSON.stringify({ action: 'status', state: 'active', reason: 'enabled' }) };
  if (fault.mode === 'raw') return { ...answer, stdout: raw[fault.name](answer.stdout) };
  if (fault.mode === 'mutate') { const body = JSON.parse(answer.stdout); return { ...answer, stdout: JSON.stringify(MUTATIONS[fault.name](body)) }; }
  return answer;
}

const handlers = [];
register((name, opts, fn) => { if (typeof opts === 'function') { fn = opts; opts = {}; } handlers.push({ name, opts: opts ?? {}, fn }); }, scenario.options ?? {});
const $ = {
  env: { get: async name => (scenario.hookEnv ?? { HOME: scenario.coreEnv.HOME, HARNESS_HOME: scenario.coreEnv.HARNESS_HOME })[name] },
  fs: { read: async path => {
    if (scenario.files?.[path] !== undefined) return scenario.files[path];
    // Real files only inside the scratch root: the hook reads the core-written snapshot, nothing else of the machine.
    if (typeof path === 'string' && path.startsWith(`${scenario.readRoot}/`)) return readFileSync(path, 'utf8');
    throw new Error('ENOENT');
  } },
  clock: { now: async () => Date.now() + clockOffset },
  plugin: { root: '/nonexistent' },
  process: { run: async (argv, options) => {
    runs.push(argv);
    if (argv[0] !== 'kairo') return { exitCode: 127, stdout: '', stderr: 'not kairo', timedOut: false };
    if (argv[2] === 'record-trace') { try { traces.push(JSON.parse(argv[argv.indexOf('--payload') + 1])); } catch { /* not json */ } }
    if (argv[2] === 'pacing' || argv[2] === 'routes' || argv[2] === 'dispatch') return { exitCode: 1, stdout: '', stderr: 'not served', timedOut: false };
    // Mode 'down': the core is genuinely unreachable for this subcommand. The real core is NOT run at all (a timeout fault runs it
    // first and only discards the answer, so the core's own side effects, such as the snapshot refresh, would still happen).
    const sub = argv[2] === 'admission' ? 'status' : argv[2];
    // Mode 'missing': the kairo executable cannot be started at all (the transport rejects, as a spawn of a missing binary does).
    if ((scenario.faults ?? []).some(f => f.mode === 'missing' && f.sub === sub)) throw Object.assign(new Error('spawn kairo ENOENT'), { code: 'ENOENT' });
    // Mode 'old-core': an older core that does not know an option this hook passes rejects the call the way its parser does.
    if ((scenario.faults ?? []).some(f => f.mode === 'old-core' && f.sub === sub && argv.includes(f.option))) {
      return { exitCode: 1, stdout: '', stderr: `kairo.js: Unknown option "${(scenario.faults ?? []).find(f => f.mode === 'old-core' && f.sub === sub).option}".\n`, timedOut: false };
    }
    if ((scenario.faults ?? []).some(f => f.mode === 'down' && f.sub === sub)) {
      if (sub === 'route' && argv.includes('--launch-protocol')) { routeCount++; routeCalls.push(''); }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: true };
    }
    const answer = await runKairo(argv, options?.timeoutMs, options?.stdin);
    return faulty(argv, answer);
  }, spawn: async () => ({ [Symbol.asyncIterator]: async function* () {} }) },
  // The Claude session and its transcript (L11): the hook hands both, with the tool_use id of the call, to check-agent.
  session: { model: async () => undefined, usage: async () => undefined, append: async () => ({}),
    id: async () => scenario.sessionId, info: async () => ({ transcriptPath: scenario.transcriptPath ?? '' }) },
  ui: { toast: text => { toasts.push(text); }, open: async () => undefined, close: async () => undefined, panes: async () => [] },
  command: { register: async () => undefined },
};
const chain = (name, matcher, event, last) => {
  const hs = handlers.filter(h => h.name === name && Object.entries(h.opts).every(([k, v]) => matcher[k] === v));
  const run = index => e => index < hs.length ? hs[index].fn($, e, run(index + 1)) : last(e);
  return run(0)(event);
};
await chain('session.start', {}, { cwd: scenario.project }, async e => e);
const outcomes = [];
for (const [i, event] of scenario.events.entries()) {
  // Operations between launches: change the canonical state the way a person or another process would.
  if (event.op) {
    if (event.op === 'rm') rmSync(event.path, { force: true, recursive: true });
    if (event.op === 'write') writeFileSync(event.path, typeof event.content === 'string' ? event.content : JSON.stringify(event.content));
    if (event.op === 'clock') clockOffset = event.offsetMs;
    if (event.op === 'session') await chain('session.start', {}, { cwd: scenario.project }, async e => e);
    outcomes.push({ index: i, op: event.op });
    continue;
  }
  let launched = 0;
  const result = await chain('tool.call', { tool: 'Agent' }, event, async e => {
    // The host event carries the tool_use id; the recorded launch is the tool input, as the plugin tests record it.
    const { tool_use_id, ...input } = e;
    launches.push(structuredClone(input));
    const reply = scenario.results?.[launches.length - 1];
    launched++;
    return reply ?? { result: { status: 'completed', exitCode: 0, content: 'done' } };
  });
  await new Promise(resolve => setTimeout(resolve, 150)); // fire-and-forget traces and accounting settle
  // Drain the harness queue so the next event's calls never wait behind this event's writes (that wait would count against the hook's
  // deadline); loop until the queue stops changing, because a queued job can enqueue another.
  for (let pending = null; pending !== queue;) { pending = queue; await pending; }
  outcomes.push({ index: i, denied: result?.deny ?? null, launchedOnHost: launched });
}
console.log(JSON.stringify({ outcomes, launches, runs, toasts, traces, answers: routeCalls, timings }));
