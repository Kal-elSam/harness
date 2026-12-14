import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('stale warning uses the loaded marketplace and scope', () => {
  const program = `import { mock } from 'bun:test';
    mock.module('claude-code', () => ({ atom: () => ({}), read: () => {}, update: () => {} }));
    const { staleLoadWarning } = await import('./integrations/claude-code/kairo-router/hooks/register.ts');
    const root = '/home/u/.claude/plugins/cache/kairo-managed/kairo-router/0.10.0';
    const data = JSON.stringify({ plugins: {
      'kairo-router@kairo': [{ scope: 'user', version: '0.9.3', installPath: '/home/u/.claude/plugins/cache/kairo/kairo-router/0.9.3' }],
      'kairo-router@kairo-managed': [{ scope: 'user', version: '0.8.0', installPath: '/other' }, { scope: 'local', projectPath: '/work/p', version: '0.10.0', installPath: root }]
    } });
    const updated = JSON.stringify({ plugins: { 'kairo-router@kairo-managed': [{ scope: 'local', projectPath: '/work/p', version: '0.11.0', installPath: root.replace('0.10.0', '0.11.0') }] } });
    const ambiguous = JSON.stringify({ plugins: { 'kairo-router@kairo-managed': [{ scope: 'local', projectPath: '/work/p', version: '0.11.0' }, { scope: 'project', projectPath: '/work/p', version: '0.12.0' }] } });
    console.log(JSON.stringify([staleLoadWarning('0.10.0', data, root, '/work/p') ?? null, staleLoadWarning('0.10.0', updated, root, '/work/p') ?? null, staleLoadWarning('0.10.0', ambiguous, root, '/work/p') ?? null]));`;
  const result = spawnSync('bun', ['-e', program], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [null, 'kairo-router 0.10.0 loaded, 0.11.0 installed: restart Claude Code', null]);
});
