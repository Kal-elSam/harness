import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bashWritesFiles, checkToolCall } from '../src/global/team/write-guard.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';
import { createScratchRoot } from '../src/global/team/scratch-root.js';

const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-home-'));
const scratchExecutionId = '4a4a4a4a-4a4a-44a4-8a4a-4a4a4a4a4a4a';
const scratchRoot = createScratchRoot({ homeDir: scratchHome, executionId: scratchExecutionId });
const scratchContext = { homeDir: scratchHome, executionId: scratchExecutionId };
after(() => fs.rmSync(scratchHome, { recursive: true, force: true }));

for (const [command, denied] of [

  ["sed -i 's/a/b/' file", true],
  ["sed -i '' 's/a/b/' file", true],
  ["perl -pi -e 's/a/b/' file", true],
  ["python3 - <<'PY'\nopen('file', 'w').write('x')\nPY", true],
  ["python <<'PY'\nprint('x')\nPY", true],
  ["node <<'JS'\nrequire('fs').writeFileSync('file', 'x')\nJS", true],
  ['echo x | tee file', true],
  ['echo x | tee 123', true],
  ['cat tee file', false],
  ['echo sed -i file', false],
  ['echo x | tee -a /tmp/log file', true],
  ['echo x > file', true],
  ['echo x >> "file name"', true],
  ['echo x 2>errors', true],
  ['echo x > /tmp/out', false],
  ['echo x > /private/tmp/scratchpad/out', false],
  ['echo x > /dev/null 2>&1', false],
  ['echo x > /tmp/../repo/file', true],
  ['echo x > /tmp-not-safe/file', true],
  ['git status', false],
  ['npm test', false],
  ['node --test', false],
  ['gh pr view', false],
  ['kairo doctor', false],
  ['claude plugin test integrations/claude-code/kairo-router', false],
  ['ls', false],
  ['grep foo file', false],
  ['cat file', false],
  ['echo "text > file"', false],
  ["gh pr create --body-file - <<'EOF2'\nBefore > after\nEOF2", false],
  ["gh pr create --title x --body \"$(cat <<'EOF2'\nRED 1 -> GREEN\nEOF2\n)\"", false],
  ["sh -c 'sed -i s/a/b/ file'", true],
  ['bash -c "echo x > file"', true],
  ["zsh -c 'git status'", false],
  ['cp src dst', true],
  ['mv a b', true],
  ['touch file', true],
  ['rm -rf build', true],
  ['mkdir out', true],
  ['ln -s a b', true],
  ['truncate -s 0 file', true],
  ['install -m 755 a b', true],
  ['rmdir d', true],
  ['cp src /tmp/dst', true],
  ['cp /tmp/a /tmp/b', false],
  ['rm -rf /private/tmp/claude-501/x', false],
  ['touch /dev/null', false],
  ['git rm file', false],
  ['git mv a b', false],
  ['git commit -m "a -> b"', false],
  ["node -e 'console.log(1>0)'", false],
  ['npm test 2>&1 | tail -3', false],
  ['sed -i s/a/b/ file', true],
  ['echo hi > /private/tmp/x', false],
]) test(`ported shell detection: ${command}`, () => assert.equal(bashWritesFiles(command), denied));
const call = (command, role = 'Master Orchestrator') => checkToolCall({ host: 'codex', role, tool: 'Bash', command });
test('orchestrator write_stdin allows empty polls but denies interactive payloads', () => {
  const poll = checkToolCall({ host: 'codex', role: 'Master Orchestrator', tool: 'write_stdin', stdin: '' });
  assert.equal(poll.allow, true);
  const interactive = checkToolCall({ host: 'codex', role: 'Master Orchestrator', tool: 'write_stdin', stdin: '!touch src/escaped.js\n' });
  assert.equal(interactive.allow, false);
  assert.match(interactive.reason, /stdin|interactive/i);
});

test('scoped-write Builder write_stdin allows interactive payloads', () => {
  assert.equal(checkToolCall({ host: 'codex', role: 'Builder', tool: 'write_stdin', stdin: '!touch src/escaped.js\n' }).allow, true);
});

test('write_stdin denies non-string payloads for every non-scoped-write role', () => {
  for (const role of ['Master Orchestrator', ...Object.keys(ROLE_REGISTRY)]) {
    for (const stdin of [null, false, 0, [], {}, ' ', '\n']) {
      assert.equal(checkToolCall({ host: 'codex', role, tool: 'write_stdin', stdin }).allow,
        ROLE_REGISTRY[role]?.permission === 'scoped-write', `${role}: ${JSON.stringify(stdin)}`);
    }
  }
});

// Coordination and knowledge access must remain available without granting repository writes.
test('all roles can coordinate sessions and consult confirmed knowledge tools', () => {
  const tools = ['spawn_agent', 'wait_agent', 'close_agent', 'update_plan', 'write_stdin',
    'send_message', 'followup_task', 'interrupt_agent', 'list_agents',
    'task', 'todowrite', 'todoread', 'web_search', 'webfetch', 'WebFetch', 'WebSearch',
    'mcp__codegraph__codegraph_explore', 'mcp__engram__mem_search', 'mcp__engram__mem_save',
    'mcp__context7__resolve_library_id', 'mcp__context7__query_docs', 'mcp__graphify__query_graph'];
  for (const role of ['Master Orchestrator', ...Object.keys(ROLE_REGISTRY)]) {
    for (const tool of tools) assert.equal(checkToolCall({ host: 'codex', role, tool }).allow, true, `${role}: ${tool}`);
  }
});

// Unlisted MCP effects require a scoped writer; unknown native/multiplexed tools still fail closed.
test('MCP exceptions do not widen unknown tools or existing write permissions', () => {
  for (const role of ['Master Orchestrator', ...Object.keys(ROLE_REGISTRY)]) {
    for (const tool of ['mcp__claude_ai_Supabase__execute_sql', 'mcp__codegraph__write_file',
      'mcp__graphify__delete_graph', 'mcp__obsidian__unconfirmed_tool', 'mcp__engram_evil__mem_search']) {
      assert.equal(checkToolCall({ host: 'codex', role, tool }).allow,
        ROLE_REGISTRY[role]?.permission === 'scoped-write', `${role}: ${tool}`);
    }
    for (const tool of ['unknown_tool', 'exec', 'parallel', 'multi_tool_use.parallel']) {
      assert.equal(checkToolCall({ host: 'codex', role, tool }).allow, false, `${role}: ${tool}`);
    }
    assert.equal(checkToolCall({ host: 'codex', role, tool: 'Write', paths: ['src/a.js'] }).allow,
      ROLE_REGISTRY[role]?.permission === 'scoped-write', role);
  }
});
for (const prefix of ['', 'rtk ', 'rtk proxy ', 'env ', 'command ', 'sh -c ']) {
  const command = prefix === 'sh -c ' ? "sh -c 'git push'" : `${prefix}git push`;
  test(`delivery denied: ${command}`, () => assert.equal(call(command).allow, false));
}
for (const command of ['git commit -m "feat: x"', 'rtk git status', 'rtk proxy git commit -m x', "cat <<'EOF'\ngit push > file\nEOF", 'npm test', 'node --test', 'gh pr view', 'kairo doctor']) {
  test(`orchestrator allowed: ${command}`, () => assert.equal(call(command).allow, true));
}
for (const [role, entry] of Object.entries(ROLE_REGISTRY)) test(`registry permission: ${role}`, () => {
  const decision = checkToolCall({ host: 'claude', role, tool: 'Write', paths: ['src/a.js'] });
  assert.equal(decision.allow, entry.permission === 'scoped-write');
  assert.equal(call('git push', role).allow, entry.permission === 'authorized-delivery');
});
for (const role of ['Master Orchestrator', 'Execution Coordinator']) {
  for (const command of ['git rm file', 'git mv a b', 'rtk sed -i s/a/b/ file', 'git push && git status', 'echo x; git push', 'git reset --hard', `node -e "require('fs').writeFileSync('x','x')"`])
    test(`${role} cannot mutate: ${command}`, () => assert.equal(call(command, role).allow, false));
}
test('path permissions and unknown inputs fail closed', () => {
  const write = (role, paths, context) => checkToolCall({ host: 'codex', role, tool: 'apply_patch', paths }, context).allow;
  assert.equal(write('Documenter', ['docs/guide.md', 'README.md']), true);
  assert.equal(write('Documenter', ['docs/../src/a.js']), false);
  assert.equal(write('Documenter', []), false);
  assert.equal(write('Test Repro Runner', [path.join(scratchRoot, 'probe.js')], scratchContext), true);
  assert.equal(write('Test Repro Runner', [path.join(os.tmpdir(), 'probe.js')], scratchContext), false); // the shared temp directory is no root
  assert.equal(write('Test Repro Runner', [path.join(scratchRoot, 'probe.js')]), false); // no execution identity, no root
  assert.equal(write('Test Repro Runner', ['/tmp/probe.js']), false);
  assert.equal(write('Test Repro Runner', ['/tmp/../repo/a']), false);
  assert.equal(write('Deliverer', ['src/a.js']), false);
  assert.equal(write('Missing', ['src/a.js']), false);
  assert.equal(checkToolCall(null).allow, false);
  assert.equal(call('gh pr comment 1').allow, false);
  assert.equal(call('gh release create v1', 'Deliverer').allow, true);
  assert.equal(call('echo x > docs/a.md', 'Documenter').allow, true);
  assert.equal(call('echo x > src/a.js', 'Documenter').allow, false);
  assert.equal(call('unknown-writer').allow, false);
});

test('scratch-only roles allow their own scratch root without accepting prefix siblings', () => {
  const write = target => checkToolCall({ host: 'codex', role: 'Test Repro Runner', tool: 'Write', paths: [target] }, scratchContext).allow;
  assert.equal(write(path.join(scratchRoot, 'k', 'out.txt')), true);
  assert.equal(write(`${scratchRoot}-evil/out.txt`), false);
  assert.equal(write(path.join(os.tmpdir(), 'k', 'out.txt')), false);
  assert.equal(write('src/a.js'), false);
});

// Scratch-only roles (Test Repro Runner) may write only inside the private scratch root of their own execution (scratch-root.js). These
// tests build their own root-relative fixtures in a fake Kairo home, so they pass wherever os.tmpdir() lives (macOS /var/folders, or under
// /tmp with TMPDIR set as in CI) and never touch the real ~/.harness. scratch-root.test.js covers the root lifecycle and the identity rules.
const scratchRole = 'Test Repro Runner';
// Bash operands are single-quoted so the guard sees the same word the shell would; the fixture root contains a space on purpose.
const shellQuote = value => `'${value.replace(/'/g, `'\\''`)}'`;
const forms = (target, { source = path.join(scratchRoot, 'source.txt') } = {}) => [
  ['Write', { tool: 'Write', paths: [target] }],
  ['redirect', { tool: 'Bash', command: `echo x > ${shellQuote(target)}` }],
  ['tee', { tool: 'Bash', command: `echo x | tee ${shellQuote(target)}` }],
  ['cp', { tool: 'Bash', command: `cp ${shellQuote(source)} ${shellQuote(target)}` }],
];
const scratchDecision = input => checkToolCall({ host: 'codex', role: scratchRole, ...input }, scratchContext).allow;
const expectScratch = (target, allowed, options = {}) => {
  for (const [form, input] of forms(target, options)) assert.equal(scratchDecision(input), allowed, `${form}: ${target}`);
};
const withScratchFixture = run => {
  const work = fs.mkdtempSync(path.join(scratchRoot, 'wg scratch '));
  assert.match(work, / /);
  try { run(work); } finally { fs.rmSync(work, { recursive: true, force: true }); }
};

test('scratch-only roles write inside their scratch root, including not-yet-existing nested paths', () => withScratchFixture(work => {
  expectScratch(path.join(work, 'out.txt'), true, { source: path.join(work, 'in.txt') });
  expectScratch(path.join(work, 'new', 'nested', 'deep', 'out.txt'), true, { source: path.join(work, 'in.txt') });
  expectScratch(`${work}/a/../b.txt`, false, { source: path.join(work, 'in.txt') }); // `..` after a missing component is refused
  expectScratch(path.join(work, 'a', '..', 'b.txt'), true, { source: path.join(work, 'in.txt') });
  expectScratch('/dev/null', true, { source: path.join(work, 'in.txt') });
  assert.equal(scratchDecision({ tool: 'Bash', command: `echo x > ${shellQuote(`${work}/o`)} 2>&1` }), true);
}));

test('scratch-only roles lose the global /tmp allowance', () => {
  assert.notEqual(scratchRoot, '/tmp');
  assert.notEqual(scratchRoot, '/private/tmp');
  for (const target of ['/tmp/x', '/private/tmp/x', '/tmp/kairo-wg-other/x', '/private/tmp/claude-501/x']) expectScratch(target, false);
  assert.equal(scratchDecision({ tool: 'Bash', command: 'rm -rf /private/tmp/claude-501/x' }), false);
});

test('scratch-only roles keep the scratch root itself out of reach even for entry operations', () => withScratchFixture(work => {
  assert.equal(scratchDecision({ tool: 'Bash', command: `rm -rf ${shellQuote(scratchRoot)}` }), false);
  assert.equal(scratchDecision({ tool: 'Bash', command: `rm -rf ${shellQuote(`${scratchRoot}/`)}` }), false);
  assert.equal(scratchDecision({ tool: 'Bash', command: `rmdir ${shellQuote(work)}/..` }), false);
}));

test('scratch-only roles reject the scratch root itself, sibling directories and partial prefix matches', () => withScratchFixture(work => {
  expectScratch(scratchRoot, false);
  expectScratch(`${scratchRoot}/`, false);
  expectScratch(`${scratchRoot}-evil/out.txt`, false);
  expectScratch(`${scratchRoot}-evil`, false);
  expectScratch(`${work}-evil/out.txt`, true, { source: path.join(work, 'in.txt') }); // sibling inside the root is still in the root
  expectScratch(path.join(path.dirname(scratchRoot), `${path.basename(scratchRoot)}x`, 'out.txt'), false);
  assert.equal(scratchDecision({ tool: 'Bash', command: `rm -rf ${scratchRoot}` }), false);
}));

test('scratch-only roles reject traversal out of the scratch root', () => withScratchFixture(work => {
  expectScratch(`${scratchRoot}/a/../../etc/x`, false);
  expectScratch(`${work}/../../../../../../../../etc/x`, false);
  expectScratch(`${work}/new/../../../../../../../../etc/x`, false);
  expectScratch(`${scratchRoot}/../x`, false);
}));

test('scratch-only roles reject symlinks that leave the scratch root and follow ones that stay inside', () => withScratchFixture(work => {
  fs.symlinkSync('/etc', path.join(work, 'out-link'));
  fs.symlinkSync('/nonexistent-kairo-wg-dir', path.join(work, 'dangling-link'));
  fs.mkdirSync(path.join(work, 'real'));
  fs.symlinkSync(path.join(work, 'real'), path.join(work, 'in-link'));
  const source = path.join(work, 'in.txt');
  expectScratch(path.join(work, 'out-link', 'x'), false, { source });
  expectScratch(path.join(work, 'out-link', 'new', 'nested', 'x'), false, { source });
  expectScratch(path.join(work, 'out-link'), false, { source });
  expectScratch(path.join(work, 'dangling-link', 'x'), false, { source });
  // `..` applies after the link is followed: out-link/.. is the parent of /etc, not the work directory.
  expectScratch(`${work}/out-link/../x`, false, { source }); // string, not path.join: join would collapse the `..` lexically
  expectScratch(path.join(work, 'in-link', 'x'), true, { source });
  expectScratch(path.join(work, 'in-link', 'new', 'x'), true, { source });
}));

// No host call carries a verified working directory, so the guard never resolves a relative target: it denies them outright.
test('scratch-only roles deny relative targets and cd-relative forms, while absolute in-root targets keep working', () => withScratchFixture(work => {
  // The process cwd sits inside the scratch root on purpose: a guard that resolved relatives against it would wrongly allow them.
  const previous = process.cwd();
  process.chdir(work);
  try {
    const source = path.join(work, 'in.txt');
    for (const target of ['out.txt', './out.txt', 'new/nested/out.txt', '../x']) expectScratch(target, false, { source });
    assert.equal(scratchDecision({ tool: 'Bash', command: 'echo x > out.txt' }), false);
    assert.equal(scratchDecision({ tool: 'Bash', command: `cd ${shellQuote(work)} && echo x > out.txt` }), false);
    assert.equal(scratchDecision({ tool: 'Bash', command: 'cd /etc && echo x > passwd' }), false);
    assert.equal(scratchDecision({ tool: 'Bash', command: 'touch out.txt' }), false);
    expectScratch(path.join(work, 'out.txt'), true, { source });
  } finally {
    process.chdir(previous);
  }
}));

test('scratch-only roles cannot hide a target behind shell expansion or a directory change', () => withScratchFixture(work => {
  for (const target of [`${work}/*`, `${work}/{a,b}`, `${work}/x$HOME`, `${work}/x\\y`]) {
    assert.equal(scratchDecision({ tool: 'Write', paths: [target] }), false, target);
  }
  assert.equal(scratchDecision({ tool: 'Bash', command: "sh -c 'echo x > /etc/passwd'" }), false);
  // Nested commands use double quotes: the guard's word splitter does not read the single-quote escape '\'' that shellQuote emits.
  assert.equal(scratchDecision({ tool: 'Bash', command: `sh -c "echo x > '${work}/ok'"` }), true);
  assert.equal(scratchDecision({ tool: 'Bash', command: `sh -c "echo x > '${scratchRoot}-evil/no'"` }), false);
}));

// Entry operations (rm, rmdir, mv, ln destination) act on the directory entry: the parent is resolved, the final name is not followed.
// Referent operations (redirects, tee, cp, touch, mkdir, truncate, Write) follow the link. A trailing slash makes the command follow it.
test('scratch-only roles judge rm, rmdir and mv by the entry, not by a final symlink referent', () => withScratchFixture(work => {
  fs.symlinkSync('/etc', path.join(work, 'out-link')); // in-root link that points outside
  fs.symlinkSync(path.join(work, 'in.txt'), path.join(work, 'in-link')); // in-root link that points inside
  const q = name => shellQuote(path.join(work, name));
  const bash = command => scratchDecision({ tool: 'Bash', command });
  assert.equal(bash(`rm -f ${q('out-link')}`), true);
  assert.equal(bash(`rm -f ${q('in-link')}`), true);
  assert.equal(bash(`rmdir ${q('out-link')}`), true);
  assert.equal(bash(`mv ${q('out-link')} ${q('moved')}`), true);
  assert.equal(bash(`rm -rf ${q('out-link')}/`), false); // trailing slash follows the link into /etc
  assert.equal(bash(`rm -f ${q('out-link')}/victim`), false); // parent resolves outside root
  assert.equal(bash(`rm -f ${shellQuote('/etc/kairo-wg-no-such-entry')}`), false); // outside entry: parent outside, referent check cannot see it
  assert.equal(bash(`mv ${q('in.txt')} ${q('out-link')}`), false); // destination entry references /etc
  assert.equal(bash(`ln -sf ${q('in.txt')} ${q('out-link')}`), false); // destination link references /etc
  assert.equal(bash(`ln -s ${q('in.txt')} ${q('fresh-link')}`), true);
  assert.equal(bash(`touch ${q('out-link')}`), false); // touch follows the link
  assert.equal(bash(`cp ${q('in.txt')} ${q('out-link')}`), false);
  assert.equal(scratchDecision({ tool: 'Write', paths: [path.join(work, 'out-link')] }), false);
}));

test('scratch-only roles deny Bash forms whose destinations are not fully known', () => withScratchFixture(work => {
  const source = shellQuote(path.join(work, 'in.txt'));
  const inside = shellQuote(work);
  for (const command of [
    `cp -t ${inside} ${source}`, `cp -rt ${inside} ${source}`, `cp --target-directory=${inside} ${source}`,
    `cp --target-directory ${inside} ${source}`, `cp -t/etc ${source}`, `cp --target-directory=/etc ${source}`,
    `install -t /etc ${source}`, `install -t ${inside} ${source}`, `mv -t /etc ${source}`, `ln -t /etc ${source}`, `ln -st /etc ${source}`,
    `dd if=${source} of=/etc/kairo-wg-x`, `dd if=/dev/zero of=${inside}/x bs=1 count=1`,
    `xargs rm -f < ${source}`, `find ${inside} -exec rm {} ;`, `find ${inside} -delete`,
    'git -C /etc commit -m x', 'git commit -m x',
  ]) assert.equal(scratchDecision({ tool: 'Bash', command }), false, command);
  assert.equal(scratchDecision({ tool: 'Bash', command: `cp ${source} ${shellQuote(path.join(work, 'out.txt'))}` }), true);
  assert.equal(scratchDecision({ tool: 'Bash', command: `mv ${source} ${shellQuote(path.join(work, 'out.txt'))}` }), true);
}));

test('other write roles keep the previous rules for option-supplied destinations', () => {
  const inside = path.join(scratchRoot, 'x');
  const source = path.join(scratchRoot, 'in.txt');
  assert.equal(checkToolCall({ host: 'codex', role: 'Builder', tool: 'Bash', command: `cp -t ${shellQuote(inside)} ${shellQuote(source)}` }).allow, true);
  assert.equal(checkToolCall({ host: 'codex', role: 'Builder', tool: 'Bash', command: 'git commit -m x' }).allow, true);
});

test('docs-only and read-only roles keep their previous write rules', () => {
  const docs = input => checkToolCall({ host: 'codex', role: 'Documenter', ...input }).allow;
  const readOnlyRole = input => checkToolCall({ host: 'codex', role: 'Reviewer', ...input }).allow;
  const inRoot = path.join(scratchRoot, 'x');
  assert.equal(docs({ tool: 'Write', paths: ['docs/a.md'] }), true);
  assert.equal(docs({ tool: 'Write', paths: [inRoot] }), false);
  assert.equal(docs({ tool: 'Write', paths: ['/tmp/x'] }), false);
  assert.equal(docs({ tool: 'Bash', command: 'echo x > docs/a.md' }), true);
  assert.equal(docs({ tool: 'Bash', command: 'echo x > src/a.js' }), false);
  assert.equal(docs({ tool: 'Bash', command: 'echo x > /tmp/ok' }), true); // unchanged legacy lexical rule, not widened or narrowed
  assert.equal(readOnlyRole({ tool: 'Write', paths: [inRoot] }), false);
  assert.equal(readOnlyRole({ tool: 'Write', paths: ['/tmp/x'] }), false);
  assert.equal(readOnlyRole({ tool: 'Bash', command: 'echo x > file' }), false);
  assert.equal(readOnlyRole({ tool: 'Bash', command: 'echo x > /tmp/ok' }), true); // unchanged legacy lexical rule
  assert.equal(readOnlyRole({ tool: 'Bash', command: 'cp a /tmp/dst' }), false);
});

test('read-only roles reject git configuration injection and writable git output', () => {
  for (const command of ['git -c alias.status=!touch status', 'git --git-dir=/tmp/x status', 'git status --porcelain > file']) {
    assert.equal(call(command).allow, false, command);
  }
});

const readOnly = command => checkToolCall({ host: 'claude', tool: 'Bash', command });
for (const command of [
  'find . -fls out.txt', 'find . -fprint0 out', 'find . -exec touch f ;', 'find . -execdir touch f ;', 'find . -ok touch f ;', 'find . -okdir touch f ;', 'find . -delete',
  'uniq a b', 'uniq -c a b', 'sort -ofile g',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=x git status',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=x git status',
  'GIT_PAGER=x git log', 'GIT_EXTERNAL_DIFF=x git diff', 'GIT_SSH_COMMAND=x git fetch', 'env GIT_PAGER=x git log', 'PATH=/x npm test',
  'node evil.js --test', 'node --test; node evil.js', 'node --test --import ./evil.js',
  'rg foo --pre touch', 'rg foo --pre=sh', 'rg foo --pre-glob x', 'git grep -O sh x', 'git grep -Osh x', 'git grep --open-files-in-pager=sh x',
  'echo x &>file', 'git status >&file', 'echo "a" > b',
]) test(`read-only role denies probe: ${command}`, () => assert.equal(readOnly(command).allow, false));
for (const command of [
  'npm test 2>&1 | tail -5', 'git status 2>&1', 'echo x >&2', 'cat f 2>&1 | head',
  'grep -rn foo src', 'ls -la', 'head -5 f', 'cat -n f', 'wc -l f', 'sed -n 1,5p f', 'sed -n 1,5p src/write-guard.js', 'cut -d, -f1 f', 'test -f f', 'git diff --stat | wc -l',
  'uniq a', 'uniq -c a', 'uniq -f 1 a', 'sort -u a', 'find . -name x', 'rg foo src', 'git grep -n foo', 'node --test', 'CI=1 npm test',
  'echo "a > b"', "echo 'a > b'", 'grep "a > b" f', 'echo x > /tmp/ok',
]) test(`read-only role allows probe: ${command}`, () => assert.equal(readOnly(command).allow, true, readOnly(command).reason));
test('write flags stay denied after the global-flag loop is limited to git and gh', () => {
  for (const command of ['sed -i s/a/b/ f', 'sed -n w\\ out f', 'sort -o out f', 'git -c alias.x=y status']) assert.equal(readOnly(command).allow, false, command);
});
test('env assignments remain allowed for scoped-write roles', () => {
  assert.equal(checkToolCall({ host: 'claude', role: 'Builder', tool: 'Bash', command: 'GIT_PAGER=x git log' }).allow, true);
});
