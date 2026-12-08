// M1: additive evaluation metadata on evidence rows. Storage only: nothing here (or in the code under test) feeds scoring,
// admission, qualification, routing or deduplication. Republication cases use fixtures; no benchmark row is added anywhere.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import * as provenance from "../src/global/intelligence/benchmark-provenance.js";
import { computeCapabilityGapValue, computeCapabilityPercentile, countModelBenchmarks, hasCapabilityEvidence } from "../src/global/intelligence/capability-scoring.js";
import { OFFICIAL_BENCHMARK_SNAPSHOTS, ingestOfficialSnapshotEvidence } from "../src/global/intelligence/official-benchmark-snapshots.js";
import { INDEPENDENT_BENCHMARK_SNAPSHOTS, ingestIndependentBenchmarkEvidence } from "../src/global/intelligence/independent-benchmark-snapshots.js";
import { ingestArtificialAnalysisEvidence, ingestOpenRouterBenchmarksEvidence } from "../src/global/intelligence/model-capability-registry-sources.js";
import { ROUTING_INPUT_CACHE_SCHEMA, hydrateRoutingRegistry, readRoutingInputCache, writeRoutingInputCache } from "../src/global/team/routing-input-cache.js";

const ID = "codex:model-one";
const registryWith = (...ids) => {
  const registry = createCapabilityRegistry();
  for (const id of ids) registry.registerIdentity(id.split(":")[0], id.split(":")[1]);
  return registry;
};
const base = (extra = {}) => ({ metric: "frontiercode", value: 61.5, source: "fixture-source", ...extra });

// A complete declaration, as a source that states everything would write it. The evaluationKey is never an input.
const full = () => ({
  modelMaker: "Acme Labs", accessProvider: "Router Co", benchmarkCreator: "Frontier Bench Org", evaluator: "Lab One", publisher: "Lab One",
  benchmark: { id: "frontiercode", version: "1.1", subset: "hard" },
  configuration: { effortOriginal: "High", effort: "high", harness: "Reference Harness 2" },
  methodology: { url: "https://example.com/method", note: "Pass@1, three runs", margin: 2.5 },
  relationship: "partnered evaluation",
  dates: { evaluated: "2026-03-04", published: "2026-03-10", retrieved: "2026-12-08T10:00:00Z" },
  status: "current"
});
const keyOf = evaluation => provenance.evaluationKeyOf(ID, evaluation);
const nullEvaluation = () => ({
  modelMaker: null, accessProvider: null, benchmarkCreator: null, evaluator: null, publisher: null,
  benchmark: { id: null, version: null, subset: null },
  configuration: { effortOriginal: null, effort: null, harness: null },
  methodology: { url: null, note: null, margin: null },
  relationship: null,
  dates: { evaluated: null, published: null, retrieved: null },
  status: null, evaluationKey: null
});

// ---------------------------------------------------------------- 1. historical compatibility

test("a row added without evaluation is exactly today's record, key for key", () => {
  const registry = registryWith(ID);
  const record = registry.addEvidence(ID, base());
  assert.deepEqual(record, {
    metric: "frontiercode", value: 61.5, source: "fixture-source", benchmarkVersion: null, modelConfig: null, date: null,
    verified: false, vendorReported: false, scale: null
  });
  assert.deepEqual(Object.keys(record), ["metric", "value", "source", "benchmarkVersion", "modelConfig", "date", "verified", "vendorReported", "scale"]);
  assert.equal(Object.hasOwn(record, "evaluation"), false);
  assert.equal(Object.hasOwn(registry.addEvidence(ID, base({ evaluation: null })), "evaluation"), false, "an explicit null is no declaration");
  assert.equal(Object.hasOwn(registry.addEvidence(ID, base({ evaluation: undefined })), "evaluation"), false);
});

// ---------------------------------------------------------------- 2. persistence and retrieval

test("a full evaluation comes back from getEvidence unchanged and is never aliased to the caller's object", () => {
  const registry = registryWith(ID);
  const input = full();
  const copy = structuredClone(input);
  registry.addEvidence(ID, base({ evaluation: input }));
  const [stored] = registry.getEvidence(ID, "frontiercode");
  assert.deepEqual(stored.evaluation, { ...copy, evaluationKey: keyOf(copy) });
  assert.notEqual(typeof stored.evaluation.evaluationKey, "undefined");
  assert.equal(typeof stored.evaluation.evaluationKey, "string");
  assert.deepEqual(input, copy, "the caller's object is not touched");
  assert.notEqual(stored.evaluation, input);
  for (const group of ["benchmark", "configuration", "methodology", "dates"]) assert.notEqual(stored.evaluation[group], input[group], group);
  input.evaluator = "Someone Else";
  input.dates.evaluated = "2001-01-01";
  input.benchmark.version = "9";
  assert.equal(registry.getEvidence(ID, "frontiercode")[0].evaluation.evaluator, "Lab One");
  assert.equal(registry.getEvidence(ID, "frontiercode")[0].evaluation.dates.evaluated, "2026-03-04");
  assert.equal(registry.getEvidence(ID, "frontiercode")[0].evaluation.benchmark.version, "1.1");
});

test("the other record fields keep their values and meaning next to an evaluation", () => {
  const registry = registryWith(ID);
  const withEvaluation = registry.addEvidence(ID, base({ benchmarkVersion: "1.1", modelConfig: "caveat text", date: "2026-03-10", verified: true, vendorReported: false, scale: "hundred", provenance: "measured", evaluation: full() }));
  const { evaluation, ...rest } = withEvaluation;
  assert.deepEqual(rest, {
    metric: "frontiercode", value: 61.5, source: "fixture-source", benchmarkVersion: "1.1", modelConfig: "caveat text", date: "2026-03-10",
    verified: true, vendorReported: false, scale: "hundred", provenance: "measured"
  });
  assert.ok(evaluation);
});

// ---------------------------------------------------------------- 3. unknown metadata

test("a partial evaluation keeps null for every unknown part and defaults nothing", () => {
  const registry = registryWith(ID);
  registry.addEvidence(ID, base({ evaluation: { publisher: "Lab Two", dates: { published: "2026-03-10" } } }));
  const [{ evaluation }] = registry.getEvidence(ID);
  assert.deepEqual(evaluation, { ...nullEvaluation(), publisher: "Lab Two", dates: { evaluated: null, published: "2026-03-10", retrieved: null } });
  registry.addEvidence(ID, base({ metric: "empty", evaluation: {} }));
  assert.deepEqual(registry.getEvidence(ID, "empty")[0].evaluation, nullEvaluation());
  registry.addEvidence(ID, base({ metric: "nulls", evaluation: { evaluator: null, benchmark: null, configuration: { harness: null }, status: null } }));
  assert.deepEqual(registry.getEvidence(ID, "nulls")[0].evaluation, nullEvaluation());
});

// ---------------------------------------------------------------- 4. effort

test("effortOriginal is kept exactly as the source wrote it and effort holds the normalized class", () => {
  const registry = registryWith(ID);
  for (const [label, effort] of [["High", "high"], ["xhigh", "xhigh"], ["Max", "max"], ["Non-reasoning, High", null], ["non-reasoning-high", "non-reasoning+high"], ["Thinking", "reasoning"]]) {
    registry.addEvidence(ID, base({ metric: `m-${label}`, evaluation: { configuration: { effortOriginal: label } } }));
    const stored = registry.getEvidence(ID, `m-${label}`)[0].evaluation.configuration;
    assert.equal(stored.effortOriginal, label, `original ${label}`);
    assert.equal(stored.effort, effort, `normalized ${label}`);
  }
});

test("an unclassifiable effort label keeps effortOriginal and a null effort, and a documented normalization is kept", () => {
  const registry = registryWith(ID);
  registry.addEvidence(ID, base({ evaluation: { configuration: { effortOriginal: "thinking budget 32k" } } }));
  assert.deepEqual(registry.getEvidence(ID)[0].evaluation.configuration, { effortOriginal: "thinking budget 32k", effort: null, harness: null });
  registry.addEvidence(ID, base({ metric: "documented", evaluation: { configuration: { effortOriginal: "thinking budget 32k", effort: "high" } } }));
  assert.deepEqual(registry.getEvidence(ID, "documented")[0].evaluation.configuration, { effortOriginal: "thinking budget 32k", effort: "high", harness: null });
  registry.addEvidence(ID, base({ metric: "class-only", evaluation: { configuration: { effort: "low" } } }));
  assert.deepEqual(registry.getEvidence(ID, "class-only")[0].evaluation.configuration, { effortOriginal: null, effort: "low", harness: null });
  registry.addEvidence(ID, base({ metric: "explicit-null", evaluation: { configuration: { effortOriginal: "High", effort: null } } }));
  assert.equal(registry.getEvidence(ID, "explicit-null")[0].evaluation.configuration.effort, null, "an explicit null is the source's own answer");
});

// ---------------------------------------------------------------- 5. five distinct actors

test("maker, access provider, benchmark creator, evaluator and publisher stay five separate facts", () => {
  const registry = registryWith(ID);
  registry.addEvidence(ID, base({ evaluation: { modelMaker: "A", accessProvider: "B", benchmarkCreator: "C", evaluator: "D", publisher: "E" } }));
  const { evaluation } = registry.getEvidence(ID)[0];
  assert.deepEqual([evaluation.modelMaker, evaluation.accessProvider, evaluation.benchmarkCreator, evaluation.evaluator, evaluation.publisher], ["A", "B", "C", "D", "E"]);
  registry.addEvidence(ID, base({ metric: "only-maker", evaluation: { modelMaker: "A" } }));
  const only = registry.getEvidence(ID, "only-maker")[0].evaluation;
  assert.deepEqual([only.modelMaker, only.accessProvider, only.benchmarkCreator, only.evaluator, only.publisher], ["A", null, null, null, null]);
  assert.equal(Object.hasOwn(evaluation, "independent"), false, "no independence verdict is stored");
  assert.equal(Object.hasOwn(evaluation, "independence"), false);
});

// ---------------------------------------------------------------- 6. evaluationKey

test("a republication of the same evaluation yields the same key; the publisher is not part of it", () => {
  const original = { ...full(), evaluator: "Lab One", publisher: "Lab One" };
  const republished = { ...full(), evaluator: "Lab One", publisher: "Lab Two", dates: { ...full().dates, published: "2026-05-01", retrieved: "2026-12-09" } };
  const registry = registryWith(ID);
  registry.addEvidence(ID, base({ evaluation: original, source: "lab-one-blog" }));
  registry.addEvidence(ID, base({ evaluation: republished, source: "lab-two-digest" }));
  const [first, second] = registry.getEvidence(ID, "frontiercode");
  assert.equal(typeof first.evaluation.evaluationKey, "string");
  assert.equal(first.evaluation.evaluationKey, second.evaluation.evaluationKey);
  assert.equal(keyOf(original), keyOf(republished));
  assert.notEqual(first.evaluation.publisher, second.evaluation.publisher);
});

test("the key changes when effort, harness, version, subset, evaluator, evaluated date, benchmark id or model identity change", () => {
  const reference = keyOf(full());
  assert.equal(typeof reference, "string");
  const variants = {
    effort: e => { e.configuration.effort = "low"; e.configuration.effortOriginal = "Low"; },
    harness: e => { e.configuration.harness = "Other Harness"; },
    version: e => { e.benchmark.version = "1.2"; },
    subset: e => { e.benchmark.subset = "easy"; },
    evaluator: e => { e.evaluator = "Lab Three"; },
    evaluated: e => { e.dates.evaluated = "2026-03-05"; },
    benchmarkId: e => { e.benchmark.id = "othercode"; }
  };
  const seen = new Set([reference]);
  for (const [name, change] of Object.entries(variants)) {
    const evaluation = full();
    change(evaluation);
    const key = keyOf(evaluation);
    assert.equal(typeof key, "string", name);
    assert.ok(!seen.has(key), `${name} must change the key`);
    seen.add(key);
  }
  assert.notEqual(provenance.evaluationKeyOf("codex:model-two", full()), reference, "another model identity is another evaluation");
  for (const field of ["modelMaker", "accessProvider", "benchmarkCreator", "relationship", "status"]) {
    const evaluation = full();
    evaluation[field] = "changed";
    if (field === "status") evaluation.status = "historical";
    assert.equal(keyOf(evaluation), reference, `${field} is not part of the evaluation identity`);
  }
  const noise = full();
  noise.methodology = { url: "https://example.org/x", note: "other note", margin: 9 };
  noise.dates.published = "2027-01-01";
  noise.dates.retrieved = "2027-01-02";
  assert.equal(keyOf(noise), reference);
});

test("the key is null when any identifying part is unknown, and for a model plus benchmark pair alone", () => {
  const parts = {
    evaluator: e => { e.evaluator = null; },
    benchmarkId: e => { e.benchmark.id = null; },
    version: e => { e.benchmark.version = null; },
    effort: e => { e.configuration.effort = null; e.configuration.effortOriginal = "thinking budget 32k"; },
    harness: e => { e.configuration.harness = null; },
    evaluated: e => { e.dates.evaluated = null; }
  };
  for (const [name, change] of Object.entries(parts)) {
    const evaluation = full();
    change(evaluation);
    assert.equal(keyOf(evaluation), null, `${name} unknown`);
  }
  const unknownSubset = full();
  unknownSubset.benchmark.subset = null;
  assert.equal(typeof keyOf(unknownSubset), "string", "a subset is part of the key only when stated");
  assert.notEqual(keyOf(unknownSubset), keyOf(full()));
  assert.equal(keyOf({ benchmark: { id: "frontiercode", version: "1.1" } }), null, "model plus benchmark alone");
  assert.equal(keyOf({ benchmark: { id: "frontiercode" } }), null);
  assert.equal(keyOf({}), null);
  assert.equal(provenance.evaluationKeyOf(null, full()), null, "no model identity");
  assert.equal(provenance.evaluationKeyOf("", full()), null);
  const registry = registryWith(ID);
  registry.addEvidence(ID, base({ benchmarkVersion: "1.1", evaluation: { benchmark: { id: "frontiercode", version: "1.1" } } }));
  assert.equal(registry.getEvidence(ID)[0].evaluation.evaluationKey, null);
});

test("the key is derived: a caller-supplied key is never stored, and equal evaluations of equal text normalize to one key", () => {
  const registry = registryWith(ID);
  registry.addEvidence(ID, base({ evaluation: { ...full(), evaluationKey: "forged" } }));
  registry.addEvidence(ID, base({ metric: "forged-null", evaluation: { benchmark: { id: "x" }, evaluationKey: "forged" } }));
  assert.equal(registry.getEvidence(ID, "frontiercode")[0].evaluation.evaluationKey, keyOf(full()));
  assert.equal(registry.getEvidence(ID, "forged-null")[0].evaluation.evaluationKey, null);
  const shouting = full();
  shouting.evaluator = "  LAB ONE ";
  shouting.configuration.harness = "reference harness 2";
  assert.equal(keyOf(shouting), keyOf(full()));
});

// ---------------------------------------------------------------- 7. a null key changes nothing downstream

test("a row with a null evaluationKey is stored and scored exactly as the same row without an evaluation", () => {
  const models = [{ adapterId: "test", modelId: "a" }, { adapterId: "test", modelId: "b" }, { adapterId: "test", modelId: "c" }];
  const build = declare => {
    const registry = createCapabilityRegistry();
    for (const [index, model] of models.entries()) {
      const id = registry.registerIdentity(model.adapterId, model.modelId);
      registry.addEvidence(id, {
        metric: "terminal-bench", value: [80, 60, 40][index], source: "test-source", scale: "hundred", benchmarkVersion: "4.1", date: "2026-01-01",
        verified: index === 0, vendorReported: index === 1, provenance: index === 1 ? "vendor_reported" : "measured",
        ...(declare ? { evaluation: { publisher: "test-source", benchmark: { id: "terminal-bench", version: "4.1" }, dates: { published: "2026-01-01" } } } : {})
      });
    }
    return registry;
  };
  const plain = build(false);
  const declared = build(true);
  assert.equal(declared.getEvidence("test:a")[0].evaluation.evaluationKey, null);
  assert.equal(Object.hasOwn(plain.getEvidence("test:a")[0], "evaluation"), false);
  const withoutEvaluation = registry => registry.getEvidence("test:a").map(({ evaluation, ...row }) => row);
  assert.deepEqual(withoutEvaluation(declared), withoutEvaluation(plain));
  assert.deepEqual(computeCapabilityPercentile(declared, models, "terminalExecution"), computeCapabilityPercentile(plain, models, "terminalExecution"));
  assert.deepEqual(computeCapabilityGapValue(declared, models, "terminalExecution"), computeCapabilityGapValue(plain, models, "terminalExecution"));
  for (const model of models) {
    assert.equal(hasCapabilityEvidence(declared, model, "terminalExecution"), hasCapabilityEvidence(plain, model, "terminalExecution"));
    assert.equal(countModelBenchmarks(declared, model, "terminalExecution"), countModelBenchmarks(plain, model, "terminalExecution"));
  }
});

// ---------------------------------------------------------------- 8. invalid fields

test("addEvidence rejects loudly an unknown key, a non-string actor, a malformed date, a bad effort or status, and the like", () => {
  const registry = registryWith(ID);
  const reject = (evaluation, pattern) => assert.throws(() => registry.addEvidence(ID, base({ evaluation })), pattern, JSON.stringify(evaluation));
  reject({ independent: true }, /independent/);
  reject({ benchmark: { id: "x", level: 3 } }, /level/);
  reject({ configuration: { harnes: "x" } }, /harnes/);
  reject({ methodology: { cost: 1 } }, /cost/);
  reject({ dates: { created: "2026-01-01" } }, /created/);
  for (const field of ["modelMaker", "accessProvider", "benchmarkCreator", "evaluator", "publisher", "relationship"]) {
    for (const value of [42, true, {}, [], "", "   "]) reject({ [field]: value }, new RegExp(field));
  }
  for (const [path, group, field] of [["benchmark.id", "benchmark", "id"], ["benchmark.version", "benchmark", "version"], ["benchmark.subset", "benchmark", "subset"],
    ["configuration.effortOriginal", "configuration", "effortOriginal"], ["configuration.harness", "configuration", "harness"], ["methodology.note", "methodology", "note"]]) {
    for (const value of [1, false, {}, ""]) reject({ [group]: { [field]: value } }, new RegExp(path.replace(".", "\\.")));
  }
  for (const date of ["2026-02-31", "2026-13-01", "03/04/2026", "March 4 2026", "2026-3-4", "2026-03-04T25:00:00Z", "2026-03-04T10:00:00", 20260304, true, "", "not a date"]) {
    for (const field of ["evaluated", "published", "retrieved"]) reject({ dates: { [field]: date } }, new RegExp(`dates\\.${field}`));
  }
  for (const effort of ["maximum", "HIGH", "reasoning-high", "", 3, true]) reject({ configuration: { effort } }, /configuration\.effort/);
  for (const status of ["old", "Current", "stale", "", 1, true]) reject({ status }, /status/);
  for (const url of ["example.com", "ftp://example.com", "javascript:alert(1)", "", 4]) reject({ methodology: { url } }, /methodology\.url/);
  for (const margin of ["2.5", NaN, Infinity, {}, true]) reject({ methodology: { margin } }, /methodology\.margin/);
  for (const evaluation of ["text", 5, true, [], [{}]]) reject(evaluation, /evaluation/);
  for (const group of ["benchmark", "configuration", "methodology", "dates"]) reject({ [group]: "x" }, new RegExp(group));
  reject({ evaluationKey: 5 }, /evaluationKey/);
  assert.equal(registry.getEvidence(ID).length, 0, "a rejected row is never stored");
});

test("addEvidence accepts every closed effort class, every status and both date shapes", () => {
  const registry = registryWith(ID);
  for (const effort of ["max", "xhigh", "high", "medium", "low", "minimal", "reasoning", "adaptive", "non-reasoning+high", "non-reasoning+low", "non-reasoning"]) {
    registry.addEvidence(ID, base({ metric: effort, evaluation: { configuration: { effort } } }));
  }
  for (const status of ["current", "historical", "withdrawn"]) registry.addEvidence(ID, base({ metric: `s-${status}`, evaluation: { status } }));
  for (const date of ["2026-03-04", "2026-03-04T10:00:00Z", "2026-03-04T10:00:00.123Z", "2026-03-04T10:00:00+02:00", "2024-02-29"]) {
    registry.addEvidence(ID, base({ metric: `d-${date}`, evaluation: { dates: { evaluated: date, published: date, retrieved: date } } }));
  }
  assert.equal(registry.getEvidence(ID).length, 11 + 3 + 5);
});

// ---------------------------------------------------------------- 9. age never matters

test("an old evaluated date never rejects the row and never sets or changes a status", () => {
  const registry = registryWith(ID);
  registry.addEvidence(ID, base({ evaluation: { ...full(), dates: { evaluated: "2001-01-01", published: "2001-02-01", retrieved: "2026-12-08" }, status: null } }));
  registry.addEvidence(ID, base({ metric: "declared", evaluation: { ...full(), dates: { evaluated: "2001-01-01" }, status: "current" } }));
  registry.addEvidence(ID, base({ metric: "withdrawn", evaluation: { dates: { evaluated: "2001-01-01" }, status: "withdrawn" } }));
  assert.equal(registry.getEvidence(ID, "frontiercode")[0].evaluation.status, null, "age never derives a status");
  assert.equal(registry.getEvidence(ID, "declared")[0].evaluation.status, "current", "age never overrides a declared status");
  assert.equal(registry.getEvidence(ID, "withdrawn")[0].evaluation.status, "withdrawn");
  assert.equal(registry.getEvidence(ID, "frontiercode")[0].evaluation.dates.evaluated, "2001-01-01");
  assert.equal(typeof registry.getEvidence(ID, "frontiercode")[0].evaluation.evaluationKey, "string", "an old evaluation is still identified");
});

// ---------------------------------------------------------------- 10. routing cache

const scratch = async t => {
  const dir = await mkdtemp(join(tmpdir(), "kairo-m1-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test("the routing input cache keeps the evaluation object through write, read and hydrate, and its schema id is unchanged", async t => {
  const home = await scratch(t);
  const registry = registryWith(ID);
  registry.addEvidence(ID, base({ evaluation: full(), scale: "hundred", benchmarkVersion: "1.1" }));
  registry.addEvidence(ID, base({ metric: "plain" }));
  registry.addEvidence(ID, base({ metric: "partial", evaluation: { publisher: "Lab Two" } }));
  await writeRoutingInputCache(home, "/project/a", { registry, generatedAt: "2026-12-08T10:00:00.000Z" });
  const stored = await readRoutingInputCache(home, "/project/a");
  assert.equal(stored.schema, "kairo.routing-input-cache/v2");
  assert.equal(ROUTING_INPUT_CACHE_SCHEMA, "kairo.routing-input-cache/v2");
  const hydrated = hydrateRoutingRegistry(stored.registry);
  assert.equal(typeof hydrated.getEvidence(ID, "frontiercode")[0].evaluation.evaluationKey, "string", "the evaluation survives the cache");
  assert.equal(hydrated.getEvidence(ID, "partial")[0].evaluation.publisher, "Lab Two");
  assert.deepEqual(hydrated.getEvidence(ID), registry.getEvidence(ID));
  assert.deepEqual(hydrated.getEvidence(ID, "frontiercode")[0].evaluation, registry.getEvidence(ID, "frontiercode")[0].evaluation);
  assert.equal(Object.hasOwn(hydrated.getEvidence(ID, "plain")[0], "evaluation"), false);
});

test("a cache document written before this field still hydrates to the same rows, and a stale stored key is recomputed", () => {
  const legacy = [{ id: ID, adapterId: "codex", modelId: "model-one", displayName: null, evidence: [
    { metric: "gpqa", value: 0.5, source: "s", benchmarkVersion: null, modelConfig: null, date: "2026-01-01", verified: false, vendorReported: false, scale: "unit" },
    { metric: "gpqa", value: 0.6, source: "s", benchmarkVersion: null, modelConfig: null, date: "2026-01-02", verified: true, vendorReported: false, scale: "unit", provenance: "measured" }
  ] }];
  const hydrated = hydrateRoutingRegistry(structuredClone(legacy));
  assert.deepEqual(hydrated.getEvidence(ID), legacy[0].evidence);
  const stale = structuredClone(legacy);
  stale[0].evidence[0].evaluation = { ...full(), evaluationKey: "an-older-key-format" };
  const rehydrated = hydrateRoutingRegistry(stale);
  assert.equal(rehydrated.getEvidence(ID)[0].evaluation.evaluationKey, keyOf(full()));
});

// ---------------------------------------------------------------- 11. ingestion: only facts the source carries

const rowsOf = registry => registry.listIdentities().flatMap(identity => registry.getEvidence(identity.id).map(row => ({ identity, row })));
const withEvaluation = rows => rows.filter(({ row }) => row.evaluation);
// Every actor, configuration and date part that a source does not state, as one list to assert null on.
const UNSTATED_BY_VENDOR = ["modelMaker", "accessProvider", "benchmarkCreator", "evaluator", "relationship", "status"];

test("official snapshot rows declare only what the snapshot states: publisher, benchmark, methodology and the published date", () => {
  const registry = createCapabilityRegistry();
  ingestOfficialSnapshotEvidence(registry);
  const rows = rowsOf(registry);
  assert.ok(rows.length > 0);
  for (const { row } of rows) {
    const snapshot = OFFICIAL_BENCHMARK_SNAPSHOTS.find(s => s.source === row.source && s.benchmark === row.metric && s.benchmarkVersion === row.benchmarkVersion && s.published === row.date && s.caveat === row.modelConfig);
    assert.ok(snapshot, `${row.source}/${row.metric}`);
    const evaluation = row.evaluation;
    assert.ok(evaluation, "a vendor snapshot row declares its facts");
    assert.equal(evaluation.publisher, snapshot.source);
    assert.deepEqual(evaluation.benchmark, { id: snapshot.benchmark, version: snapshot.benchmarkVersion ?? null, subset: null });
    assert.deepEqual(evaluation.methodology, { url: snapshot.url, note: snapshot.caveat, margin: null });
    assert.deepEqual(evaluation.dates, { evaluated: null, published: snapshot.published, retrieved: null });
    assert.deepEqual(evaluation.configuration, { effortOriginal: null, effort: null, harness: null }, "the caveat is free text: no effort or harness is guessed from it");
    for (const field of UNSTATED_BY_VENDOR) assert.equal(evaluation[field], null, field);
    assert.equal(evaluation.evaluationKey, null);
    // Existing fields keep their values and meaning.
    assert.equal(row.verified, false);
    assert.equal(row.vendorReported, true);
    assert.equal(row.provenance, "vendor_reported");
  }
});

test("independent snapshot rows declare the harness, effort, margin and retrieved date the snapshot states, and no evaluated date", () => {
  const registry = createCapabilityRegistry();
  ingestIndependentBenchmarkEvidence(registry);
  const rows = rowsOf(registry);
  assert.equal(rows.length, INDEPENDENT_BENCHMARK_SNAPSHOTS[0].scores.length);
  const [snapshot] = INDEPENDENT_BENCHMARK_SNAPSHOTS;
  for (const { identity, row } of rows) {
    const score = snapshot.scores.find(s => `${s.adapterId}:${s.modelId}` === identity.id);
    const { evaluation } = row;
    assert.equal(evaluation.publisher, snapshot.source);
    assert.deepEqual(evaluation.benchmark, { id: snapshot.benchmark, version: snapshot.benchmarkVersion, subset: null });
    assert.deepEqual(evaluation.configuration, { effortOriginal: score.effort, effort: score.effort, harness: score.agent });
    assert.deepEqual(evaluation.methodology, { url: snapshot.url, note: snapshot.caveat, margin: score.margin });
    // The file never documents what a score row `date` is (a submission, a run or a listing date): it stays in the row's own
    // `date` field and no evaluated date is claimed.
    assert.deepEqual(evaluation.dates, { evaluated: null, published: null, retrieved: snapshot.retrieved });
    for (const field of ["modelMaker", "accessProvider", "benchmarkCreator", "evaluator", "relationship", "status"]) assert.equal(evaluation[field], null, field);
    assert.equal(evaluation.evaluationKey, null);
    assert.equal(row.date, score.date, "the existing date field keeps its meaning");
    assert.equal(row.verified, true);
    assert.equal(row.modelConfig, `${score.agent}, effort ${score.effort}. ${snapshot.caveat}`);
  }
});

const AA = [
  { slug: "gpt-6-astra", name: "GPT-6 Astra", creator: null, creatorName: "OpenAI", intelligenceIndex: 52.8, gpqa: 0.9, priceInputPerMTok: 10, endToEndSeconds: 30 },
  { slug: "gpt-6-astra-low", name: "GPT-6 Astra (Low)", creatorName: "OpenAI", endToEndSeconds: 8 },
  { slug: "claude-opus-5-5", name: "Claude Opus 5.5 (Max)", creatorName: null, intelligenceIndex: 60 }
];

test("Artificial Analysis rows declare the creator AA published and the fetch time, and no effort, harness, evaluator or evaluated date", () => {
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, [{ adapterId: "codex", models: [{ id: "gpt-6-astra" }] }, { adapterId: "claude", models: [{ id: "claude-opus-5-5" }] }], AA, { fetchedAt: "2026-12-01T00:00:00.000Z" });
  const rows = rowsOf(registry);
  assert.ok(rows.length >= 5);
  for (const { identity, row } of rows) {
    assert.equal(row.source, "artificial-analysis-free");
    const { evaluation } = row;
    assert.equal(evaluation.publisher, "artificial-analysis-free");
    assert.equal(evaluation.modelMaker, identity.modelId === "gpt-6-astra" ? "OpenAI" : null, "only the creator name AA published");
    assert.deepEqual(evaluation.dates, { evaluated: null, published: null, retrieved: "2026-12-01T00:00:00.000Z" });
    assert.deepEqual(evaluation.configuration, { effortOriginal: null, effort: null, harness: null });
    assert.deepEqual(evaluation.benchmark, { id: null, version: null, subset: null });
    for (const field of ["accessProvider", "benchmarkCreator", "evaluator", "relationship", "status"]) assert.equal(evaluation[field], null, field);
    assert.equal(evaluation.evaluationKey, null);
  }
  assert.ok(rows.some(({ row }) => row.modelConfig === "effort-variant:low"), "the effort-variant sibling row exists and keeps its tag");
});

test("Artificial Analysis rows with an unusable fetch time carry null, never a thrown error", () => {
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, [{ adapterId: "codex", models: [{ id: "gpt-6-astra" }] }], AA, { fetchedAt: "not a date" });
  const rows = rowsOf(registry);
  assert.ok(rows.length > 0);
  for (const { row } of rows) assert.equal(row.evaluation.dates.retrieved, null);
});

const OPENROUTER = [
  { source: "openrouter", model_permaslug: "openai/gpt-6.1-sol-20260929", benchmark_type: "gpqa_diamond", accuracy: 0.79, accuracy_stddev: 0.02, total_tasks: 100, last_run_timestamp: "2026-10-01T00:00:00Z" },
  { source: "design-arena", model_permaslug: "openai/gpt-6.1-sol-20260929", arena: "models", category: "codecategories", elo: 1234, win_rate: 56.8 },
  { source: "artificial-analysis", model_permaslug: "openai/gpt-6.1-sol-20260929", display_name: "GPT 6.1 Sol", coding_index: 68, agentic_index: 74 }
];

test("OpenRouter rows declare the relay as publisher, the origin as evaluator and nothing else the row does not state", () => {
  const registry = createCapabilityRegistry();
  ingestOpenRouterBenchmarksEvidence(registry, [{ adapterId: "codex", models: [{ id: "gpt-6.1-sol" }] }], OPENROUTER, { fetchedAt: "2026-12-02T00:00:00.000Z" });
  const rows = rowsOf(registry);
  assert.deepEqual(rows.map(({ row }) => row.source).sort(), ["openrouter-benchmarks:artificial-analysis", "openrouter-benchmarks:artificial-analysis", "openrouter-benchmarks:design-arena", "openrouter-benchmarks:openrouter"]);
  for (const { row } of rows) {
    const origin = row.source.split(":")[1];
    const { evaluation } = row;
    assert.equal(evaluation.publisher, "openrouter-benchmarks");
    assert.equal(evaluation.evaluator, origin, "the origin named by the row's own source field");
    assert.deepEqual(evaluation.configuration, { effortOriginal: null, effort: null, harness: null });
    // last_run_timestamp is not documented as the evaluated date of the value: it stays in the row's `date`.
    assert.deepEqual(evaluation.dates, { evaluated: null, published: null, retrieved: "2026-12-02T00:00:00.000Z" });
    for (const field of ["modelMaker", "accessProvider", "benchmarkCreator", "relationship", "status"]) assert.equal(evaluation[field], null, field);
    assert.deepEqual(evaluation.benchmark, { id: origin === "openrouter" ? "gpqa_diamond" : null, version: null, subset: null });
    assert.equal(evaluation.evaluationKey, null);
  }
  assert.equal(rows.find(({ row }) => row.source === "openrouter-benchmarks:openrouter").row.date, "2026-10-01T00:00:00Z");
});

test("every shipped ingestion path yields rows whose evaluationKey is null: no shipped row identifies an effective evaluation yet", () => {
  const registry = createCapabilityRegistry();
  ingestOfficialSnapshotEvidence(registry);
  ingestIndependentBenchmarkEvidence(registry);
  ingestArtificialAnalysisEvidence(registry, [{ adapterId: "codex", models: [{ id: "gpt-6-astra" }] }], AA, { fetchedAt: "2026-12-01T00:00:00.000Z" });
  ingestOpenRouterBenchmarksEvidence(registry, [{ adapterId: "codex", models: [{ id: "gpt-6.1-sol" }] }], OPENROUTER, { fetchedAt: "2026-12-02T00:00:00.000Z" });
  const declared = withEvaluation(rowsOf(registry));
  assert.ok(declared.length > 0);
  assert.equal(declared.filter(({ row }) => row.evaluation.evaluationKey !== null).length, 0);
});
