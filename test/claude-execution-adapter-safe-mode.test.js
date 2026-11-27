import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildClaudeLaunch } from '../src/global/runtime/execution-adapters/claude.js';

async function context(t) {
  const home = await mkdtemp(join(tmpdir(), 'claude-safe-mode-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { task: 'Implement the fixture.', cwd: home, model: 'claude-sonnet-5-5',
    env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: '/usr/bin:/bin' } };
}

test('Claude governed role launch adds safe-mode without changing auth directories or stream arguments', async t => {
  const input = await context(t);
  const launch = buildClaudeLaunch({ ...input, role: 'Builder' });
  assert.deepEqual(launch.args, ['--model', input.model, '--safe-mode', '-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'auto', '--permission-prompts', 'none', input.task]);
  assert.equal(launch.env.HOME, input.env.HOME);
  assert.equal(launch.env.CLAUDE_CONFIG_DIR, input.env.CLAUDE_CONFIG_DIR);
  assert.ok(!launch.args.includes('--bare'));
});

test('Claude roleless launch preserves the exact pre-isolation argv', async t => {
  const input = await context(t);
  for (const role of [undefined, null]) {
    assert.deepEqual(buildClaudeLaunch({ ...input, role }).args,
      ['--model', input.model, '-p', '--output-format', 'stream-json', '--verbose',
        '--permission-mode', 'auto', '--permission-prompts', 'none', input.task]);
  }
});
