// `kairo team default`: the short readable view (formatDefaultTeamSummary) and `--details` (the full report, unchanged).
// Offline: the formatter runs over a fixture preset; the CLI runs as a real process on an empty scratch HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from '../src/cli.js';
import { formatDefaultPreset, formatDefaultTeamSummary } from '../src/global/team/default-preset.js';
import { approvalLine } from '../src/global/team/official-team-approval.js';

const seat = (role, provider, modelId, effort, extra = {}) => ({ role, available: true, tier: 'recommended', provider, modelId, configuration: { effort }, ...extra });
const gap = (role, reasonCode = 'no_candidate') => ({ role, available: false, tier: 'unavailable', provider: null, modelId: null, reasonCode,
  reason: `${reasonCode}: no accessible candidate clears this role` });
const model = (modelId, available = true, status = available ? 'allowed' : 'denied') => ({ modelId, status, available, validity: available ? 'fresh' : 'unknown', ttlMs: 1000 });
const generationExcluded = (provider, modelId) => ({ provider, modelId, reason: 'generation_superseded', gate: 'generation', passed: false, detail: 'older generation', roles: ['Builder'] });

function fixture(overrides = {}) {
  return {
    presetVersion: 'x', observedAt: '2026-12-15T00:00:00.000Z', cwd: { gitRoot: null }, errors: [], recommended: [], provisional: [], unavailable: [],
    capabilityEvidence: {}, launchability: [], authorization: { granted: false, source: 's', governedLaunchPermitted: false, reason: 'r' },
    seats: [
      seat('Explorer', 'codex', 'gpt-6.1-terra', 'low'),
      seat('Builder', 'claude', 'claude-sonnet-5-5', 'medium'),
      seat('Reviewer', 'codex', 'gpt-6.1-terra', 'high', { independence: { level: 'preferred', basis: 'another provider' } }),
      gap('Security Reviewer'),
      seat('Documenter', 'claude', 'claude-haiku-5-5', 'low'),
      seat('Deliverer', 'claude', 'claude-sonnet-5-5', 'low'),
      seat('Technical Lead', 'claude', 'claude-opus-5-5', 'high'),
      seat('Quality Lead', 'codex', 'gpt-6-luna', 'high'),
      seat('Test Repro Runner', 'claude', 'claude-haiku-5-5', 'low')
    ],
    access: [
      { providerId: 'claude', operational: true, models: [model('claude-opus-5-5'), model('claude-sonnet-5-5'), model('claude-haiku-5-5'),
        model('claude-opus-4-8'), model('claude-sonnet-4-6'), model('claude-fable-5-1', false), model('claude-fable-5', false)] },
      { providerId: 'codex', operational: true, models: [model('gpt-6.3-astra'), model('gpt-6.2-sol'), model('gpt-6.1-terra'), model('gpt-6-luna'), model('gpt-5.9-old')] }
    ],
    excluded: [generationExcluded('claude', 'claude-opus-4-8'), generationExcluded('claude', 'claude-sonnet-4-6'), generationExcluded('codex', 'gpt-5.9-old')],
    ...overrides
  };
}

const validApproval = { state: 'valid', version: 3, approvedAt: '2026-12-15T10:00:00.000Z', approvalFingerprint: 'sha256:a', compositionFingerprint: 'sha256:b', compositionChanged: false };

test('summary: header, cells and roles in the owner order with model, provider and effort', () => {
  const lines = formatDefaultTeamSummary(fixture(), { approval: validApproval, host: 'claude-code' }).split('\n');
  assert.equal(lines[0], 'Kairo team (proposed for claude-code · providers: Claude, Codex)');
  const at = (text) => lines.findIndex((line) => line.startsWith(text));
  const cells = ['Design', 'Implementation', 'Quality', 'Delivery'].map(at);
  assert.ok(cells.every((index) => index > 0) && cells.every((index, i) => i === 0 || index > cells[i - 1]), 'four cells in order');
  const row = (role) => lines.find((line) => line.trim().startsWith(role));
  assert.match(row('Technical Lead'), /^ {2}Technical Lead {2,}Opus 5\.5 {2,}Claude {2,}high$/);
  assert.match(row('Explorer'), /^ {2}Explorer {2,}gpt-6\.1-terra {2,}Codex {2,}low$/);
  assert.match(row('Builder'), /Sonnet 5\.5 {2,}Claude {2,}medium$/);
  assert.match(row('Documenter'), /Haiku 5\.5 {2,}Claude {2,}low$/);
  assert.match(row('Quality Lead'), /gpt-6-luna {2,}Codex {2,}high$/);
  assert.match(row('Reviewer'), /gpt-6\.1-terra {2,}Codex {2,}high {2,}\(reviews Claude's work\)$/);
  assert.match(row('Security Reviewer'), /—\s+no eligible model: .+/);
  assert.match(row('Test Repro Runner'), /Haiku 5\.5 {2,}Claude {2,}low$/);
  assert.match(row('Deliverer'), /Sonnet 5\.5 {2,}Claude {2,}low$/);
  const order = (role) => lines.findIndex((line) => line.trim().startsWith(role));
  assert.ok(order('Technical Lead') < order('Explorer'), 'the cell lead comes first');
  assert.ok(order('Quality Lead') < order('Reviewer') && order('Reviewer') < order('Security Reviewer') && order('Security Reviewer') < order('Test Repro Runner'));
  assert.ok(order('Explorer') < at('Implementation') && order('Documenter') < at('Quality') && order('Test Repro Runner') < at('Delivery') && at('Delivery') < order('Deliverer'));
});

test('summary: no host reads "this machine"; unseated roles warn once each', () => {
  const text = formatDefaultTeamSummary(fixture(), { approval: validApproval });
  assert.match(text, /^Kairo team \(proposed for this machine · providers: Claude, Codex\)/);
  assert.equal(text.split('\n').filter((line) => line.startsWith('Warning:')).length, 1);
  assert.match(text, /^Warning: Security Reviewer has no model$/m);
  const none = formatDefaultTeamSummary(fixture({ seats: fixture().seats.map((row) => (row.available ? row : seat(row.role, 'claude', 'claude-opus-5-5', 'high'))) }), { approval: validApproval });
  assert.doesNotMatch(none, /^Warning:/m);
});

test('summary: Status line per approval state', () => {
  const status = (approval) => formatDefaultTeamSummary(fixture(), { approval }).split('\n').find((line) => line.startsWith('Status:'));
  assert.equal(status(validApproval), 'Status: approved (v3, Dec 15) · Kairo is using this team');
  assert.equal(status({ state: 'none' }), 'Status: not approved · run kairo team default approve');
  assert.equal(status(null), 'Status: not approved · run kairo team default approve');
  const stale = status({ state: 'stale', version: 3, staleEvents: [{ event: 'new_provider', detail: 'codex is not an approved provider' }] });
  assert.match(stale, /^Status: approval out of date: .+/);
  assert.doesNotMatch(stale, /new_provider|sha256/, 'a plain reason, not an event code');
  assert.match(status({ state: 'invalid', reason: 'bad json' }), /^Status: approval out of date: /);
});

test('summary: Models lists what Kairo considered and what it left out, grouped by plain reason', () => {
  const text = formatDefaultTeamSummary(fixture(), { approval: validApproval });
  assert.match(text, /^Models$/m);
  assert.match(text, /Considered {3}Claude: Opus 5\.5, Sonnet 5\.5, Haiku 5\.5$/m);
  assert.match(text, /Codex: {2}gpt-6\.3-astra, gpt-6\.2-sol, gpt-6\.1-terra, gpt-6-luna$/m);
  assert.doesNotMatch(text.split('Not available')[0], /claude-opus-4-8|gpt-5\.9-old|fable/);
  // claude-fable-5 has the newer claude-fable-5-1 in the catalog, so only the newest Fable is listed.
  assert.match(text, /^Not available\n {13}no access \(1\): claude-fable-5-1$/m);
  assert.doesNotMatch(text, /older generation|claude-opus-4-8|claude-sonnet-4-6|gpt-5\.9-old|Left out/, 'older-generation models are not shown at all');
  assert.match(text, /^Approve: {2}kairo team default approve$/m);
  assert.match(text, /^Details: {2}kairo team default --details$/m);
  assert.doesNotMatch(text, /team edit/);
});

test('summary: wraps the not-available list and shows no evidence, thresholds, TTLs, ranks or signals', () => {
  const world = fixture();
  world.access[0].models.push(...Array.from({ length: 30 }, (_, i) => model(`claude-gone-model-${i}`, false)));
  const text = formatDefaultTeamSummary(world, { approval: validApproval });
  assert.ok(text.split('\n').every((line) => line.length <= 100), 'every line fits a terminal');
  assert.match(text, /no access \(31\)/);
  assert.ok(text.includes('claude-gone-model-29'), 'every name is listed');
  assert.doesNotMatch(text, /\b(evidence|threshold|TTL|rank|signals?|confidence|fingerprint)\b/i);
});

test('summary: a billing-blocked model is not available, with its own plain line', () => {
  const text = formatDefaultTeamSummary(fixture({ excluded: [{ provider: 'codex', modelId: 'gpt-6.2-sol', reason: 'billing_blocked', billingState: 'metered' }] }), { approval: validApproval });
  assert.match(text, /blocked by billing \(1\): gpt-6\.2-sol/);
  assert.doesNotMatch(text.split('Not available')[0], /gpt-6\.2-sol/, 'not considered either');
});

test('summary: a dated snapshot id of a superseded lineage is never shown at all', () => {
  const world = fixture();
  world.access[0].models.push(model('claude-haiku-4-5'), model('claude-haiku-4-5-20251001'));
  world.excluded.push(generationExcluded('claude', 'claude-haiku-4-5'));
  const text = formatDefaultTeamSummary(world, { approval: validApproval });
  assert.doesNotMatch(text, /haiku-4-5/);
  // A dated alias of a current model is the same model: neither listed twice nor left out.
  const dated = fixture();
  dated.access[0].models.push(model('claude-haiku-5-5-20260101'));
  const current = formatDefaultTeamSummary(dated, { approval: validApproval });
  assert.match(current, /Considered {3}Claude: Opus 5\.5, Sonnet 5\.5, Haiku 5\.5$/m);
  assert.doesNotMatch(current, /20260101/);
});

test('summary: a generation exclusion is never Considered or shown, with an empty or missing roles array', () => {
  for (const roles of [[], undefined]) {
    const world = fixture();
    world.access[0].models.push(model('claude-haiku-4-5'), model('claude-haiku-4-5-20251001'));
    world.excluded = [...world.excluded.map((entry) => ({ ...entry, roles })), { ...generationExcluded('claude', 'claude-haiku-4-5'), roles }];
    if (roles === undefined) world.excluded.forEach((entry) => delete entry.roles);
    const text = formatDefaultTeamSummary(world, { approval: validApproval });
    assert.doesNotMatch(text, /claude-opus-4-8|claude-sonnet-4-6|gpt-5\.9-old|haiku-4-5|older generation/i, `roles ${JSON.stringify(roles)}`);
    assert.match(text, /Considered {3}Claude: Opus 5\.5, Sonnet 5\.5, Haiku 5\.5$/m);
  }
});

test('summary: a model with a newer model of its lineage in the catalog is never listed, whatever its access', () => {
  // claude-fable-5-2 is cataloged with unverified access: it is still the newer Fable, so the older ones are shown nowhere.
  const world = fixture();
  world.access[0].models.push(model('claude-fable-5-2', false, 'unknown'));
  const text = formatDefaultTeamSummary(world, { approval: validApproval });
  assert.doesNotMatch(text, /claude-fable-5-1|claude-fable-5\b(?!-)/);
  assert.match(text, /access not confirmed \(1\): claude-fable-5-2/);
  assert.doesNotMatch(text, /no access \(|access expired \(/);
  // An expired older model with a newer lineage entry is hidden too.
  const mixed = fixture();
  mixed.access[0].models.push(model('claude-fable-5-2', false, 'unknown'));
  mixed.access[0].models.find((row) => row.modelId === 'claude-fable-5').validity = 'expired';
  const out = formatDefaultTeamSummary(mixed, { approval: validApproval });
  assert.doesNotMatch(out, /claude-fable-5-1|claude-fable-5\b(?!-)/);
  assert.match(out, /Considered {3}Claude: Opus 5\.5, Sonnet 5\.5, Haiku 5\.5/);
});

test('summary: an unseated role blocked by the approval names that cause, not the generation gate', () => {
  const world = fixture();
  Object.assign(world.seats.find((row) => row.role === 'Security Reviewer'), { reasonCode: 'generation_superseded',
    reason: 'generation_superseded: every candidate of this role is a superseded generation' });
  world.proposals = [
    { provider: 'codex', modelId: 'gpt-6.3-astra', roles: ['Security Reviewer', 'Builder'], policyGaps: { 'Security Reviewer': 'evidence_insufficient', Builder: 'evidence_insufficient' }, applied: false },
    { provider: 'codex', modelId: 'gpt-6-luna', roles: ['Security Reviewer'], policyGaps: { 'Security Reviewer': 'evidence_insufficient' }, applied: false },
    { provider: 'codex', modelId: 'gpt-6.2-sol', roles: ['Documenter'], policyGaps: { Documenter: 'evidence_insufficient' }, applied: false }
  ];
  const line = formatDefaultTeamSummary(world, { approval: validApproval }).split('\n').find((row) => row.trim().startsWith('Security Reviewer'));
  assert.match(line, /no eligible model: .*approval/);
  assert.match(line, /gpt-6\.3-astra, gpt-6-luna/);
  assert.doesNotMatch(line, /gpt-6\.2-sol|older-generation/);
  assert.match(line, /\(not enough evidence\)$/);
  // Without a refusal for that role the reason map still applies.
  world.proposals = [];
  assert.match(formatDefaultTeamSummary(world, { approval: validApproval }), /Security Reviewer {2,}— {2,}no eligible model: only older-generation models are left/);
});

// ---------- the CLI ----------

async function cli(t, args) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-default-summary-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [join(process.cwd(), 'bin/kairo.js'), 'team', 'default', ...args], {
    encoding: 'utf8', cwd: home, env: { PATH: process.env.PATH, HARNESS_HOME: home, HOME: home }
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.equal(run.stderr, '');
  return run.stdout;
}

test('CLI: no flags prints only the short view; --details prints the full report unchanged; --json is unchanged', async (t) => {
  const short = await cli(t, []);
  assert.match(short, /^Kairo team \(proposed for /);
  assert.match(short, /^Status: not approved · run kairo team default approve$/m);
  assert.match(short, /--details/);
  assert.doesNotMatch(short, /Capability snapshot|launchability|authorization: granted/);
  const json = JSON.parse(await cli(t, ['--json']));
  assert.equal(json.schema, 'kairo.default-team-preset/v1');
  const details = await cli(t, ['--details']);
  const unclocked = (text) => text.replace(/^Observed \S+/m, 'Observed <now>'); // observedAt is the wall clock of each run
  assert.equal(unclocked(details), unclocked(`${[formatDefaultPreset(json), approvalLine(json.approval)].join('\n')}\n`));
  assert.match(details, /^Capability snapshot:/m);
  const level = await cli(t, ['--level', 'high']);
  assert.match(level, /^Kairo team \(proposed for /);
  assert.match(await cli(t, ['--details', '--level', 'high']), /^Capability snapshot:/m);
  assert.equal(JSON.parse(await cli(t, ['--json', '--details'])).schema, 'kairo.default-team-preset/v1');
});

test('CLI: --details is parsed for team default', () => {
  assert.equal(parseArgs(['team', 'default', '--details']).options.details, true);
  assert.notEqual(parseArgs(['team', 'default']).options.details, true);
});
