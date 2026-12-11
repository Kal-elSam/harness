// G1 correction (consumption incident, 2026-12-03): a hand-built provider agent whose definition runs `codex exec -m <model>` with a model and an
// effort of its own is never the launch path of a governed delegation, even when the model it pins equals the routed one. The hook rewrites the
// launch to the transport bridge, which carries the route's model, provider, effort and execution id; `team exec` binds them again.
// Real hook, real core, scratch state, no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { harnessHomePaths } from '../../src/global/paths.js';
import { matrixWorld, BUILDER_TEAM } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent } from './live/support.js';

guardActiveCheckouts();

const STATIC_WRAPPER = (model, effort) => `---
name: team-builder-codex
description: Static wrapper that fixes its own model and effort.
model: haiku
tools: Bash
---

Run the task with codex exec -m ${model} -c model_reasoning_effort=${effort} "$TASK"
`;

async function worldWithStaticWrapper(label, model, effort) {
  const w = await matrixWorld(label, { team: BUILDER_TEAM });
  const dir = join(w.dirs.home, '.claude', 'agents');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'team-builder-codex.md'), STATIC_WRAPPER(model, effort));
  // The agent's own Codex model passes billing only when the account catalog lists it: the stored list names the models of this file.
  const listPath = harnessHomePaths(w.dirs.harness).codexModelsLastGoodPath;
  await mkdir(dirname(listPath), { recursive: true });
  await writeFile(listPath, JSON.stringify({ savedAt: Date.now(), models: ['sol', 'gpt-6.2-sol'].map(id => ({ id, displayName: id, isDefault: false, hidden: false })) }));
  return w;
}

test('G1: a static codex wrapper that pins exactly the routed model is not kept: the launch goes through the bridge with the route model and effort', async () => {
  const w = await worldWithStaticWrapper('g1-static-same', 'sol', 'high');
  const out = drive(w, { events: [agentEvent('team-builder-codex')] });
  assert.ok(out.launches[0], JSON.stringify(out.outcomes));
  const launched = out.launches[0];
  assert.equal(launched.subagent_type, 'kairo-codex', 'the static wrapper is replaced by the governed bridge');
  assert.match(launched.prompt, /^kairo-model: sol\nkairo-provider: codex\nkairo-effort: medium\nkairo-task-file: [^\n]+\nkairo-task-sha256: [0-9a-f]{64}\nkairo-role: Builder\nKairo-Execution-Id: [0-9a-f-]+\n/, 'the route chose model and effort, not the wrapper (high)');
  assert.doesNotMatch(launched.prompt, /kairo-effort: high/);
});

test('G1: a static codex wrapper that pins another model than the route is not kept either: the bridge runs the route model', async () => {
  const w = await worldWithStaticWrapper('g1-static-other', 'gpt-6.2-sol', 'medium');
  const out = drive(w, { events: [agentEvent('team-builder-codex')] });
  const launched = out.launches[0];
  assert.equal(launched.subagent_type, 'kairo-codex');
  assert.match(launched.prompt, /^kairo-model: sol\n/);
  assert.doesNotMatch(launched.prompt, /gpt-6\.2-sol/, 'the wrapper own model never reaches the launch');
});

test('previous behavior: a launch that names the bridge itself reaches the host unchanged (the bridge resolves its own route)', async () => {
  const w = await matrixWorld('g1-bridge', { team: BUILDER_TEAM });
  const out = drive(w, { events: [agentEvent('kairo-codex')] });
  assert.equal(out.launches[0].subagent_type, 'kairo-codex');
  assert.equal(out.launches[0].prompt, 'Do the work.');
});
