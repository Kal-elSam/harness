// L2 U6 (spec S1, S4, S7, S8): Codex integration. The Codex guard hook and the kairo-codex wrapper resolve the Kairo CLI only through
// resolveKairoCli (U1, src/global/runtime/managed-state.js); the wrapper file holds no execution model (provider, model and effort come from the
// route metadata of each launch); a Codex launch passes the same team guard as every other transport; requested, dispatched and observed model
// identity of a Codex launch are recorded through model-identity.js, with observed unknown when Codex names none; and OpenCode is no provider of
// the default routes. Isolated temp HOME, PATH and project only; nothing here touches the real HOME or runs a provider CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { MANAGED_COMPATIBILITY, managedPaths } from '../src/global/runtime/managed-runtime.js';
import { guardRole, guardToolCall, runCodexGuardHook } from '../src/global/hosts/codex-guard-hook.js';
import { createKairoGuardSetup } from '../src/global/hosts/opencode-guard-plugin.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';
import { applyClaudeKit, planClaudeKit } from '../src/global/hosts/claude-kit.js';
import { planOwnedWrappers, renderBoundWrapper } from '../src/global/hosts/claude-managed-router.js';
import { planRoleFiles, runTeamRolesCli } from '../src/global/hosts/index.js';
import { checkToolCall } from '../src/global/team/write-guard.js';
import { launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { routingTracePath } from '../src/global/team/routing-trace.js';
import { buildEffectiveLaunch } from '../src/global/team/effective-launch.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { routingCacheInputs } from '../src/global/team/service.js';
import { DEFAULT_TEAM_PROVIDERS, resolveTeamProviders } from '../src/global/profile.js';
import { TEAM_PROVIDERS } from '../src/global/intelligence/role-demand.js';
import { authorizedProviderSet } from '../src/global/team/approval-authority.js';
import { containmentFake } from './helpers/containment-fake.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ownCli = join(repoRoot, 'bin/kairo.js');
const hook = join(repoRoot, 'src/global/hosts/codex-guard-hook.js');
const scratch = await mkdtemp(join(tmpdir(), 'kairo-l2-u6-'));
console.log(`l2 u6 scratch: ${scratch}`);
test.after(() => rm(scratch, { recursive: true, force: true }));
let count = 0;
const fresh = async () => { const dir = join(scratch, `w${++count}`); await mkdir(dir, { recursive: true }); return dir; };

// A managed runtime bound by runtime.json (the shape the installer writes; see l2-u1-kairo-cli-resolution.test.js). The bound node is a symlink to
// the running node under another name, so a test can tell the bound executable from the default one. `cli` is the source of the bound bin/kairo.js.
async function bindRuntime(homeDir, cli = '// bound cli\n', { runtimeName = '1.0.0-abc', nodeName = `bound-node-${count}`, nodeStub = false } = {}) {
  const paths = managedPaths(homeDir);
  const runtimeRoot = join(paths.runtimesDir, runtimeName);
  await mkdir(join(runtimeRoot, 'bin'), { recursive: true });
  const identity = { schema: 'kairo.managed-identity/v1', compatibility: MANAGED_COMPATIBILITY, packageName: '@kal-elsam/kairo-runtime',
    packageVersion: '1.0.0', pluginName: 'kairo-router', pluginVersion: '0.9.1', sourceCommit: 'a'.repeat(40) };
  await writeFile(join(runtimeRoot, 'kairo-managed.json'), JSON.stringify(identity));
  await writeFile(join(runtimeRoot, 'bin/kairo.js'), cli);
  const nodePath = join(dirname(homeDir), nodeName);
  await mkdir(dirname(nodePath), { recursive: true });
  if (nodeStub) { await writeFile(nodePath, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n'); await chmod(nodePath, 0o755); } else await symlink(process.execPath, nodePath);
  const state = { schema: 'kairo.managed-state/v1', compatibility: MANAGED_COMPATIBILITY, packageName: identity.packageName, packageVersion: '1.0.0',
    pluginVersion: '0.9.1', sourceCommit: identity.sourceCommit, archiveSha256: 'b'.repeat(64), receiptSha256: 'c'.repeat(64), runtimeRoot,
    nodePath, cliPath: join(runtimeRoot, 'bin/kairo.js') };
  await mkdir(paths.root, { recursive: true });
  await writeFile(paths.statePath, JSON.stringify(state));
  return { runtimeRoot, nodePath, cliPath: state.cliPath, statePath: paths.statePath };
}
const world = async () => { const root = await fresh(); const homeDir = join(root, 'home'); await mkdir(homeDir); return { root, homeDir }; };
// The three states that must never fall back to the checkout or to PATH: lost, unavailable, corrupt.
async function brokenHome(state) {
  const { homeDir } = await world();
  const bound = await bindRuntime(homeDir);
  if (state === 'lost') await rm(bound.statePath);
  if (state === 'unavailable') await rm(bound.cliPath);
  if (state === 'corrupt') await writeFile(bound.statePath, '{not json');
  return homeDir;
}
const BROKEN = ['lost', 'unavailable', 'corrupt'];
const decisionRun = (calls, decision = { allow: true, reason: 'bound core answered' }) => (command, args, options) => {
  calls.push({ command, args, options });
  return { status: decision.allow ? 0 : 1, stdout: JSON.stringify(decision) };
};
const READ = { host: 'codex', role: undefined, tool: 'exec_command', input: { cmd: 'git status --short' } };

// ---- A1: the Codex guard hook resolves the CLI only through resolveKairoCli ------------------------------------------------------------------------

test('U6 A1a: the guard runs the bound node and CLI of runtime.json, never the package that holds the hook', async () => {
  const { homeDir } = await world();
  const bound = await bindRuntime(homeDir);
  const calls = [];
  const decision = guardToolCall(READ, { homeDir, run: decisionRun(calls) });
  assert.equal(decision.allow, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, bound.nodePath, 'the bound node, not process.execPath');
  assert.deepEqual(calls[0].args, [bound.cliPath, 'team', 'guard', '--json'], 'the bound CLI, not bin/kairo.js of this checkout');
});

test('U6 A1b: a lost, unavailable or corrupt managed runtime denies the call and starts no CLI (no checkout or PATH fallback)', async () => {
  for (const state of BROKEN) {
    const homeDir = await brokenHome(state);
    const calls = [];
    const decision = guardToolCall(READ, { homeDir, run: decisionRun(calls) });
    assert.equal(decision.allow, false, state);
    assert.match(decision.reason, /managed runtime/i, state);
    assert.equal(calls.length, 0, `${state}: no core process was started`);
  }
});

test('U6 A1c: a legacy home with no managed evidence keeps running the CLI of the package that holds the hook', async () => {
  const { homeDir } = await world();
  const calls = [];
  const decision = guardToolCall(READ, { homeDir, run: decisionRun(calls) });
  assert.equal(decision.allow, true);
  assert.deepEqual([calls[0].command, calls[0].args], [process.execPath, [ownCli, 'team', 'guard', '--json']]);
  // An explicit node still wins over the default, as the OpenCode plugin passes it.
  const explicit = [];
  guardToolCall(READ, { homeDir, nodePath: '/explicit/node', run: decisionRun(explicit) });
  assert.equal(explicit[0].command, '/explicit/node');
});

test('U6 A1d: the executable hook asks the bound CLI of runtime.json, and a lost runtime denies', async () => {
  const { homeDir } = await world();
  const mark = join(homeDir, 'asked.json');
  const stub = `const fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(mark)}, JSON.stringify({ argv: process.argv.slice(2), input: fs.readFileSync(0, 'utf8') }));\nconsole.log(JSON.stringify({ allow: true, reason: 'bound stub answered' }));\n`;
  const bound = await bindRuntime(homeDir, stub);
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_input: { cmd: 'touch src/x.js' } });
  const run = home => spawnSync(process.execPath, [hook], { input, encoding: 'utf8', env: { ...process.env, HARNESS_HOME: home } });
  const answered = run(homeDir);
  assert.equal(answered.status, 0, answered.stderr);
  assert.deepEqual(JSON.parse(answered.stdout), {}, 'the stub allowed what this checkout core denies for an orchestrator write');
  assert.deepEqual(JSON.parse(await readFile(mark, 'utf8')).argv, ['team', 'guard', '--json']);
  // Control: the same call with no managed runtime reaches this checkout core, which denies the orchestrator write.
  const { homeDir: legacyHome } = await world();
  assert.equal(JSON.parse(run(legacyHome).stdout).hookSpecificOutput?.permissionDecision, 'deny');
  // Lost: the bound CLI exists on disk but runtime.json is gone, so nothing may decide.
  await rm(bound.statePath);
  const lost = run(homeDir);
  assert.equal(lost.status, 0, lost.stderr);
  const output = JSON.parse(lost.stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, 'deny');
  assert.match(output.permissionDecisionReason, /managed runtime/i);
});

test('U6 A1e: runCodexGuardHook takes the Kairo home and the process runner from its deps', async () => {
  const { homeDir } = await world();
  const bound = await bindRuntime(homeDir);
  const calls = [];
  const out = runCodexGuardHook({ hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_input: { cmd: 'git status' } }, { homeDir, run: decisionRun(calls) });
  assert.deepEqual(out, {});
  assert.equal(calls[0].command, bound.nodePath);
  const lost = runCodexGuardHook({ hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_input: { cmd: 'git status' } }, { homeDir: await brokenHome('lost'), run: decisionRun([]) });
  assert.equal(lost.hookSpecificOutput.permissionDecision, 'deny');
});

test('U6 A1 previous behavior: the OpenCode guard plugin keeps its decision shape through the same transport', async () => {
  const calls = [];
  const setup = createKairoGuardSetup({ run: decisionRun(calls, { allow: false, reason: 'core says no' }) });
  let before;
  await setup({ tool: { hook: async (_name, handler) => { before = handler; } }, session: { get: async () => ({ id: 's1', parentID: 'p' }) } });
  // The plugin resolves the Kairo home the way the hook does; here the process home is the isolated test home, a legacy home with no managed evidence.
  await assert.rejects(() => before({ sessionID: 's1', agent: 'builder', tool: 'bash', input: { command: 'git status' } }), /Kairo team guard denied: core says no/);
  assert.deepEqual([calls.length, calls[0].command, calls[0].args], [1, process.execPath, [ownCli, 'team', 'guard', '--json']]);
});

// ---- A1: the kairo-codex wrapper that `roles sync` writes resolves the CLI only through resolveKairoCli -----------------------------------------------

async function syncWorld(commands = ['codex']) {
  const { root, homeDir } = await world();
  const bin = join(root, 'bin'), projectRoot = join(root, 'project');
  await mkdir(bin); await mkdir(projectRoot);
  for (const command of commands) await writeFile(join(bin, command), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  const deps = { homeDir, env: { PATH: bin }, resolveRoot: async () => projectRoot, log: () => {},
    readRoute: async () => ({ decision: 'ROUTED', provider: 'claude', model: { modelId: 'sonnet' } }) };
  return { homeDir, projectRoot, deps, file: join(projectRoot, '.claude/agents/kairo-codex.md') };
}
const sync = (w, extra = {}) => runTeamRolesCli({ rolesAction: 'sync', roleHost: 'claude-code', yes: true, ...extra }, w.deps);

test('U6 A1f: roles sync writes kairo-codex bound to the managed runtime, never a PATH kairo', async () => {
  const w = await syncWorld();
  const bound = await bindRuntime(w.homeDir);
  await sync(w);
  const content = await readFile(w.file, 'utf8');
  assert.ok(content.includes(`"${bound.nodePath}" "${bound.cliPath}" team exec --provider codex --model "$model"`), content);
  assert.ok(content.includes(`"${bound.nodePath}" "${bound.cliPath}" team route --role ROLE --json`), content);
  assert.doesNotMatch(content, /(?<![\w"-])kairo team /, 'no unbound `kairo team` command is left in the file');
});

test('U6 A1g: roles sync refuses a lost, unavailable or corrupt managed runtime and writes no wrapper', async () => {
  for (const state of BROKEN) {
    const w = await syncWorld();
    const bound = await bindRuntime(w.homeDir);
    if (state === 'lost') await rm(bound.statePath);
    if (state === 'unavailable') await rm(bound.cliPath);
    if (state === 'corrupt') await writeFile(bound.statePath, '{not json');
    const out = [];
    const previous = process.exitCode;
    try {
      const result = await runTeamRolesCli({ rolesAction: 'sync', roleHost: 'claude-code', yes: true, json: true }, { ...w.deps, log: line => out.push(line) });
      assert.equal(result, null, state);
      assert.equal(JSON.parse(out.join('')).ok, false, state);
      assert.equal(process.exitCode, 1, state);
    } finally { process.exitCode = previous; }
    await assert.rejects(() => readFile(w.file, 'utf8'), { code: 'ENOENT' }, `${state}: nothing written`);
  }
});

test('U6 A1h previous behavior: a legacy home gets the same unbound wrapper bytes as before, through the CLI and through planRoleFiles', async () => {
  const w = await syncWorld();
  await sync(w);
  assert.equal(await readFile(w.file, 'utf8'), renderWrapperAgent('codex').content);
  const plan = await planRoleFiles({ host: 'claude-code', projectRoot: w.projectRoot, catalog: { registry: {} }, env: w.deps.env });
  assert.equal(plan.roles.find(role => role.role === 'kairo-codex').content, renderWrapperAgent('codex').content, 'a caller that names no home keeps the unbound wrapper');
});

// ---- A2: the wrapper file holds no execution model ------------------------------------------------------------------------------------------------

test('U6 A2: the kairo-codex wrapper is the same bytes for every route and names no provider model, effort or default of its own', async () => {
  const content = renderWrapperAgent('codex').content;
  // The only model line is the shell runner of the transport (documented in the file's generator); the delegated model is read from the launch.
  assert.deepEqual(content.split('\n').filter(line => /^model:/.test(line)), ['model: haiku']);
  assert.ok(content.includes('kairo team exec --provider codex --model "$model"'), 'the model is the shell variable filled from the launch metadata');
  assert.ok(content.includes('kairo-model: MODEL'), 'the metadata line the launch carries');
  assert.match(content, /never guess or hardcode a default/);
  assert.match(content, /Never invent an effort/);
  assert.doesNotMatch(content, /\bgpt-[\w.-]+|\bcodex-[\w.-]+|--effort (?:low|medium|high|xhigh)|model_reasoning_effort/i);
  // Two different routes sync to the very same wrapper bytes: the route never reaches the file.
  const written = [];
  for (const model of ['gpt-a', 'gpt-b']) {
    const w = await syncWorld();
    await sync(w, {});
    written.push(await readFile(w.file, 'utf8'));
    const plan = await planRoleFiles({ host: 'claude-code', projectRoot: w.projectRoot, catalog: { registry: { review: { description: 'Review.' } } }, env: w.deps.env,
      picks: { review: { adapterId: 'codex', model, source: 'route', effort: 'high' } } });
    written.push(plan.roles.find(role => role.role === 'kairo-codex').content);
  }
  assert.equal(new Set(written).size, 1, 'one wrapper for every route');
});

// ---- A3: Codex launches pass the same team guard as every other transport ---------------------------------------------------------------------------

const DELIVERY = ['git push', 'git push origin main', 'git -C . push --force', 'git --no-pager push', 'env git push', 'rtk git push', "sh -c 'git push'", 'cd . && git push',
  'gh pr create --fill', 'gh pr edit 1 --title x', 'gh pr merge 1', 'gh pr ready 1', 'gh pr comment 1 -b x', 'gh release create v1', 'gh -R o/r pr merge 1'];
const viaCodexHook = command => {
  const out = spawnSync(process.execPath, [hook], { input: JSON.stringify({ hook_event_name: 'PreToolUse', agent_type: 'kairo-codex', tool_name: 'exec_command', tool_input: { cmd: command } }),
    encoding: 'utf8', env: { ...process.env, HARNESS_HOME: scratch } });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout).hookSpecificOutput;
};

test('U6 A3: every delivery command is denied to kairo-codex through the Codex hook, with the decision the core gives kairo-claude', () => {
  for (const command of DELIVERY) {
    const output = viaCodexHook(command);
    assert.equal(output?.permissionDecision, 'deny', command);
    const claude = checkToolCall({ host: 'claude-code', role: guardRole('kairo-claude'), tool: 'Bash', command }, { homeDir: '/nonexistent-kairo-home' });
    assert.equal(claude.allow, false, command);
    assert.equal(output.permissionDecisionReason, claude.reason, `${command}: no Codex-only path, the reason is the core's`);
    assert.equal(output.permissionDecisionReason, checkToolCall({ host: 'codex', role: guardRole('kairo-codex'), tool: 'exec_command', command }, {}).reason);
  }
});

test('U6 A3: the guard core holds no host-specific permission rule for the delivery decision', async () => {
  const source = await readFile(join(repoRoot, 'src/global/team/write-guard.js'), 'utf8');
  const start = source.indexOf('export function checkToolCall');
  const body = source.slice(start, source.indexOf('NATIVE_LAUNCH_TOOLS', start));
  // The host is read once and only checked to be a non-empty string; no other line of the decision mentions it.
  const others = body.split('\n').filter(line => !/^\s*\/\//.test(line) && /\bhost\b/.test(line));
  assert.equal(others.length, 2, others.join('\n'));
  assert.match(others[0], /const \{ host, role, tool, command, paths = \[\] \} = input;/);
  assert.match(others[1], /typeof host !== 'string' \|\| !host\.trim\(\)/);
  assert.match(others[1], /return decision\(false, 'Invalid host, tool or paths'\)/, 'checkToolCall never branches on the host: the decision depends on role, tool and command only');
});

// ---- A4: requested, dispatched and observed identity of a Codex launch -----------------------------------------------------------------------------

async function codexExec(stdout) {
  const { runTeamExecCli } = await import('../src/global/team/team-exec.js');
  const home = await fresh();
  const calls = [];
  const options = { provider: 'codex', model: 'gpt-test', cwd: home, role: 'odd-worker' };
  const deps = { homeDir: home, resolveRoot: async () => home, env: { ...process.env, CODEX_HOME: join(home, 'codex-home') },
    stdin: Readable.from(['task\n']), stdout: { write() {} }, stderr: { write() {} }, isModelExecutable: async () => true, readCatalogs: async () => [],
    requireSubscriptionSession: false, containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }),
    readTeamRoute: async (args, d) => args.launchProtocol !== undefined ? readTeamRoute(args, d) : { decision: 'ROUTED', role: args.role, provider: 'codex', model: { modelId: 'gpt-test' } },
    spawn: (command, args) => { calls.push({ command, args }); const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end(stdout); child.stderr.end(''); child.emit('close', 0, null); }); return child; } };
  assert.equal(await runTeamExecCli(options, deps), 0);
  const rows = async path => (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { calls, ledger: await rows(launchLedgerPath(home, home)), trace: await rows(routingTracePath(home, home)) };
}

test('U6 A4: a Codex launch records requested and dispatched identity, and observed identity as unknown, even when its output names a model', async () => {
  for (const stdout of ['answer\n', '{"type":"turn.completed","model":"gpt-other"}\nmodel: gpt-other\n']) {
    const ran = await codexExec(stdout);
    assert.deepEqual(ran.calls[0].args.slice(ran.calls[0].args.indexOf('--model'), ran.calls[0].args.indexOf('--model') + 2), ['--model', 'gpt-test']);
    const [trace] = ran.trace;
    assert.equal(trace.requestedModelId, 'gpt-test', 'requested');
    assert.equal(trace.effectiveLaunch.dispatchedModel, 'gpt-test', 'dispatched, from the argv that ran');
    assert.equal(trace.observedModelId, null, 'observed is unknown: Codex output names none the core accepts');
    assert.equal(trace.identityStatus, 'unverified');
    assert.equal(trace.identityDivergence, 'unverified');
    const outcome = ran.ledger.find(row => row.source === 'outcome');
    assert.equal(outcome.exec.confirmedModel, null, 'the confirmed model is an explicit null, never the requested one');
    assert.equal(outcome.exec.requestedModel, 'gpt-test');
    assert.equal(outcome.exec.reportedModels, undefined, 'nothing is client-reported for Codex');
    assert.equal(outcome.observedModelId, undefined);
    // The one effective-launch reader (model-identity.js assessModelIdentity) agrees: nothing observed, nothing served.
    const record = buildEffectiveLaunch({ traceRows: ran.trace, ledgerRows: ran.ledger });
    assert.equal(record.identity.status, 'unverified');
    assert.deepEqual(record.reported.ids, []);
    assert.equal(record.served.id, null);
    assert.equal(record.requested.modelId, 'gpt-test');
    assert.equal(record.dispatched.modelId, 'gpt-test');
  }
});

// ---- A5: OpenCode is no active provider of the default routes -------------------------------------------------------------------------------------------

test('U6 A5: no default route selects opencode, opencode-go or opencode-zen', async () => {
  const OPENCODE = ['opencode', 'opencode-go', 'opencode-zen'];
  assert.deepEqual([...TEAM_PROVIDERS], ['claude', 'codex']);
  assert.deepEqual([...DEFAULT_TEAM_PROVIDERS], ['claude', 'codex']);
  assert.deepEqual([...authorizedProviderSet()].sort(), ['claude', 'codex']);
  const { homeDir } = await world();
  assert.deepEqual(await resolveTeamProviders({ homeDir }), ['claude', 'codex'], 'a home that names no provider gets the default policy');
  // Pools of the cheapest rows are OpenCode rows: with no teamProviders argument the default policy still keeps them out of every role pool.
  const row = (adapterId, modelId, price) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
    intelligenceIndex: 50, codingIndex: 80, gpqa: .8, hle: .8, priceInputPerMTok: price, priceOutputPerMTok: price, utility: 1 });
  const catalog = [...OPENCODE.map((id, index) => row(id, `${id}-cheap`, .01 * (index + 1))), row('claude', 'claude-a', 10), row('codex', 'codex-a', 10)];
  const roles = ['Builder', 'Reviewer'];
  const strategy = { approvedAt: null, projectTeam: roles.map(role => ({ role, model: catalog.find(model => model.adapterId === 'claude') })),
    roleCapabilities: Object.fromEntries(roles.map(role => [role, { required: ['reasoning'] }])) };
  const eligibility = Object.fromEntries([...OPENCODE, 'claude', 'codex'].map(id => [id, { ok: true }]));
  const cache = routingCacheInputs({ strategy, teamSelectionPool: catalog, eligibility, registry: null, scoredAll: catalog });
  for (const role of roles) {
    const providers = [...new Set(cache.roles[role].pool.map(entry => entry.adapterId))].sort();
    assert.deepEqual(providers, ['claude', 'codex'], `${role}: only the default providers`);
    assert.deepEqual(cache.roles[role].excluded.map(entry => entry.adapterId).sort(), OPENCODE, `${role}: every OpenCode row is excluded as provider_not_in_team`);
  }
});

// ---- A6 (verifier): a bound runtime path reaches the shell as exactly one argument, whatever it holds -----------------------------------------------------
// The wrapper's `sh -c` body is single-quoted. One shared helper (claude-code.js) writes each bound path as a double-quoted inner word and escapes an
// apostrophe for the outer string, for `roles sync`, the Claude kit and the managed update alike. Only a control character cannot be represented.

const execFileAsync = promisify(execFile);
const SPECIAL = { space: 'sp ace', apostrophe: "O'Brien", 'double quote': 'dq"x', dollar: 'dl$x', backtick: 'bt`x', backslash: 'bs\\x' };
const CONTROL = /cannot be written into the Claude kit safely/;

// The three write paths of one bound runtime: the wrapper bytes `roles sync` writes, the kit plans, and the managed update renders.
async function threeWrappers(w, bound) {
  await sync(w);
  const synced = await readFile(w.file, 'utf8');
  const kit = (await planClaudeKit({ homeDir: w.homeDir, env: w.deps.env })).files.find(file => file.name === 'kairo-codex').content;
  return { 'roles sync': synced, kit, 'managed update': renderBoundWrapper('codex', bound).content };
}
// Runs the generated launch block (the one `nohup sh -c '...'` runs, with the mandatory hand-over digest) and then the separate poll block on the path the launch printed,
// with a stub node that prints its argv; returns the lines it printed.
async function runWrapper(content, dir) {
  const [block, pollBlock] = [...content.matchAll(/```sh\n([\s\S]*?)\n```/g)].map(match => match[1]);
  const taskFile = join(dir, 'task.txt');
  await writeFile(taskFile, 'task\n');
  const launched = await execFileAsync('sh', ['-c', block], { env: { ...process.env, provider: 'codex', model: 'stub-model', task_file: taskFile, sha: 'a'.repeat(64), TMPDIR: dir }, timeout: 20000 });
  const out = /^kairo-running: out=(.+)$/m.exec(launched.stdout)?.[1];
  assert.ok(out, `the launch block prints where the attempt writes its answer: ${launched.stdout}`);
  const { stdout } = await execFileAsync('sh', ['-c', pollBlock], { env: { ...process.env, out }, timeout: 20000 });
  return stdout.split('\n');
}

test('U6 A6a: for a space, an apostrophe, a double quote, a dollar, a backtick and a backslash in the bound node and CLI paths, roles sync, the kit and the managed update pass both exact paths as separate arguments', async () => {
  await Promise.all(Object.entries(SPECIAL).map(async ([what, piece]) => {
    const w = await syncWorld();
    const bound = await bindRuntime(w.homeDir, undefined, { runtimeName: `1.0.0-${piece}`, nodeName: `node-${piece}`, nodeStub: true });
    assert.ok(bound.cliPath.includes(piece) && bound.nodePath.includes(piece), what);
    const wrappers = await threeWrappers(w, bound);
    assert.equal(wrappers.kit, wrappers['roles sync'], `${what}: kit and roles sync write the same wrapper`);
    assert.equal(wrappers['managed update'], wrappers['roles sync'], `${what}: and so does the managed update`);
    for (const [path, content] of Object.entries(wrappers)) {
      const lines = await runWrapper(content, await fresh());
      // The stub node printed its argv, one per line: the CLI path as ONE argument with its exact bytes, then the command.
      assert.deepEqual(lines.slice(0, 5), [bound.cliPath, 'team', 'exec', '--provider', 'codex'], `${what} via ${path}`);
    }
  }));
});

test('U6 A6e: a bound path that itself contains the text `kairo team` is bound exactly once: the three wrappers are identical and both exact paths reach the shell as separate arguments', async () => {
  const w = await syncWorld();
  const bound = await bindRuntime(w.homeDir, undefined, { runtimeName: '1.0.0-a kairo team b', nodeName: 'foo kairo team/node kairo team', nodeStub: true });
  assert.ok(bound.nodePath.includes('kairo team') && bound.cliPath.includes('kairo team'));
  const wrappers = await threeWrappers(w, bound);
  assert.equal(wrappers.kit, wrappers['roles sync'], 'kit and roles sync write the same wrapper');
  assert.equal(wrappers['managed update'], wrappers['roles sync'], 'and so does the managed update');
  const quoted = value => `"${value.replace(/[\\"$`]/g, '\\$&')}"`;
  assert.equal(wrappers.kit.split(`${quoted(bound.nodePath)} ${quoted(bound.cliPath)} team `).length - 1, 3, 'each of the three `kairo team` commands of the wrapper (exec, route and the activation command of its refusal) is bound once');
  for (const [path, content] of Object.entries(wrappers)) {
    assert.deepEqual((await runWrapper(content, await fresh())).slice(0, 5), [bound.cliPath, 'team', 'exec', '--provider', 'codex'], path);
  }
});

test('U6 A6b: a control character in a bound path is refused by roles sync, the kit and the managed update, and no file is written', async () => {
  for (const [what, options] of Object.entries({ 'newline in the node path': { nodeName: 'node\nbad' }, 'carriage return in the CLI path': { runtimeName: '1.0.0-a\rb' } })) {
    const w = await syncWorld();
    const bound = await bindRuntime(w.homeDir, undefined, options);
    const out = [];
    const previous = process.exitCode;
    try {
      const result = await runTeamRolesCli({ rolesAction: 'sync', roleHost: 'claude-code', yes: true, json: true }, { ...w.deps, log: line => out.push(line) });
      assert.equal(result, null, what);
      assert.match(JSON.parse(out.join('')).error, CONTROL, what);
      assert.equal(process.exitCode, 1, what);
    } finally { process.exitCode = previous; }
    await assert.rejects(() => readdir(join(w.projectRoot, '.claude')), { code: 'ENOENT' }, `${what}: roles sync wrote nothing`);
    await assert.rejects(() => planClaudeKit({ homeDir: w.homeDir, env: w.deps.env }), CONTROL, `${what}: kit plan`);
    await assert.rejects(() => applyClaudeKit({ yes: true, homeDir: w.homeDir, env: w.deps.env }), CONTROL, `${what}: kit apply`);
    await assert.rejects(() => readdir(join(w.homeDir, '.claude')), { code: 'ENOENT' }, `${what}: the kit wrote nothing`);
    assert.throws(() => renderBoundWrapper('codex', bound), CONTROL, `${what}: managed update`);
  }
});

test('U6 A6c: with no wrapper to write (no provider CLI on PATH) roles sync is not stopped by an unrepresentable runtime path; the kit still refuses it, as before, for its own documents', async () => {
  const w = await syncWorld([]);
  await bindRuntime(w.homeDir, undefined, { nodeName: 'node\nbad' });
  const result = await runTeamRolesCli({ rolesAction: 'sync', roleHost: 'claude-code', json: true }, { ...w.deps, log: () => {} });
  assert.equal(result.ok, true);
  await assert.rejects(() => planClaudeKit({ homeDir: w.homeDir, env: w.deps.env }), CONTROL);
});

test('U6 A6d previous behavior: a safe bound path gives the very same wrapper through roles sync, the kit and the managed update', async () => {
  const w = await syncWorld();
  const bound = await bindRuntime(w.homeDir);
  await sync(w);
  const synced = await readFile(w.file, 'utf8');
  assert.equal(synced, renderBoundWrapper('codex', bound).content);
  const kit = (await planClaudeKit({ homeDir: w.homeDir, env: w.deps.env })).files.find(file => file.name === 'kairo-codex');
  assert.equal(kit.content, synced);
  assert.ok(synced.includes(`nohup sh -c '"${bound.nodePath}" "${bound.cliPath}" team exec --provider codex`), 'a safe path is written exactly as before: double-quoted, no escape');
  assert.deepEqual(planOwnedWrappers({ projectDir: w.projectRoot, runtime: bound }).map(plan => plan.changed), [false], 'the update finds the synced wrapper already pinned');
});
