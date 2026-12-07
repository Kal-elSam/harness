import test from 'node:test';
import assert from 'node:assert/strict';
import { modelRoleCompatibility } from '../src/global/intelligence/role-registry.js';
import { frontierEvidence } from '../src/global/intelligence/frontier-reference.js';

// Owner decision (2026-12-07, revises S9/T9a): frontier is read from the existing capability classification (the frozen
// intelligence-index cohort of FRONTIER_REFERENCE), not only from the top catalog price level. Price stays a signal of its own
// (a top price level is still frontier) and an efficiency input; it no longer defines the class. The five routine roles
// (Builder, Explorer, Test Repro Runner, Documenter, Deliverer) are the labor class: frontier_labor excludes frontier models
// from them. Technical Lead, Reviewer and Security Reviewer keep every model that is not already restricted for them.
// No model name decides anything: rows below are classified by their own index, and an unlisted successor is classified alike.
const row = (adapterId, modelId, intelligenceIndex, input, output) => ({ adapterId, modelId, intelligenceIndex, codingIndex: 80, gpqa: .8,
  priceInputPerMTok: input, priceOutputPerMTok: output });
// Live catalog shape: older, pricier generations sit above the current price levels, and AA indexes are rounded integers.
const catalog = [
  row('claude', 'claude-opus-5-5', 59, 4, 20), row('claude', 'claude-sonnet-5-5', 55, 2, 10), row('claude', 'claude-haiku-5-5', 37, .1, .5),
  row('claude', 'claude-opus-5', 44, 5, 25), row('claude', 'claude-opus-4-7', 40, 5, 25),
  row('codex', 'gpt-6.1-sol', 55, 2, 10), row('codex', 'gpt-6.1-terra', 51, 1, 5), row('codex', 'gpt-6-luna', 28, .1, .5),
  row('codex', 'gpt-6-astra', 57, 10, 50), row('codex', 'gpt-6.2-sol', 57, 2, 10)
];
const of = (modelId) => catalog.find((model) => model.modelId === modelId);
const ROUTINE = ['Builder', 'Explorer', 'Test Repro Runner', 'Documenter', 'Deliverer'];
const STRATEGIC = ['Technical Lead', 'Reviewer', 'Security Reviewer'];

test('frontier_labor: models the capability cohort classes as frontier are excluded from every routine role', () => {
  for (const modelId of ['claude-opus-5-5', 'gpt-6.1-sol', 'gpt-6-astra']) {
    for (const role of ROUTINE) assert.deepEqual(modelRoleCompatibility(of(modelId), role, catalog), { compatible: false, reason: 'frontier_labor' }, `${modelId} ${role}`);
  }
});

test('frontier_labor: efficient models stay eligible for the routine roles (cohort value, not the rounded live index)', () => {
  // claude-sonnet-5-5 is rounded to 55 in the live snapshot but sits at 54.2 in the frozen cohort, under the cutoff.
  for (const modelId of ['claude-sonnet-5-5', 'claude-haiku-5-5', 'gpt-6.1-terra', 'gpt-6-luna']) {
    for (const role of ROUTINE) assert.deepEqual(modelRoleCompatibility(of(modelId), role, catalog), { compatible: true, reason: null }, `${modelId} ${role}`);
  }
});

test('frontier_labor: a model the cohort does not list keeps the price rule only (a newer generation joins by a cohort update)', () => {
  // Limitation, stated: the capability signal is the frozen cohort. Without a listing, a high index alone does not exclude a model.
  assert.deepEqual(modelRoleCompatibility(of('gpt-6.2-sol'), 'Builder', catalog), { compatible: true, reason: null });
  const unlisted = row('synthetic-price', 'strong-unlisted', 70, 1, 1);
  assert.deepEqual(modelRoleCompatibility(unlisted, 'Builder', [unlisted, row('synthetic-price', 'other', 30, 4, 4)]), { compatible: true, reason: null });
});

test('frontier_labor: frontier models stay eligible for Technical Lead, Reviewer and Security Reviewer', () => {
  for (const modelId of ['claude-opus-5-5', 'gpt-6.1-sol']) {
    for (const role of STRATEGIC) assert.deepEqual(modelRoleCompatibility(of(modelId), role, catalog), { compatible: true, reason: null }, `${modelId} ${role}`);
  }
});

test('frontier_labor: price is a signal of its own, not the definition (a middle-price cohort frontier model is excluded; a top price still is)', () => {
  // gpt-6.1-sol sits at the same list price as claude-sonnet-5-5 (12): price alone cannot tell them apart, the cohort can.
  assert.equal(frontierEvidence(of('gpt-6.1-sol'), catalog).status, 'non_frontier');
  assert.deepEqual(modelRoleCompatibility(of('gpt-6.1-sol'), 'Builder', catalog), { compatible: false, reason: 'frontier_labor' });
  assert.deepEqual(modelRoleCompatibility(of('claude-sonnet-5-5'), 'Builder', catalog), { compatible: true, reason: null });
  const top = row('synthetic-price', 'top-weak', 20, 10, 10), rows = [row('synthetic-price', 'cheap', 20, 1, 1), top];
  assert.equal(frontierEvidence(top, rows).status, 'frontier');
  assert.deepEqual(modelRoleCompatibility(top, 'Builder', rows), { compatible: false, reason: 'frontier_labor' });
});
