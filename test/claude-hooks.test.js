// T31 unit B: Kairo absorbs the hand-built Claude Code hooks (agent enforcement,
// plan-approval dispatch, relevant-only CodeGraph prompt context).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, readFile, mkdir, realpath, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { disabledBridgeReason } from '../src/global/hosts/transport-agents.js';
import { evaluateAgentLaunch, runTeamCheckAgentCli, buildDispatchContext, filterCodegraphContext, lastPlanPath } from '../src/global/team/claude-hooks.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { writeTeamSelection } from '../src/global/team/team-selection.js';
import { assistantMessage, writeTranscript } from './helpers/claude-transcript.js';

const BIN = resolve('bin/kairo.js');

async function fixture(t, roles) {
  const base = await mkdtemp(join(tmpdir(), 'kairo-hooks-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  await mkdir(home, { recursive: true });
  await mkdir(join(repo, '.kairo'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  if (roles) await writeFile(join(repo, '.kairo', 'roles.json'), JSON.stringify(roles));
  // Billing (L8, L11): a model-less agent runs the inherited parent model, which check-agent reads from the exact parent message of the
  // Agent call in the session transcript; this world's parent message ran an included line, so name verdicts stay what they were.
  const parent = includedParent(home);
  return { base, home, repo: await realpath(repo), parent };
}
/** A session transcript under <dir>/.claude/projects whose parent message of the Agent call ran an included model. */
function includedParent(dir) {
  const sessionId = '0f0f0f0f-0000-4000-8000-00000000c1a0', toolUseId = 'toolu_hooks_parent';
  const transcriptPath = writeTranscript(dir, sessionId, [assistantMessage({ sessionId, model: 'claude-sonnet-5-5', toolUseIds: [toolUseId] })]);
  return { options: { sessionId, transcriptPath, toolUseId }, argv: ['--session-id', sessionId, '--transcript-path', transcriptPath, '--tool-use-id', toolUseId] };
}
const rolesFile = { roles: [
  { id: 'Builder', agents: [{ name: 'my-builder', adapterId: 'claude' }] },
  { id: 'Explorer', agents: ['my-explorer'] },
  { id: 'Test Runner', agents: ['my-tester'] },
] };
const run = (home, args, input = '', extraEnv = {}) => spawnSync(process.execPath, [BIN, ...args], {
  input, encoding: 'utf8', env: { ...process.env, HARNESS_HOME: home, HOME: home, ...extraEnv },
});

test('agent enforcement allows catalog agents, Kairo wrappers, gentle actors, namespaced and host agents', async t => {
  const { repo } = await fixture(t, rolesFile);
  const catalog = loadProjectRoleCatalog({ projectRoot: repo });
  for (const name of ['my-builder', 'my-explorer', 'team-builder', 'kairo-codex', 'review-risk', 'jd-judge-a', 'codex:codex-rescue', 'claude-code-guide', 'statusline-setup']) {
    assert.deepEqual(evaluateAgentLaunch(name, catalog), { allowed: true }, name);
  }
});

test('unregistered synthetic roles are denied with an actionable launch reason', async t => {
  const { repo } = await fixture(t, rolesFile);
  const catalog = loadProjectRoleCatalog({ projectRoot: repo });
  const denied = evaluateAgentLaunch('kairo-deliverer', catalog);
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /Deliverer.*no native agent is registered/i);
  assert.match(denied.reason, /kairo team roles sync/);
  assert.deepEqual(evaluateAgentLaunch('kairo-deliverer', catalog, new Set(['kairo-deliverer'])), { allowed: true });
  const builder = evaluateAgentLaunch('kairo-builder', catalog);
  assert.equal(builder.allowed, false);
  assert.match(builder.reason, /my-builder/);
  assert.match(evaluateAgentLaunch('kairo-builder', catalog, new Set(['odd-worker'])).reason, /odd-worker/);
  assert.equal(evaluateAgentLaunch('kairo-not-a-wrapper', catalog).allowed, false);
});

test('registered role agents, provider wrappers and plugin agents retain their verdicts', async t => {
  const { repo } = await fixture(t, { roles: [{ id: 'Deliverer', agents: [{ name: 'kairo-native-delivery', adapterId: 'claude' }] }] });
  const catalog = loadProjectRoleCatalog({ projectRoot: repo });
  for (const name of ['kairo-native-delivery', 'kairo-codex', 'plugin:kairo-deliverer']) {
    assert.deepEqual(evaluateAgentLaunch(name, catalog), { allowed: true }, name);
  }
  for (const name of ['kairo-opencode', 'kairo-opencode-go', 'kairo-opencode-zen', 'kairo-cursor', 'kairo-gemini']) { // L2 S14: non-codex bridges disabled at check-agent
    assert.deepEqual(evaluateAgentLaunch(name, catalog), { allowed: false, reason: disabledBridgeReason(name) }, name);
  }
  assert.match(evaluateAgentLaunch('kairo-deliverer', catalog).reason, /kairo-native-delivery/);
});

test('check-agent handler rejects synthetic Deliverer in JSON and text and reads native registrations', async t => {
  const { base, repo } = await fixture(t, rolesFile);
  const userHome = join(base, 'isolated-user');
  await mkdir(userHome);
  const parent = includedParent(userHome);
  const output = [];
  const deps = { userHome, log: line => output.push(line) };
  const options = { agent: 'kairo-deliverer', cwd: repo, json: true, ...parent.options };
  const verdict = await runTeamCheckAgentCli(options, deps);
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /Deliverer.*no native agent is registered/i);
  assert.equal(output.pop(), JSON.stringify(verdict));
  await runTeamCheckAgentCli({ ...options, json: false }, deps);
  assert.equal(output.pop(), verdict.reason);
  for (const name of ['my-builder', 'plugin:builder']) {
    assert.deepEqual(await runTeamCheckAgentCli({ ...options, agent: name }, deps), { allowed: true });
    assert.equal(output.pop(), '{"allowed":true}');
  }
  await mkdir(join(repo, '.claude', 'agents'), { recursive: true });
  await writeFile(join(repo, '.claude', 'agents', 'delivery.md'), '---\nname: kairo-deliverer\n---\n');
  assert.deepEqual(await runTeamCheckAgentCli(options, deps), { allowed: true });
  assert.equal(output.pop(), '{"allowed":true}');
});

test('check-agent denies a kairo-codex and a kairo-claude launch before dispatch while the admission contract is not active, accredited ungoverned or not, and allows both once it is (L47, R3-002)', async t => {
  const { base, home, repo } = await fixture(t, rolesFile);
  const userHome = join(base, 'isolated-user');
  await mkdir(userHome);
  const options = { cwd: repo, json: true, ...includedParent(userHome).options };
  const deps = { userHome, homeDir: home, log: () => {} };
  const agents = ['kairo-codex', 'kairo-claude'];
  const check = async () => Promise.all(agents.map(agent => runTeamCheckAgentCli({ ...options, agent }, deps)));
  for (const answers of [await check(), (await writeTeamSelection({ homeDir: home, scope: 'project', team: 'default', projectRoot: repo }), await check())]) {
    for (const denied of answers) {
      assert.equal(denied.allowed, false);
      assert.equal(denied.code, 'handover_unavailable');
      assert.match(denied.reason, /kairo team admission activate --hook-protocol kairo\.launch-directive\/v1/);
    }
  }
  assert.deepEqual(await runTeamCheckAgentCli({ ...options, agent: 'my-builder' }, deps), { allowed: true });
  const file = admissionContractPath(home, repo);
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true,
    activation: { protocolVersions: ['kairo.launch-directive/v1'], consumers: ['hook', 'team-exec', 'service-route'] } }));
  assert.deepEqual(await check(), [{ allowed: true }, { allowed: true }]);
});

test('agent enforcement denies generic and unknown agents with a reason listing Kairo agents', async t => {
  const { repo } = await fixture(t, rolesFile);
  const catalog = loadProjectRoleCatalog({ projectRoot: repo });
  for (const name of ['', undefined, 'general-purpose', 'Explore', 'Plan', 'random-agent']) {
    const verdict = evaluateAgentLaunch(name, catalog);
    assert.equal(verdict.allowed, false, String(name));
    assert.match(verdict.reason, /my-builder/);
    assert.match(verdict.reason, /my-explorer/);
    assert.match(verdict.reason, /inline/);
    assert.doesNotMatch(verdict.reason, /Sam/);
    assert.doesNotMatch(verdict.reason, /review-risk/);
  }
  assert.match(evaluateAgentLaunch('general-purpose', catalog).reason, /general-purpose/);
});

test('team check-agent allows agents the user defined in ~/.claude/agents or the project .claude/agents', async t => {
  const { base, repo } = await fixture(t, rolesFile);
  const userHome = join(base, 'user');
  await mkdir(join(userHome, '.claude', 'agents'), { recursive: true });
  const parent = includedParent(userHome);
  await mkdir(join(repo, '.claude', 'agents'), { recursive: true });
  await writeFile(join(userHome, '.claude', 'agents', 'frontend.md'), '---\nname: my-frontend-dev\ndescription: x\n---\nBody\n');
  await writeFile(join(repo, '.claude', 'agents', 'project-agent.md'), 'No frontmatter: the file name is the agent name.\n');
  const check = name => JSON.parse(run(userHome, ['team', 'check-agent', '--agent', name, '--cwd', repo, ...parent.argv, '--json'], '', { HOME: userHome }).stdout);
  assert.deepEqual(check('my-frontend-dev'), { allowed: true });
  assert.deepEqual(check('project-agent'), { allowed: true });
  await writeFile(join(userHome, '.claude', 'agents', 'commented.md'), '---\nname: frontend-dev # my comment\n---\n');
  await writeFile(join(userHome, '.claude', 'agents', 'quoted.md'), "---\nname: 'quoted-agent' # note\n---\n");
  await writeFile(join(userHome, '.claude', 'agents', 'double.md'), '---\nname: "double-agent"\n---\n');
  for (const name of ['frontend-dev', 'quoted-agent', 'double-agent']) assert.deepEqual(check(name), { allowed: true }, name);
  for (const name of ['general-purpose', 'Explore', 'Plan', 'fork', 'random-agent']) assert.equal(check(name).allowed, false, name);
});

test('team check-agent CLI prints the verdict as JSON and exits 0', async t => {
  const { home, repo, parent } = await fixture(t, rolesFile);
  const ok = run(home, ['team', 'check-agent', '--agent', 'my-builder', '--cwd', repo, ...parent.argv, '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { allowed: true });
  const denied = run(home, ['team', 'check-agent', '--agent', 'general-purpose', '--cwd', repo, '--json']);
  assert.equal(denied.status, 0, denied.stderr);
  const verdict = JSON.parse(denied.stdout);
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /my-tester/);
});

test('dispatch context names the catalog agents, follows per-launch routing and carries no personal names', async t => {
  const { repo } = await fixture(t, rolesFile);
  const catalog = loadProjectRoleCatalog({ projectRoot: repo });
  const pacing = { providers: { claude: { tier: 'WATCH' }, codex: { tier: 'HEALTHY' } }, nextWriter: 'team-builder-codex' };
  const text = buildDispatchContext({ catalog, pacing, planPath: '/plans/last-plan.md', saved: true });
  assert.match(text, /PLAN APPROVED/);
  assert.match(text, /my-explorer/);
  assert.match(text, /my-builder/);
  assert.match(text, /my-tester/);
  assert.match(text, /\/plans\/last-plan\.md/);
  assert.match(text, /automatic per-launch Kairo route/);
  assert.match(text, /plan critic/i);
  assert.doesNotMatch(text, /Sam/);
  assert.doesNotMatch(text, /team-builder-codex/);
});

test('dispatch context names the agent file roles sync installs when a role has no agents', async t => {
  const { repo } = await fixture(t, rolesFile);
  const text = buildDispatchContext({ catalog: loadProjectRoleCatalog({ projectRoot: repo }), pacing: null, planPath: null, saved: false });
  assert.match(text, /Debugging diagnosis -> team-plan-critic-codex\./);
  assert.doesNotMatch(text, /-> Debugger \(fix\)|-> Reviewer/);
});

test('dispatch context skips the plan critic when every provider is constrained and says when the plan was not saved', async t => {
  const { repo } = await fixture(t, rolesFile);
  const catalog = loadProjectRoleCatalog({ projectRoot: repo });
  const pacing = { providers: { claude: { tier: 'CRITICAL' }, codex: { tier: 'CONSERVE' } } };
  const text = buildDispatchContext({ catalog, pacing, planPath: null, saved: false });
  assert.match(text, /Plan critic: skip/);
  assert.match(text, /could not be saved/);
  assert.match(buildDispatchContext({ catalog, pacing: null, planPath: null, saved: false }), /Plan critic \(LARGE/);
});

test('team dispatch CLI saves the approved plan under Kairo home and returns the context', async t => {
  const { home, repo } = await fixture(t, rolesFile);
  const ran = run(home, ['team', 'dispatch', '--cwd', repo, '--json'], '# Plan\n- step one\n');
  assert.equal(ran.status, 0, ran.stderr);
  const result = JSON.parse(ran.stdout);
  assert.equal(result.saved, true);
  assert.equal(result.planPath, lastPlanPath(home, repo));
  assert.equal(await readFile(result.planPath, 'utf8'), '# Plan\n- step one\n');
  assert.match(result.context, /PLAN APPROVED/);
  assert.ok(result.context.includes('Step | Role | Model (provider) | Inline or delegated'));
  assert.ok(result.context.includes('kairo team route --role ROLE'));
  assert.ok(result.context.includes('Orchestrator (session model)'));
  assert.match(result.context, /my-builder/);
});

const CODEGRAPH_SAMPLE = root => `<codegraph_context note="Structural context">
**Exploration: how does routing work**

Found 61 symbols across 6 files.

**Blast radius — what depends on these (update/verify before editing)**

- \`route\` (src/real.js:3) — 1 caller in \`src/real.js\`; tests: \`test/real.test.js\`
- \`gone\` (src/removed.js:9) — 2 callers in \`src/removed.js\`
- \`piThing\` (third_party/pi/core.js:4) — 1 caller in \`third_party/pi/core.js\`
- \`other\` (src/real.js:30) — 1 caller in \`src/real.js\`

**Relationships**

**calls:**
- a → b

**Source Code**

> verbatim source follows

\`\`\`javascript
1\tconst secret = 1;
\`\`\`
</codegraph_context>`;

async function codegraphRepo(t) {
  const f = await fixture(t);
  await mkdir(join(f.repo, 'src'), { recursive: true });
  await mkdir(join(f.repo, 'third_party', 'pi'), { recursive: true });
  await writeFile(join(f.repo, 'src', 'real.js'), 'x');
  await writeFile(join(f.repo, 'third_party', 'pi', 'core.js'), 'x');
  return f;
}

test('codegraph context keeps only relevant, existing, non-vendored symbols and drops source and relationships', async t => {
  const { repo } = await codegraphRepo(t);
  const out = filterCodegraphContext(CODEGRAPH_SAMPLE(repo), { projectRoot: repo });
  assert.match(out, /route/);
  assert.match(out, /other/);
  assert.doesNotMatch(out, /gone/);
  assert.doesNotMatch(out, /third_party/);
  assert.doesNotMatch(out, /secret/);
  assert.doesNotMatch(out, /Relationships/);
  assert.match(out, /codegraph_explore/);
  assert.ok(out.length <= 1500, `length ${out.length}`);
});

test('codegraph context is empty when nothing relevant survives or the input is empty', async t => {
  const { repo } = await codegraphRepo(t);
  assert.equal(filterCodegraphContext('', { projectRoot: repo }), '');
  const only = '**Blast radius — x**\n\n- `gone` (third_party/pi/core.js:4) — 1 caller\n';
  assert.equal(filterCodegraphContext(only, { projectRoot: repo }), '');
});

test('team prompt-context CLI runs codegraph prompt-hook and prints the filtered context; fails open without it', async t => {
  const { base, home, repo } = await codegraphRepo(t);
  const bin = join(base, 'bin');
  await mkdir(bin, { recursive: true });
  const sample = join(base, 'sample.txt');
  await writeFile(sample, CODEGRAPH_SAMPLE(repo));
  await writeFile(join(bin, 'codegraph'), `#!/bin/sh\ncat "${sample}"\n`);
  await chmod(join(bin, 'codegraph'), 0o755);
  const input = JSON.stringify({ prompt: 'how does routing work', cwd: repo });
  const ran = run(home, ['team', 'prompt-context', '--cwd', repo], input, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /route/);
  assert.doesNotMatch(ran.stdout, /third_party/);
  const missing = run(home, ['team', 'prompt-context', '--cwd', repo], input, { PATH: dirOfNode() });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout.trim(), '');
});
function dirOfNode() { return resolve(process.execPath, '..'); }
