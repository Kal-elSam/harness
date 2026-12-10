// L2 T6 (MA55) correction L31: the delivery gate fails closed. A command whose delivery status cannot be established is opaque delivery (denied
// unless the authorized Deliverer holds a matching record, and opaque text is never authorized by a record). Spec: odd/tasks/l2-global-install.md
// T6, S3, R5, L23, L24, L26. Every test uses an isolated Kairo home and a scratch repository whose remote is a non-resolvable URL.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { guardDecision } from '../src/global/team/write-guard.js';
import { classifyDelivery, namesNoDelivery } from '../src/global/team/delivery-commands.js';
import { deliveryAuthorizationPath, runDeliveryCli, verifyDeliveryAuthorization } from '../src/global/team/delivery-authorization.js';
import { runRecordLaunchCli, launchLedgerPath } from '../src/global/team/launch-ledger.js';

const REMOTE = 'https://remote.invalid/owner/repo.git';
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t.invalid', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function world(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-l31-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home'), project = join(base, 'project');
  await mkdir(home, { recursive: true }); await mkdir(project, { recursive: true });
  git(project, 'init', '-q', '-b', 'feat/x');
  await writeFile(join(project, 'a.txt'), 'a');
  git(project, 'add', 'a.txt'); git(project, 'commit', '-qm', 'one');
  git(project, 'remote', 'add', 'origin', REMOTE);
  const authorize = async operations => {
    const saved = process.exitCode; process.exitCode = undefined;
    await runDeliveryCli({ cwd: project, deliveryAction: 'authorize', operations, yes: true }, { homeDir: home, isInteractive: () => true, log: () => {}, error: () => {} });
    const exitCode = process.exitCode ?? 0; process.exitCode = saved;
    return exitCode;
  };
  const guard = call => guardDecision({ host: 'claude-code', tool: 'Bash', ...call }, { homeDir: home, cwd: project });
  return { home, project, authorize, guard, storePath: deliveryAuthorizationPath(home, project) };
}

// The four verifier blockers (independent Reviewer, live probes on 28f2be36b), each with its spellings.
const V1 = ["ssh host 'git push origin feat/x'", 'ssh -p 22 host git push origin feat/x', "ssh host \"gh pr create --title T --body B\"", "su -c 'git push origin feat/x'", "tmux send-keys 'git push origin feat/x' Enter"];
const V3 = ['$(echo git) push origin feat/x', '`echo git` push origin feat/x', 'X=git; $X push origin feat/x', '${G}it push origin feat/x', '"$(echo git)" push origin feat/x', "$'git' push origin feat/x",
  'X=g; Y=it; $X$Y push origin feat/x', 'env $CMD push origin feat/x', 'timeout 30 $CMD push origin feat/x', '/usr/bin/g?t push origin feat/x', '/usr/bin/g[i]t push origin feat/x', '{git,push,origin,feat/x}', 'git $VERB origin feat/x'];
const V4 = ['X="git push origin feat/x"; eval "$X"', 'eval "$X"', 'eval "$(cat /tmp/plan.txt)"', 'sh -c "$CMD"', 'bash -c "$X push origin feat/x"', 'eval "echo $X"', 'sh -c "echo $X"'];
// A backslash inside a word is removed by the shell: these are the plain delivery, and are classified as it.
const V2 = ['g\\it push origin feat/x', '\\git push origin feat/x', 'git pu\\sh origin feat/x', "sh -c 'g\\it push origin feat/x'", 'env g\\it push origin feat/x'];

const ORDINARY = ['git status', 'git log --oneline -5', 'git diff HEAD~1 | head -20', 'gh pr view 3', 'gh pr list', 'gh api repos/o/r/pulls', 'npm test', 'npm run build', 'make build', 'ls -la', 'node --test test/a.test.js',
  'git commit -m "push the button"', 'echo git push', 'cd "$PWD" && npm test', 'timeout 60 npm test -- $FILES', 'FOO=bar npm test', '$HOME/bin/tool --flag', 'git -C "$REPO" status', 'echo $(git rev-parse HEAD)',
  'VAR=$(git rev-parse HEAD) npm test', 'git log --format=%H $(git rev-parse HEAD~1)..HEAD', 'for f in $(ls); do echo $f; done', 'ssh host uptime', 'ssh "$HOST" ls -la', 'if [ -n "$X" ]; then echo ok; fi',
  'git status; echo $?', "git commit -m \"$(cat <<'EOF'\nfix: x\nEOF\n)\"", 'export PATH="$HOME/bin:$PATH" && npm test', 'cd "$(mktemp -d)" && ls', 'ls *.js', 'rm -rf ./build/*', 'cat {a,b}.txt', 'echo ${HOME}', 'make publish', 'npm run release', 'sed -n "1,5p" a.txt', 'bash -c "npm test"', "sh -c 'echo $HOME'", 'eval "echo hi"', 'xargs -I{} echo {}', 'cat <<EOF\ngit push origin x\nEOF'];

test('V1: ssh and the other remote-exec wrappers whose arguments name a delivery verb are opaque delivery', () => {
  for (const command of V1) {
    const classified = classifyDelivery(command);
    assert.ok(classified.opaque.length > 0, `opaque: ${command}`);
    assert.equal(namesNoDelivery(classified), false, command);
  }
});

test('V2: a backslash inside a word is removed like the shell does, so the delivery is detected as the plain one', () => {
  for (const command of V2) {
    const classified = classifyDelivery(command);
    assert.deepEqual(classified.opaque, [], command);
    assert.deepEqual(classified.operations.map(op => op.operation), ['push'], command);
    assert.deepEqual(classified.operations[0].refspecs, ['feat/x'], command);
  }
});

test('V3: a command word built by substitution, expansion, a glob or a brace expansion is opaque delivery', () => {
  for (const command of V3) assert.ok(classifyDelivery(command).opaque.length > 0, `opaque: ${command}`);
});

test('V4: eval and sh -c of a non-literal text are opaque delivery', () => {
  for (const command of V4) assert.ok(classifyDelivery(command).opaque.length > 0, `opaque: ${command}`);
});

test('V1-V4: the guard denies them for every role (the orchestrator, a delegated Builder and the Deliverer under a matching record); a record never authorizes opaque text', async t => {
  const w = await world(t);
  assert.equal(await w.authorize('push,pr-create'), 0);
  // The plain spelling is the baseline the record does authorize for the Deliverer.
  assert.equal((await w.guard({ command: 'git push origin feat/x', delegated: true, callerAgent: 'kairo-deliverer' })).allow, true);
  for (const command of [...V1, ...V3, ...V4]) {
    const deliverer = await w.guard({ command, delegated: true, callerAgent: 'kairo-deliverer' });
    assert.equal(deliverer.allow, false, `Deliverer: ${command}`);
    assert.match(deliverer.reason, /cannot be established/, command);
    for (const call of [{ delegated: true, callerAgent: 'kairo-builder' }, { delegated: true, callerAgent: 'kairo-claude' }, {}]) {
      for (const scope of [undefined, 'delivery']) {
        const decision = await w.guard({ command, ...call, ...(scope ? { scope } : {}) });
        assert.equal(decision.allow, false, `${call.callerAgent ?? 'orchestrator'} ${scope ?? 'full'}: ${command}`);
      }
    }
  }
});

test('V2: the guard denies a backslash spelling of a delivery for the orchestrator and every delegated role but the Deliverer (as the plain delivery)', async t => {
  const w = await world(t);
  assert.equal(await w.authorize('push'), 0);
  for (const command of V2) {
    for (const call of [{ delegated: true, callerAgent: 'kairo-builder' }, { delegated: true, callerAgent: 'kairo-reviewer' }, {}]) {
      for (const scope of [undefined, 'delivery']) assert.equal((await w.guard({ command, ...call, ...(scope ? { scope } : {}) })).allow, false, `${call.callerAgent ?? 'orchestrator'} ${scope ?? 'full'}: ${command}`);
    }
  }
});

// Second correction of V1: a runner that reads its command text on stdin (at, batch, ssh with no remote command) gets the text by a pipe or a here-string,
// not in its arguments. The text is read like the existing pipe-into-sh rule: opaque when it names git or gh with a delivery verb.
const V1_STDIN = ["echo 'git push origin main' | at now", "printf 'git push\\n' | batch", "echo 'gh pr create --title T' | at 5pm", "echo 'git push origin main' | sudo at now",
  "at now <<< 'git push origin main'", "echo 'git push origin main'|batch", "echo 'git push origin main' | ssh host", "echo 'git push origin main' |& at now"];
const STDIN_ORDINARY = ['echo hello | at now', 'git log | less', 'printf "run tests\\n" | batch', 'echo hello | ssh host', 'git log --oneline | head -5', 'at now < job.sh', 'at -l', 'echo hi || at now'];

test('V1 (stdin): a pipe or here-string that feeds a delivery command text to at, batch or ssh is opaque delivery', () => {
  for (const command of V1_STDIN) {
    const classified = classifyDelivery(command);
    assert.ok(classified.opaque.length > 0, `opaque: ${command}`);
    assert.equal(namesNoDelivery(classified), false, command);
  }
});

test('V1 (stdin): the guard denies them for the orchestrator and every delegated role, the Deliverer included, even under a matching record', async t => {
  const w = await world(t);
  assert.equal(await w.authorize('push,pr-create'), 0);
  for (const command of V1_STDIN) {
    for (const call of [{ delegated: true, callerAgent: 'kairo-deliverer' }, { delegated: true, callerAgent: 'kairo-builder' }, { delegated: true, callerAgent: 'kairo-claude' }, {}]) {
      for (const scope of [undefined, 'delivery']) {
        const decision = await w.guard({ command, ...call, ...(scope ? { scope } : {}) });
        assert.equal(decision.allow, false, `${call.callerAgent ?? 'orchestrator'} ${scope ?? 'full'}: ${command}`);
      }
    }
  }
});

test('previous behavior (stdin): ordinary pipelines into at, batch, ssh and less stay non-delivery and are never opaque', async t => {
  const w = await world(t);
  for (const command of STDIN_ORDINARY) {
    assert.deepEqual(classifyDelivery(command), { operations: [], opaque: [] }, command);
    const decision = await w.guard({ command, scope: 'delivery', delegated: true, callerAgent: 'kairo-builder' });
    assert.equal(decision.allow, true, `${command}: ${decision.reason}`);
  }
});

test('previous behavior: ordinary commands stay non-delivery and are never opaque', async t => {
  for (const command of ORDINARY) {
    const classified = classifyDelivery(command);
    assert.deepEqual(classified, { operations: [], opaque: [] }, command);
  }
  const w = await world(t);
  for (const command of ORDINARY) {
    const decision = await w.guard({ command, scope: 'delivery', delegated: true, callerAgent: 'kairo-builder' });
    assert.equal(decision.allow, true, `${command}: ${decision.reason}`);
  }
});

test('previous behavior: the already detected spellings keep their classification (operation or opaque)', () => {
  const operations = {
    'git push origin feat/x': 'push', 'env -i git push origin feat/x': 'push', 'env GIT_TRACE=1 git push origin feat/x': 'push', 'command git push origin feat/x': 'push', '/usr/bin/git push origin feat/x': 'push',
    'git -c push.default=matching push origin feat/x': 'push', 'git -C . push origin feat/x': 'push', 'sh -c "git push origin feat/x"': 'push', "bash -c 'env git push origin feat/x'": 'push',
    "eval 'git push origin feat/x'": 'push', 'timeout 30 git push origin feat/x': 'push', 'nice -n 5 git push origin feat/x': 'push', 'echo x | xargs git push origin': 'push',
    'git pu""sh origin feat/x': 'push', 'g""it push origin feat/x': 'push', 'git push origin x\ngit push origin y': 'push', "find . -name x -exec sh -c 'git push origin x' \\;": 'push',
    'gh pr create --title T --body B': 'pr-create', 'gh pr merge 3 --squash': 'pr-merge', 'gh release create v1 --notes n': 'release-create', 'gh api -X POST repos/o/r/pulls -f title=t': 'api-write',
    'gh api repos/o/r/releases -f tag_name=v1': 'api-write', 'git send-pack origin feat/x': 'send-pack', 'git push --force origin feat/x': 'push-force',
  };
  for (const [command, operation] of Object.entries(operations)) {
    const classified = classifyDelivery(command);
    assert.equal(classified.operations[0]?.operation, operation, command);
    assert.deepEqual(classified.opaque, [], command);
  }
  for (const command of ["python3 -c \"import subprocess; subprocess.run(['git','push','origin','x'])\"", 'echo "git push origin x" | sh', 'sh deploy.sh git push']) {
    assert.ok(classifyDelivery(command).opaque.length > 0, `opaque: ${command}`);
  }
});

test('root cause: the authorization check never allows a command it established nothing for, even with a record that matches', async t => {
  const w = await world(t);
  assert.equal(await w.authorize('push'), 0);
  const decision = await verifyDeliveryAuthorization({ classified: { operations: [], opaque: [] }, homeDir: w.home, cwd: w.project });
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /names no delivery operation/);
  const opaque = await verifyDeliveryAuthorization({ classified: { operations: [], opaque: ['x'] }, homeDir: w.home, cwd: w.project });
  assert.equal(opaque.allow, false);
});

// ---------------------------------------------------------------------------------------------------------------------------- B4
const EXEC = '22222222-2222-4222-8222-222222222222';
test('B4: runRecordLaunchCli refuses an applied effort: exit 1, a clear error and no ledger row', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kairo-l31-b4-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'), project = join(root, 'project');
  await mkdir(join(project, '.claude', 'agents'), { recursive: true });
  const lines = [];
  const deps = { homeDir: home, userHome: join(root, 'user'), resolveRoot: async () => project, log: line => lines.push(line) };
  const options = (extra = {}) => ({ agent: 'kairo-builder', adapter: 'claude', model: 'claude-foo-1', executionId: EXEC, requestedEffort: 'high', ...extra });
  const saved = process.exitCode;
  try {
    process.exitCode = undefined;
    const refused = await runRecordLaunchCli(options({ effortApplied: true }), deps);
    assert.equal(refused, null);
    assert.equal(process.exitCode, 1);
    assert.match(lines.join('\n'), /--effort-applied only accepts false/);
    await assert.rejects(readFile(launchLedgerPath(home, project), 'utf8'), /ENOENT/);
    // The refusal is for the value true; the recorded not-applied effort and a launch without the flag keep their behavior.
    process.exitCode = undefined;
    await runRecordLaunchCli(options({ effortApplied: false }), deps);
    assert.equal(process.exitCode, undefined);
    const [row] = (await readFile(launchLedgerPath(home, project), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.equal(row.requestedEffort, 'high'); assert.equal(row.effortApplied, false);
  } finally { process.exitCode = saved; }
});
