// Stage 02 Unit 8 (odd/tasks/runtime-stage-02.md S8): texts that contradicted the code after Units 5 and 6.
// - `kairo sync` never adds the Codex PreToolUse guard (planCodexGuard activates only on request); it only repoints an entry that is
//   already registered. The Codex drift detail and docs/host-adaptive-delegation.md said sync installs it.
// - From Codex CLI the native `spawn_agent` is declined while its launch hook and per-launch model are unverified; every worker runs
//   through the governed `kairo team exec`. The generated role files and the Codex managed block still said to use `spawn_agent`.
// - Unit 5 persists host, transport and the authorized, dispatched and reported model in the launch ledger (679f536f7); the doc said not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import codexAdapter from '../src/global/adapters/codex.js';
import { roleInstructions } from '../src/global/hosts/render.js';
import { buildManagedBody } from '../src/global/managed-body.js';
import { buildAdapterContext } from '../src/global/adapter-context.js';
import { loadComponentCatalog } from '../src/global/load-component-catalog.js';

const doc = await readFile(new URL('../docs/host-adaptive-delegation.md', import.meta.url), 'utf8');
const codexBlock = () => buildManagedBody(buildAdapterContext({ homeDir: '/home/host', packageName: '@kal-elsam/kairo-runtime', components: loadComponentCatalog() }),
  { id: codexAdapter.id, assets: codexAdapter.assets });
const role = { id: 'Builder', description: 'Implements the delegated unit.' };

test('RED the Codex drift detail says sync repoints an existing guard and never adds it', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kairo-u8-drift-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const context = buildAdapterContext({ homeDir: home, packageName: '@kal-elsam/kairo-runtime', components: [] });
  const [check] = codexAdapter.additionalDriftChecks(context);
  assert.equal(check.name, 'codex:pacing');
  assert.doesNotMatch(check.detail, /team write-guard registration/);
  assert.match(check.detail, /never adds the write guard/);
});

test('RED docs/host-adaptive-delegation.md no longer says kairo sync installs the Codex guard or that the ledger lacks the launch facts', () => {
  assert.doesNotMatch(doc, /`kairo sync` installs a marker-owned `PreToolUse` entry/);
  assert.match(doc, /`kairo sync` never adds the Codex `PreToolUse` guard/);
  assert.doesNotMatch(doc, /are not yet persisted \(see the stage 02 task log\)/);
});

test('RED the Codex role instructions launch through kairo team exec and decline the native spawn_agent', () => {
  const text = roleInstructions(role, 'codex');
  assert.match(text, /kairo team exec --provider PROVIDER --model MODEL/);
  assert.match(text, /`spawn_agent` is declined while its launch hook and per-launch model are unverified/);
  assert.doesNotMatch(text, /Use the host's available delegation tools/);
});

test('RED the Codex managed block tells the orchestrator to launch through kairo team exec, not spawn_agent', () => {
  const body = codexBlock();
  assert.doesNotMatch(body, /Use the installed agent names below with `spawn_agent`/);
  assert.match(body, /kairo team route --host codex --role ROLE --json/);
  assert.match(body, /kairo team exec/);
  assert.match(body, /`spawn_agent` is declined/);
});

test('previous behavior: Claude Code and OpenCode role instructions keep their route step; no host keeps no host clause', () => {
  for (const host of ['claude-code', 'opencode']) {
    const text = roleInstructions(role, host);
    assert.match(text, new RegExp(`Before further delegation, use kairo team route --host ${host} --role "Builder" --json`));
    assert.match(text, /If no executable route exists, report the reason instead of launching\./);
  }
  const plain = roleInstructions(role, 'pi');
  assert.doesNotMatch(plain, /Host:/);
  assert.match(plain, /^Kairo role "Builder"\. Implements the delegated unit\. Do the delegated task exactly as specified/);
});
