// L2 U5 (T6a): the MA55 delivery gate. Spec: odd/tasks/l2-global-install.md T6, S3.
// Every test uses an isolated Kairo home and a scratch repository whose remote is a non-resolvable URL: nothing here reaches a real remote.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, chmod, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { guardDecision } from '../src/global/team/write-guard.js';
import { classifyDelivery } from '../src/global/team/delivery-commands.js';
import { deliveryAuthorizationPath, runDeliveryCli, readDeliveryAuthorizations } from '../src/global/team/delivery-authorization.js';
import { runCodexGuardHook } from '../src/global/hosts/codex-guard-hook.js';
import { responsibilityLaunchState } from '../src/global/team/responsibility-launch.js';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { fallbackTransportFor, DELIVERY_PERMISSION } from '../src/global/hosts/transport-agents.js';

const REMOTE = 'https://remote.invalid/owner/repo.git';
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t.invalid', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function world(t, { remote = REMOTE } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-u5-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home'), project = join(base, 'project');
  await mkdir(home, { recursive: true }); await mkdir(project, { recursive: true });
  git(project, 'init', '-q', '-b', 'feat/x');
  await writeFile(join(project, 'a.txt'), 'a');
  git(project, 'add', 'a.txt'); git(project, 'commit', '-qm', 'one');
  if (remote) git(project, 'remote', 'add', 'origin', remote);
  const out = [], errors = [];
  const authorize = async (operations, extra = {}, deps = {}) => {
    const saved = process.exitCode; process.exitCode = undefined;
    const result = await runDeliveryCli({ cwd: project, deliveryAction: 'authorize', operations, yes: true, ...extra },
      { homeDir: home, isInteractive: () => true, log: line => out.push(line), error: line => errors.push(line), ...deps });
    const exitCode = process.exitCode ?? 0; process.exitCode = saved;
    return { result, exitCode };
  };
  // The guard, as every host reaches it: guardDecision (what `kairo team guard` runs) with the call a host sends.
  const guard = (call, { cwd = project, now } = {}) => guardDecision({ host: 'claude-code', tool: 'Bash', ...call }, { homeDir: home, cwd, ...(now ? { now } : {}) });
  const deliverer = (command, extra = {}) => guard({ command, delegated: true, callerAgent: 'kairo-deliverer', ...extra });
  return { base, home, project, git: (...args) => git(project, ...args), authorize, guard, deliverer, out, errors, storePath: deliveryAuthorizationPath(home, project) };
}

// ---------------------------------------------------------------------------------------------------------------------------- G1
test('G1: the guard takes the role of a delegated agent from the host agent type only; no usable agent type denies delivery', async t => {
  const w = await world(t);
  assert.equal((await w.authorize('push')).exitCode, 0);
  assert.equal((await w.deliverer('git push origin feat/x')).allow, true);
  // The host reports no agent type: the role cannot be established.
  const none = await w.guard({ command: 'git push origin feat/x', delegated: true });
  assert.equal(none.allow, false); assert.match(none.reason, /role of the delegated agent cannot be established/);
  // A role claimed in the call is ignored for a delegated agent: the agent type decides.
  const claimed = await w.guard({ command: 'git push origin feat/x', delegated: true, callerAgent: 'kairo-builder', role: 'Deliverer' });
  assert.equal(claimed.allow, false); assert.match(claimed.reason, /authorized-delivery/);
  const unknown = await w.guard({ command: 'git push origin feat/x', delegated: true, callerAgent: 'general-purpose' });
  assert.equal(unknown.allow, false);
  // A delegated agent never delivers as the orchestrator: no delegated flag is the main session.
  const main = await w.guard({ command: 'git push origin feat/x', scope: 'delivery' });
  assert.equal(main.allow, false); assert.match(main.reason, /orchestrator does not deliver/);
});

test('G1: through the executable CLI, kairo team guard answers a delegated Deliverer call and exits 1 when it denies', async t => {
  const w = await world(t);
  await w.authorize('push');
  const run = payload => spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'guard', '--json', '--cwd', w.project], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, HARNESS_HOME: w.home } });
  const allowed = run({ host: 'claude-code', tool: 'Bash', command: 'git push origin feat/x', delegated: true, callerAgent: 'kairo-deliverer' });
  assert.equal(allowed.status, 0, allowed.stderr); assert.equal(JSON.parse(allowed.stdout).allow, true);
  const denied = run({ host: 'claude-code', tool: 'Bash', command: 'git push origin feat/x', delegated: true });
  assert.equal(denied.status, 1); assert.equal(JSON.parse(denied.stdout).allow, false);
  const notDelivery = run({ host: 'claude-code', tool: 'Bash', command: 'npm test', scope: 'delivery', delegated: true, callerAgent: 'kairo-builder' });
  assert.equal(notDelivery.status, 0); assert.equal(JSON.parse(notDelivery.stdout).allow, true);
});

// ---------------------------------------------------------------------------------------------------------------------------- G2
test('G2: authorize previews without --yes and writes nothing', async t => {
  const w = await world(t);
  const { result, exitCode } = await w.authorize('push,pr-create', { yes: false });
  assert.equal(exitCode, 0); assert.equal(result.applied, false);
  assert.equal(readDeliveryAuthorizations(w.home, w.project).state, 'absent');
  assert.match(w.out.at(-1), /Preview only/);
});

test('G2: authorize --yes needs an interactive terminal; the executable CLI has none and refuses', async t => {
  const w = await world(t);
  const refused = await w.authorize('push', {}, { isInteractive: () => false });
  assert.equal(refused.exitCode, 1); assert.match(w.errors.at(-1), /interactive terminal/);
  const cli = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'delivery', 'authorize', '--operations', 'push', '--yes', '--cwd', w.project], { encoding: 'utf8', env: { ...process.env, HARNESS_HOME: w.home } });
  assert.equal(cli.status, 1); assert.match(cli.stderr, /interactive terminal/);
  assert.equal(readDeliveryAuthorizations(w.home, w.project).state, 'absent');
});

test('G2: the record binds project, remote, branch, commit, operations and expiry, and is written private', async t => {
  const w = await world(t);
  const now = new Date('2026-12-09T10:00:00.000Z');
  const { result, exitCode } = await w.authorize('push,pr-create,pr-comment', { expiresIn: '2h' }, { now: () => now });
  assert.equal(exitCode, 0); assert.equal(result.applied, true);
  const file = JSON.parse(await readFile(w.storePath, 'utf8'));
  assert.equal(file.schema, 'kairo.delivery-authorization/v1');
  const [record] = file.authorizations;
  assert.equal(record.projectRoot, w.project);
  assert.match(record.projectKey, /^[0-9a-f]{16}$/);
  assert.deepEqual(record.remote, { name: 'origin', url: REMOTE, pushUrl: REMOTE });
  assert.equal(record.branch, 'feat/x');
  assert.equal(record.sha, w.git('rev-parse', 'HEAD'));
  assert.deepEqual(record.operations, ['push', 'pr-create', 'pr-comment']);
  assert.equal(record.createdAt, '2026-12-09T10:00:00.000Z'); assert.equal(record.expiresAt, '2026-12-09T12:00:00.000Z');
  assert.equal((await stat(w.storePath)).mode & 0o777, 0o600);
});

test('G2: related operations run without a per-command confirmation', async t => {
  const w = await world(t);
  await w.authorize('push,pr-create,pr-comment');
  for (const command of ['git push -u origin feat/x', 'gh pr create --title T --body B --base main', 'gh pr comment --body "ci green"']) {
    const decision = await w.deliverer(command);
    assert.equal(decision.allow, true, `${command}: ${decision.reason}`);
  }
});

test('G2: bad input is refused with nothing written (unknown operation, none, too long, detached HEAD, other branch, no remote)', async t => {
  const w = await world(t);
  for (const [operations, extra, pattern] of [
    ['push,teleport', {}, /Unknown delivery operation teleport/], ['', {}, /Name the operations/], ['push', { expiresIn: '25h' }, /at most 24h/],
    ['push', { expiresIn: 'soon' }, /--expires-in/], ['push', { branch: 'main' }, /not the checked-out branch/], ['push', { remote: 'upstream' }, /no remote upstream/],
  ]) {
    const { exitCode } = await w.authorize(operations, extra);
    assert.equal(exitCode, 1, operations); assert.match(w.errors.at(-1), pattern);
  }
  w.git('checkout', '-q', '--detach');
  assert.equal((await w.authorize('push')).exitCode, 1); assert.match(w.errors.at(-1), /detached HEAD/);
  assert.equal(readDeliveryAuthorizations(w.home, w.project).state, 'absent');
});

test('G2: revoke removes the authorization and status reports it', async t => {
  const w = await world(t);
  await w.authorize('push');
  assert.equal((await w.deliverer('git push origin feat/x')).allow, true);
  const run = deliveryAction => runDeliveryCli({ cwd: w.project, deliveryAction, json: true }, { homeDir: w.home, log: line => w.out.push(line), error: line => w.errors.push(line) });
  assert.equal((await run('status')).records.length, 1);
  assert.equal((await run('revoke')).removed, 1);
  assert.equal((await w.deliverer('git push origin feat/x')).allow, false);
});

// ---------------------------------------------------------------------------------------------------------------------------- G3
test('G3: delivery is allowed only for the Deliverer under a record that matches project, remote, branch, commit, operation and time', async t => {
  const w = await world(t);
  const now = new Date('2026-12-09T10:00:00.000Z');
  await w.authorize('push', {}, { now: () => now });
  const at = minutes => ({ now: () => new Date(now.getTime() + minutes * 60000) });
  const call = (command = 'git push origin feat/x', extra = {}) => w.guard({ command, delegated: true, callerAgent: 'kairo-deliverer', ...extra }, extra.opts);
  assert.equal((await w.guard({ command: 'git push origin feat/x', delegated: true, callerAgent: 'kairo-deliverer' }, at(29))).allow, true);
  const expired = await w.guard({ command: 'git push origin feat/x', delegated: true, callerAgent: 'kairo-deliverer' }, at(31));
  assert.equal(expired.allow, false); assert.match(expired.reason, /expired/);
  // Unlisted operation.
  const unlisted = await w.guard({ command: 'git push --force origin feat/x', delegated: true, callerAgent: 'kairo-deliverer' }, at(1));
  assert.equal(unlisted.allow, false); assert.match(unlisted.reason, /operation not listed \(push-force\)/);
  const pr = await w.guard({ command: 'gh pr create --title T --body B', delegated: true, callerAgent: 'kairo-deliverer' }, at(1));
  assert.equal(pr.allow, false); assert.match(pr.reason, /operation not listed \(pr-create\)/);
  // Other branch pushed by name.
  const otherBranch = await w.guard({ command: 'git push origin feat/x:main', delegated: true, callerAgent: 'kairo-deliverer' }, at(1));
  assert.equal(otherBranch.allow, false); assert.match(otherBranch.reason, /another branch/);
  assert.ok(call);
  // Another role never delivers, record or not.
  for (const agent of ['kairo-builder', 'kairo-explorer', 'kairo-reviewer', 'kairo-test-repro-runner']) {
    const decision = await w.guard({ command: 'git push origin feat/x', delegated: true, callerAgent: agent }, at(1));
    assert.equal(decision.allow, false, agent);
  }
});

test('G3: a changed commit, another branch, another remote and another project each deny', async t => {
  const w = await world(t);
  await w.authorize('push,pr-create');
  assert.equal((await w.deliverer('git push origin feat/x')).allow, true);
  // Another remote URL behind the same name.
  w.git('remote', 'set-url', 'origin', 'https://other.invalid/o/r.git');
  const remote = await w.deliverer('git push origin feat/x');
  assert.equal(remote.allow, false); assert.match(remote.reason, /another remote/);
  w.git('remote', 'set-url', 'origin', REMOTE);
  // The push target may not be named by URL either.
  const byUrl = await w.deliverer('git push https://other.invalid/o/r.git feat/x');
  assert.equal(byUrl.allow, false); assert.match(byUrl.reason, /another remote/);
  assert.equal((await w.deliverer('git push origin feat/x')).allow, true);
  // Another branch.
  w.git('checkout', '-q', '-b', 'feat/other');
  const branch = await w.deliverer('git push origin feat/other');
  assert.equal(branch.allow, false); assert.match(branch.reason, /another branch/);
  w.git('checkout', '-q', 'feat/x');
  // A new commit changes the SHA.
  await writeFile(join(w.project, 'b.txt'), 'b'); w.git('add', 'b.txt'); w.git('commit', '-qm', 'two');
  const moved = await w.deliverer('git push origin feat/x');
  assert.equal(moved.allow, false); assert.match(moved.reason, /another commit/);
  // The record of this project never opens another project: same home, second repository with the same branch and remote.
  const second = join(w.base, 'second'); await mkdir(second);
  git(second, 'init', '-q', '-b', 'feat/x'); await writeFile(join(second, 'a.txt'), 'a'); git(second, 'add', 'a.txt'); git(second, 'commit', '-qm', 'one'); git(second, 'remote', 'add', 'origin', REMOTE);
  const other = await w.guard({ command: 'git push origin feat/x', delegated: true, callerAgent: 'kairo-deliverer' }, { cwd: second });
  assert.equal(other.allow, false); assert.match(other.reason, /no authorization exists/);
  // A second authorization from the human at the new commit reopens delivery of that commit only.
  await w.authorize('push');
  assert.equal((await w.deliverer('git push origin feat/x')).allow, true);
});

test('G3: the record is validated on read: foreign key, links, loose permissions, corruption and unknown schema authorize nothing', async t => {
  const w = await world(t);
  await w.authorize('push');
  const good = await readFile(w.storePath, 'utf8');
  const denied = async label => { const d = await w.deliverer('git push origin feat/x'); assert.equal(d.allow, false, label); assert.match(d.reason, /store is invalid/, label); };
  await chmod(w.storePath, 0o666); await denied('group and world writable');
  await chmod(w.storePath, 0o600);
  assert.equal((await w.deliverer('git push origin feat/x')).allow, true);
  await writeFile(w.storePath, '{ not json'); await chmod(w.storePath, 0o600); await denied('corrupt');
  await writeFile(w.storePath, JSON.stringify({ schema: 'other/v9', authorizations: [] })); await chmod(w.storePath, 0o600); await denied('schema');
  const forged = JSON.parse(good); forged.authorizations[0].projectKey = 'ffffffffffffffff';
  await writeFile(w.storePath, JSON.stringify(forged)); await chmod(w.storePath, 0o600); await denied('another project key');
  const longer = JSON.parse(good); longer.authorizations[0].expiresAt = '2099-01-01T00:00:00.000Z';
  await writeFile(w.storePath, JSON.stringify(longer)); await chmod(w.storePath, 0o600); await denied('expiry beyond the 24h cap');
  const widened = JSON.parse(good); widened.authorizations[0].operations = ['push', 'api-write'];
  await writeFile(w.storePath, JSON.stringify(widened)); await chmod(w.storePath, 0o600); await denied('operation outside the vocabulary');
  await rm(w.storePath);
  const target = join(w.base, 'elsewhere.json'); await writeFile(target, good); await chmod(target, 0o600);
  await symlink(target, w.storePath); await denied('symbolic link');
});

test('G3: the guard denies every write that names the authorization store, for every role and tool', async t => {
  const w = await world(t);
  await w.authorize('push');
  const store = w.storePath;
  for (const agent of ['kairo-builder', 'kairo-deliverer', 'kairo-documenter', 'kairo-explorer', undefined]) {
    for (const call of [
      { tool: 'Write', paths: [store] }, { tool: 'Edit', paths: [store] },
      { tool: 'Bash', command: `echo '{}' > ${store}` }, { tool: 'Bash', command: `cp /tmp/forged.json ${store}` },
      { tool: 'Bash', command: `cp /tmp/forged.json ${dirname(store)}/delivery-auth*` },
      { tool: 'Bash', command: 'kairo team delivery authorize --operations push --yes' },
      { tool: 'Bash', command: `cat ${store}` },
    ]) {
      const full = await w.guard({ ...call, ...(agent ? { delegated: true, callerAgent: agent } : {}) });
      assert.equal(full.allow, false, `${agent}: ${JSON.stringify(call)}`);
      const only = await w.guard({ ...call, scope: 'delivery', ...(agent ? { delegated: true, callerAgent: agent } : {}) });
      assert.equal(only.allow, false, `${agent} (delivery scope): ${JSON.stringify(call)}`);
    }
  }
  // Through a symbolic link that points at the store.
  const link = join(w.base, 'innocent.json'); await symlink(store, link);
  assert.equal((await w.guard({ tool: 'Write', paths: [link], delegated: true, callerAgent: 'kairo-builder' })).allow, false);
  // Revoke and status stay available.
  assert.equal((await w.guard({ command: 'kairo team delivery status --json', scope: 'delivery', delegated: true, callerAgent: 'kairo-builder' })).allow, true);
});

test('G3: a change outside delivery is not touched by the delivery-only scope', async t => {
  const w = await world(t);
  for (const command of ['npm test', 'git status', 'git log --grep push', 'gh pr view 3', 'git commit -m "push the button"', 'echo git push', "cat <<'EOF'\ngit push origin x\nEOF"]) {
    const decision = await w.guard({ command, scope: 'delivery', delegated: true, callerAgent: 'kairo-builder' });
    assert.equal(decision.allow, true, `${command}: ${decision.reason}`);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------- G4
const VARIANTS = [
  'git push origin feat/x', 'env -i git push origin feat/x', 'env GIT_TRACE=1 git push origin feat/x', 'command git push origin feat/x', '/usr/bin/git push origin feat/x',
  'git -c push.default=matching push origin feat/x', 'git -C . push origin feat/x', 'sh -c "git push origin feat/x"', "bash -c 'env git push origin feat/x'", "eval 'git push origin feat/x'",
  'timeout 30 git push origin feat/x', 'nice -n 5 git push origin feat/x', 'echo x | xargs git push origin', 'git push', 'git push --all', 'git push --mirror origin',
  'gh pr create --title T --body B', 'gh pr merge 3 --squash', 'gh pr edit 3 --title T', 'gh pr ready 3', 'gh pr comment 3 --body hi', 'gh pr close 3', 'gh release create v1 --notes n',
  'gh release delete v1', 'gh api -X POST repos/o/r/pulls -f title=t', 'gh api repos/o/r/releases -f tag_name=v1', 'gh api --method=PATCH repos/o/r/pulls/3', 'gh api graphql -f query=x',
  'git send-pack origin feat/x', "python3 -c \"import subprocess; subprocess.run(['git','push','origin','x'])\"", 'git pu""sh origin feat/x',
];
test('G4: every spelling of a delivery reaches the same decision: no role but the authorized Deliverer delivers', async t => {
  const w = await world(t);
  for (const command of VARIANTS) {
    const named = classifyDelivery(command.replace(/pu""sh/, 'push'));
    assert.ok(named.operations.length || named.opaque.length, `classified as delivery: ${command}`);
    for (const agent of [undefined, 'kairo-builder', 'kairo-explorer', 'kairo-reviewer', 'kairo-documenter', 'kairo-claude', 'kairo-codex']) {
      const call = { command, ...(agent ? { delegated: true, callerAgent: agent } : {}) };
      assert.equal((await w.guard(call)).allow, false, `full guard, ${agent ?? 'orchestrator'}: ${command}`);
      assert.equal((await w.guard({ ...call, scope: 'delivery' })).allow, false, `delivery scope, ${agent ?? 'orchestrator'}: ${command}`);
    }
  }
});

test('G4: with a record, the Deliverer still cannot reach a delivery the record does not bind (wrappers, redirects, api writes, ambiguous targets)', async t => {
  const w = await world(t);
  await w.authorize('push,push-force,push-delete,pr-create,pr-merge,pr-comment,release-create,pr-edit,pr-ready,pr-close,release-delete');
  const allowed = ['git push origin feat/x', 'env git push origin feat/x', 'git push -u origin HEAD', 'git push origin feat/x:feat/x', 'git push --force-with-lease origin feat/x', 'gh pr create --title T --body B', 'gh pr merge --squash', 'gh pr comment --body ok', 'gh release create v1 --notes n'];
  for (const command of allowed) { const d = await w.deliverer(command); assert.equal(d.allow, true, `${command}: ${d.reason}`); }
  const refused = ['git push', 'git push origin', 'git push origin feat/x feat/y', 'git push --all origin', 'git push --mirror origin', 'git push --no-verify origin feat/x', 'git push origin other:feat/x',
    'git -C /tmp push origin feat/x', 'git --git-dir=/tmp/x push origin feat/x', 'git -c core.hooksPath=/dev/null push origin feat/x', 'cd /tmp && git push origin feat/x',
    'gh pr merge 3', 'gh pr comment 3 --body x', 'gh pr merge feat/y', 'gh pr create --repo other/repo --title T --body B', 'gh -R other/repo pr create', 'gh pr create --head other --title T --body B',
    'gh api -X POST repos/o/r/pulls', 'gh api repos/o/r/releases -f tag_name=v1', 'git send-pack origin feat/x', "python3 -c \"import os; os.system('git push')\"", 'gh release create v1 --target other-branch'];
  for (const command of refused) { const d = await w.deliverer(command); assert.equal(d.allow, false, command); }
  // gh resolves its repository from the remotes: a second remote makes it ambiguous.
  w.git('remote', 'add', 'upstream', 'https://up.invalid/o/r.git');
  const ambiguous = await w.deliverer('gh pr create --title T --body B');
  assert.equal(ambiguous.allow, false); assert.match(ambiguous.reason, /exactly one remote/);
  assert.equal((await w.deliverer('git push origin feat/x')).allow, true);
});

test('G4: the Codex hook, the OpenCode plugin and kairo-codex reach the same decision through the core guard', async t => {
  const w = await world(t);
  await w.authorize('push');
  const env = { ...process.env, HARNESS_HOME: w.home };
  const hook = (agent_type, command) => runCodexGuardHook({ hook_event_name: 'PreToolUse', agent_type, tool_name: 'Bash', cwd: w.project, tool_input: { command } }, { homeDir: w.home, env, run: (node, args, init) => spawnSync(node, args, { ...init, env }) });
  assert.deepEqual(hook('kairo-deliverer', 'git push origin feat/x'), {}, 'authorized Deliverer');
  for (const agent_type of ['kairo-builder', 'kairo-codex', 'kairo-claude', 'default', 'orchestrator']) {
    const out = hook(agent_type, 'git push origin feat/x');
    assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny', agent_type);
  }
  assert.equal(hook('kairo-deliverer', 'gh api -X POST repos/o/r/pulls').hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(hook('kairo-deliverer', 'env -i git push origin feat/x').hookSpecificOutput?.permissionDecision, 'deny');
  w.git('checkout', '-q', '-b', 'feat/other');
  assert.equal(hook('kairo-deliverer', 'git push origin feat/other').hookSpecificOutput?.permissionDecision, 'deny', 'another branch');
  w.git('checkout', '-q', 'feat/x');
  // OpenCode: a child session of the Deliverer, with the core resolved the same way.
  const { createKairoGuardSetup } = await import('../src/global/hosts/opencode-guard-plugin.js');
  let callback;
  await createKairoGuardSetup({ run: (node, args, init) => spawnSync(node, args, { ...init, env }) })({
    location: { directory: w.project },
    session: { get: async ({ sessionID }) => ({ id: sessionID, parentID: sessionID === 'child' ? 'main' : undefined }) },
    tool: { hook: async (_, fn) => { callback = fn; } },
  });
  await callback({ sessionID: 'child', agent: 'kairo-deliverer', tool: 'bash', input: { command: 'git push origin feat/x' } });
  await assert.rejects(callback({ sessionID: 'child', agent: 'kairo-builder', tool: 'bash', input: { command: 'git push origin feat/x' } }), /denied/);
  await assert.rejects(callback({ sessionID: 'main', tool: 'bash', input: { command: 'git push origin feat/x' } }), /denied/);
});

test('G4: kairo team exec is no delivery path: the transports hold no delivery role and never launch the Deliverer', async t => {
  const w = await world(t);
  await w.authorize('push');
  // The transport wrappers are named agents, not roles: the guard knows no permission for them.
  for (const agent of ['kairo-claude', 'kairo-codex', 'kairo-opencode', 'kairo-gemini', 'kairo-cursor']) {
    const decision = await w.guard({ command: 'git push origin feat/x', delegated: true, callerAgent: agent });
    assert.equal(decision.allow, false, agent);
  }
  assert.equal(fallbackTransportFor('claude', DELIVERY_PERMISSION), null);
});

// ---------------------------------------------------------------------------------------------------------------------------- G5
test('G5: the Deliverer launches through its role agent (where the gate holds) and never through kairo-claude', async t => {
  const catalog = await loadProjectRoleCatalog(process.cwd());
  const viaRole = responsibilityLaunchState({ role: 'Deliverer', catalog, known: new Set(['kairo-deliverer', 'kairo-claude']), provider: 'claude' });
  assert.equal(viaRole.launchable, true); assert.equal(viaRole.launchAgent, 'kairo-deliverer'); assert.equal(viaRole.transport, undefined);
  const viaTransport = responsibilityLaunchState({ role: 'Deliverer', catalog, known: new Set(['kairo-claude']), provider: 'claude' });
  assert.equal(viaTransport.launchable, false); assert.match(viaTransport.reason, /Not via kairo-claude/); assert.match(viaTransport.reason, /MA55/);
  // The transport child is a main session: its delivery is the orchestrator's, so it is denied by the same gate.
  const w = await world(t);
  await w.authorize('push');
  assert.equal((await w.guard({ command: 'git push origin feat/x', scope: 'delivery' })).allow, false);
});

// ---------------------------------------------------------------------------------------------------------------------------- G6
test('G6: the Deliverer role names no fixed model: the route of the role picks provider and model, only Claude or Codex', async t => {
  const { ROLE_REGISTRY } = await import('../src/global/intelligence/role-registry.js');
  const entry = ROLE_REGISTRY.Deliverer;
  assert.equal(entry.permission, 'authorized-delivery');
  for (const field of ['model', 'modelId', 'provider', 'effort']) assert.equal(Object.hasOwn(entry, field), false, `Deliverer role has no fixed ${field}`);
  const { KIT_AGENTS } = await import('../src/global/hosts/claude-kit.js');
  const kit = KIT_AGENTS.find(agent => agent.role === 'Deliverer');
  assert.ok(kit, 'the kit ships the Deliverer agent');
  assert.equal(/\bmodel\s*:/i.test(JSON.stringify(kit)), false, 'the kit definition fixes no model');
  const scratch = await mkdtemp(join(tmpdir(), 'kairo-u5-route-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const home = join(scratch, 'home'), project = join(scratch, 'project');
  await mkdir(home); await mkdir(project); git(project, 'init', '-q', '-b', 'main');
  const run = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'route', '--role', 'Deliverer', '--json', '--cwd', project], { encoding: 'utf8', env: { ...process.env, HARNESS_HOME: home } });
  const route = JSON.parse(run.stdout);
  // Whatever the route decides, no opencode provider and no pinned file model enters; a routed answer names a Claude or Codex provider only.
  if (route.provider) assert.ok(['claude', 'codex'].includes(route.provider), `provider ${route.provider}`);
  assert.equal(JSON.stringify(route).includes('opencode'), false);
});

// ------------------------------------------------------------------------------------------------------------ previous behavior
test('previous behavior: the pure guard keeps the orchestrator, the Deliverer permission and the read-only commands as before', async t => {
  const w = await world(t);
  for (const command of ['git status', 'git commit -m "feat: x"', 'gh pr view 3', 'npm test', 'kairo doctor']) assert.equal((await w.guard({ command })).allow, true, command);
  for (const command of ['git push', 'git push origin feat/x', "sh -c 'git push'", 'gh pr comment 1']) assert.equal((await w.guard({ command })).allow, false, command);
  // No delegated flag: the legacy hosts keep sending the role they resolved themselves.
  assert.equal((await w.guard({ command: 'git push origin feat/x', role: 'Deliverer' })).allow, false, 'a Deliverer role without a record no longer delivers');
  assert.equal((await w.guard({ command: 'git status', role: 'Deliverer' })).allow, true);
});
