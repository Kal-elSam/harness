// Official Team Readiness T7 (C3): `team exec --effort` is checked against the model's own effort list (Codex model/list
// `supportedReasoningEfforts`, the Anthropic published pages) before anything is spawned. An unsupported effort is refused
// with a reason; a model without a declared list falls back to the static provider list (low, medium, high).
// Offline: scratch home with the stored catalogs, injected spawn, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { harnessHomePaths } from '../src/global/paths.js';
import { readAnthropicDocs } from '../src/global/catalog/adapters/anthropic-docs.js';
import { docsFetch } from './helpers/anthropic-docs-fetch.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { readDeclaredEfforts } from '../src/global/catalog/model-details.js';

const CODEX_ROWS = [
  { id: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', isDefault: true, hidden: false, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium', contextWindow: 400000 },
  { id: 'gpt-plain', displayName: 'Plain', isDefault: false, hidden: false }
];

async function world(t) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-exec-effort-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = harnessHomePaths(home).codexModelsLastGoodPath;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ savedAt: Date.now(), models: CODEX_ROWS }));
  // The published pages are stored by an explicit refresh (fixture fetch), then only read.
  const stored = await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl: docsFetch().fetchImpl });
  assert.equal(stored.status, 'live');
  const calls = [], errors = [];
  const deps = {
    homeDir: home, resolveRoot: async () => home, env: { ...process.env, CODEX_HOME: join(home, 'codex-home-trust') },
    stdout: { write: () => {} }, stderr: { write: x => errors.push(String(x)) },
    isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
     verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }), // B2 test seam: a Reviewer launch never runs a real sandbox canary here (the canary has its own tests)
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end('answer\n'); child.stderr.end(''); child.emit('close', 0, null); });
      return child;
    }
  };
  const run = (options) => runTeamExecCli({ noRecord: true, ...options }, { ...deps, stdin: Readable.from(['task\n']) });
  return { home, calls, errors, run };
}

test('C3: the declared effort lists come from the stored Codex catalog and the published Claude pages', async t => {
  const { home } = await world(t);
  assert.deepEqual(await readDeclaredEfforts({ homeDir: home, provider: 'codex', model: 'gpt-6.1-sol' }), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(await readDeclaredEfforts({ homeDir: home, provider: 'codex', model: 'gpt-plain' }), null);
  assert.deepEqual(await readDeclaredEfforts({ homeDir: home, provider: 'claude', model: 'claude-haiku-5-5' }), ['low', 'medium', 'high']);
  assert.deepEqual(await readDeclaredEfforts({ homeDir: home, provider: 'claude', model: 'claude-opus-5-5' }), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(await readDeclaredEfforts({ homeDir: home, provider: 'claude', model: 'claude-unknown-9' }), null);
});

test('C3: team exec forwards an effort the model lists, beyond the static list', async t => {
  const f = await world(t);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh' }), 0);
  assert.equal(f.calls.length, 1);
  const args = f.calls[0].args;
  assert.ok(args.some((arg, i) => arg === '-c' && args[i + 1] === 'model_reasoning_effort="xhigh"'), JSON.stringify(args));
  assert.equal(await f.run({ provider: 'claude', model: 'claude-opus-5-5', effort: 'max' }), 0);
  assert.ok(f.calls[1].args.some((arg, i) => arg === '--effort' && f.calls[1].args[i + 1] === 'max'));
});

test('C3: team exec refuses an effort the model does not list, with a reason, and spawns nothing', async t => {
  for (const [provider, model, effort, supported] of [
    ['codex', 'gpt-6.1-sol', 'ultra', 'low, medium, high, xhigh'],
    ['claude', 'claude-haiku-5-5', 'max', 'low, medium, high']
  ]) {
    const f = await world(t);
    assert.equal(await f.run({ provider, model, effort }), 1);
    assert.equal(f.calls.length, 0, `${model} ${effort} was spawned`);
    const message = f.errors.join('');
    assert.match(message, /effort_unsupported/);
    assert.match(message, new RegExp(`${effort} is not a supported effort of ${model.replace('.', '\\.')} \\(supported: ${supported}; source: model\\)`));
    assert.match(message, /Nothing was launched/);
  }
});

test('C3: a model without a declared list falls back to the static list: high still runs, xhigh is refused', async t => {
  const f = await world(t);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-plain', effort: 'high' }), 0);
  assert.equal(f.calls.length, 1);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-plain', effort: 'xhigh' }), 1);
  assert.equal(f.calls.length, 1);
  assert.match(f.errors.join(''), /xhigh is not a supported effort of gpt-plain \(supported: low, medium, high; source: provider_fallback\)/);
});

test('C3: a launch without --effort is unchanged: no effort check, no effort argument', async t => {
  const f = await world(t);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol' }), 0);
  assert.ok(!f.calls[0].args.some(arg => String(arg).startsWith('model_reasoning_effort')));
  assert.equal(f.errors.join(''), '');
});
