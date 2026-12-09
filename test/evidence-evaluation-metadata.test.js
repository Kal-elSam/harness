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
import * as effortVariant from "../src/global/intelligence/benchmark-effort-variant.js";
import { buildDefaultEvidenceRegistry } from "../src/global/team/default-evidence.js";
import { createConversationService } from "../src/global/team/service.js";
import { ROUTING_INPUT_CACHE_SCHEMA, hydrateRoutingRegistry, readLocalBootstrapEvidence, readRoutingInputCache, writeRoutingInputCache } from "../src/global/team/routing-input-cache.js";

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
  assert.deepEqual(stored.evaluation, { ...copy, evaluationKey: null });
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

test("describeEffortVariant keeps the exact published text of the stated segments, and the display label wins for the label only", () => {
  const described = input => effortVariant.describeEffortVariant(input);
  // Irregular spacing and case, with the original separators: never a rebuilt string.
  assert.deepEqual(described({ name: "Reasoner X (Non-reasoning,  High)" }), { variantClass: "non-reasoning+high", label: "Non-reasoning,  High" });
  assert.deepEqual(described({ name: "Reasoner X (NON-REASONING ,high)" }), { variantClass: "non-reasoning+high", label: "NON-REASONING ,high" });
  assert.deepEqual(described({ name: "Reasoner X (  Non-Reasoning ,\tHigh  )" }), { variantClass: "non-reasoning+high", label: "Non-Reasoning ,\tHigh" });
  assert.deepEqual(described({ name: "Model ( Max , Default Fallback)" }), { variantClass: "max", label: "Max" });
  assert.deepEqual(described({ name: "Model (xHIGH)" }), { variantClass: "xhigh", label: "xHIGH" });
  // A cost row: the variant slug decides the class today, the display name is the published label for that measurement.
  const cost = { variant: "gpt-6-astra-low", name: "GPT-6 Astra (Low)", slug: "gpt-6-astra-low" };
  assert.deepEqual(described(cost), { variantClass: "low", label: "Low" });
  assert.equal(described(cost).variantClass, effortVariant.classifyEffortVariant(cost), "the class is what classifyEffortVariant returns");
  assert.deepEqual(described({ variant: "gpt-6-astra-low", name: "GPT-6 Astra (Non-reasoning,  Low)" }), { variantClass: "low", label: "low" }, "a display label of another class never relabels the class");
  // The class never changes for a conflicting display name: only the label is resolved differently.
  const conflict = { variant: "gpt-6-astra-low", name: "GPT-6 Astra (Max)" };
  assert.deepEqual(described(conflict), { variantClass: "low", label: "low" });
  assert.equal(described(conflict).variantClass, effortVariant.classifyEffortVariant(conflict));
  // A tag decides the class; with a display name of the same class that name is the published label, without one there is none.
  assert.deepEqual(described({ variant: "effort-variant:low" }), { variantClass: "low", label: null });
  assert.deepEqual(described({ variant: "effort-variant:low", name: "GPT-6 Astra (Low)" }), { variantClass: "low", label: "Low" });
  assert.deepEqual(described({ variant: "effort-variant:low", name: "GPT-6 Astra (High)" }), { variantClass: "low", label: null });
});

test("describeEffortVariant, the additive export of benchmark-effort-variant.js, returns the class and the label as the source published it", () => {
  const described = input => effortVariant.describeEffortVariant(input);
  assert.deepEqual(described({ name: "GPT-6 Astra (Low)", slug: "gpt-6-astra-low" }), { variantClass: "low", label: "Low" });
  assert.deepEqual(described({ name: "Claude Opus 5.5 (Max, Default Fallback)" }), { variantClass: "max", label: "Max" });
  assert.deepEqual(described({ name: "Reasoner X (Non-reasoning, High)" }), { variantClass: "non-reasoning+high", label: "Non-reasoning, High" });
  assert.deepEqual(described({ name: "Reasoner X (Reasoning, High)" }), { variantClass: "high", label: "Reasoning, High" });
  assert.deepEqual(described({ name: "Model (Thinking)" }), { variantClass: "reasoning", label: "Thinking" });
  assert.deepEqual(described({ name: "Claude Sonnet 5.5", slug: "claude-sonnet-5-5-medium" }), { variantClass: "medium", label: "medium" });
  assert.deepEqual(described({ slug: "Model-X-Non-Reasoning-High-Effort" }), { variantClass: "non-reasoning+high", label: "Non-Reasoning-High-Effort" });
  assert.deepEqual(described({ variant: "High" }), { variantClass: "high", label: "High" });
  assert.deepEqual(described({ variant: "effort-variant:low" }), { variantClass: "low", label: null }, "a tag-only row has a class and no published label");
  for (const bare of [{ name: "GPT-6 Astra", slug: "gpt-6-astra" }, { name: "Model (Based on GLM-5.2)" }, { slug: "claude-opus-4-60" }, {}, { variant: "thinking budget 32k" }, undefined]) {
    assert.equal(described(bare), null, JSON.stringify(bare));
  }
  // It agrees with the one classifier that already exists: never a second parser.
  for (const input of [{ name: "A (Low)" }, { name: "A (Max, Default Fallback)" }, { slug: "a-xhigh" }, { variant: "Medium" }, { name: "A", slug: "a-adaptive" }, { name: "A (Non-reasoning)" },
    { variant: "a-non-reasoning-low-effort" }, { name: "A (Dec '24)" }, { slug: "plain" }, { variant: "claude-opus-4-6", name: "Claude (Max)" }]) {
    assert.equal(described(input)?.variantClass ?? null, effortVariant.classifyEffortVariant(input), JSON.stringify(input));
  }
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

// ---------------------------------------------------------------- 6. no evaluationKey in M1 (owner rule 7)
// The listed parts do not identify an effective evaluation (access provider, two runs of one day, one run under two adapter ids,
// one instant written with two offsets, an omitted subset), so M1 derives no key: evaluationKey is in the shape and always null.

test("M1 derives no evaluationKey: it is null however complete the evaluation is, and no derivation is exported", () => {
  assert.equal(provenance.evaluationKeyOf, undefined);
  const registry = registryWith(ID, "codex:model-two");
  registry.addEvidence(ID, base({ evaluation: full() }));
  registry.addEvidence("codex:model-two", base({ evaluation: full() }));
  for (const identity of [ID, "codex:model-two"]) assert.equal(registry.getEvidence(identity)[0].evaluation.evaluationKey, null);
  assert.equal(Object.hasOwn(registry.getEvidence(ID)[0].evaluation, "evaluationKey"), true, "the key stays in the canonical shape");
});

test("a supplied evaluationKey is discarded, whatever its type, and never throws", () => {
  const registry = registryWith(ID);
  for (const [index, evaluationKey] of ["forged", "", 5, true, {}, [], null].entries()) {
    registry.addEvidence(ID, base({ metric: `forged-${index}`, evaluation: { ...full(), evaluationKey } }));
    assert.equal(registry.getEvidence(ID, `forged-${index}`)[0].evaluation.evaluationKey, null, JSON.stringify(evaluationKey));
  }
});

test("a republication is two stored rows with their own publishers and null keys, scored exactly as two rows are today", () => {
  // The same FrontierCode 1.1 result for one model, evaluated by Lab One and republished by Lab Two (fixture, not shipped data).
  const original = { ...full(), evaluator: "Lab One", publisher: "Lab One" };
  const republished = { ...full(), evaluator: "Lab One", publisher: "Lab Two", dates: { ...full().dates, published: "2026-05-01", retrieved: "2026-12-09" } };
  const models = [{ adapterId: "test", modelId: "a" }, { adapterId: "test", modelId: "b" }];
  const build = declare => {
    const registry = createCapabilityRegistry();
    const a = registry.registerIdentity("test", "a");
    const b = registry.registerIdentity("test", "b");
    const row = (source, evaluation, value) => ({ metric: "terminal-bench", value, source, scale: "hundred", benchmarkVersion: "4.1", date: "2026-03-10",
      verified: true, provenance: "measured", ...(declare ? { evaluation } : {}) });
    registry.addEvidence(a, row("lab-one-blog", original, 70));
    registry.addEvidence(a, row("lab-two-digest", republished, 70));
    registry.addEvidence(b, row("lab-one-blog", original, 50));
    return registry;
  };
  const declared = build(true);
  const plain = build(false);
  const stored = declared.getEvidence("test:a", "terminal-bench");
  assert.equal(stored.length, 2, "both rows are stored: no deduplication in M1");
  assert.deepEqual(stored.map(row => row.evaluation.publisher), ["Lab One", "Lab Two"]);
  assert.deepEqual(stored.map(row => row.evaluation.evaluationKey), [null, null]);
  assert.deepEqual(stored.map(row => row.source), ["lab-one-blog", "lab-two-digest"]);
  const withoutEvaluation = registry => registry.getEvidence("test:a").map(({ evaluation, ...rest }) => rest);
  assert.deepEqual(withoutEvaluation(declared), withoutEvaluation(plain));
  assert.deepEqual(computeCapabilityPercentile(declared, models, "terminalExecution"), computeCapabilityPercentile(plain, models, "terminalExecution"));
  assert.deepEqual(computeCapabilityGapValue(declared, models, "terminalExecution"), computeCapabilityGapValue(plain, models, "terminalExecution"));
  for (const model of models) assert.equal(countModelBenchmarks(declared, model, "terminalExecution"), countModelBenchmarks(plain, model, "terminalExecution"));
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
  assert.equal(registry.getEvidence(ID).length, 0, "a rejected row is never stored");
});

test("addEvidence rejects an impossible offset, a URL that is not absolute http(s), and any value that is not a plain object", () => {
  const registry = registryWith(ID);
  const reject = (evaluation, pattern) => assert.throws(() => registry.addEvidence(ID, base({ evaluation })), pattern);
  for (const offset of ["+99:99", "-99:00", "+24:00", "+12:60", "+0200", "+2:00", "+02", "UTC"]) {
    reject({ dates: { evaluated: `2026-03-04T10:00:00${offset}` } }, /dates\.evaluated/);
  }
  for (const url of ["https:example.com", "http:example.com", "https:/example.com", "https://", "https:///x", "https://exa mple.com", "https://example.com/a b", " https://example.com", "HTTPS", "//example.com",
    "https://\\example.com", "https://example.com\\path", "https:\\\\example.com", "https://:80/x", "https://user@/x", "https://?q=1", "https://#x", "https://@example.com",
    "https://example.com/\u0000", "https://example.com/\u007f", "https://exa\tmple.com", "https://example.com/\n", "https://example.com:port/", "https://exa[mple.com"]) {
    reject({ methodology: { url } }, /methodology\.url/);
  }
  const accepting = registryWith(ID);
  for (const [index, url] of ["https://example.com", "https://example.com:8080/a?b=1#c", "http://user@example.com/", "https://[::1]:8443/x", "https://sub.example.co.uk/path%20x"].entries()) {
    accepting.addEvidence(ID, base({ metric: `url-${index}`, evaluation: { methodology: { url } } }));
  }
  assert.equal(accepting.getEvidence(ID).length, 5, "well-formed absolute http(s) URLs are accepted");
  class Declared { constructor() { this.publisher = "Lab One"; } }
  for (const value of [new Date(), new Date(NaN), new Declared(), new Map(), new Set(), /x/, () => ({}), Object.create({ publisher: "inherited" }), [], [{}]]) {
    reject(value, /evaluation/);
    for (const group of ["benchmark", "configuration", "methodology", "dates"]) reject({ [group]: value }, new RegExp(group));
  }
  assert.equal(registry.getEvidence(ID).length, 0);
  // Plain objects from JSON, from a null prototype and from a clone stay valid.
  registry.addEvidence(ID, base({ metric: "json", evaluation: JSON.parse('{"publisher":"Lab One","dates":{"evaluated":"2026-03-04"}}') }));
  registry.addEvidence(ID, base({ metric: "nullproto", evaluation: Object.assign(Object.create(null), { publisher: "Lab One" }) }));
  registry.addEvidence(ID, base({ metric: "clone", evaluation: structuredClone(full()) }));
  assert.equal(registry.getEvidence(ID).length, 3);
});

test("addEvidence accepts every closed effort class, every status and both date shapes", () => {
  const registry = registryWith(ID);
  for (const effort of ["max", "xhigh", "high", "medium", "low", "minimal", "reasoning", "adaptive", "non-reasoning+high", "non-reasoning+low", "non-reasoning"]) {
    registry.addEvidence(ID, base({ metric: effort, evaluation: { configuration: { effort } } }));
  }
  for (const status of ["current", "historical", "withdrawn"]) registry.addEvidence(ID, base({ metric: `s-${status}`, evaluation: { status } }));
  for (const date of ["2026-03-04", "2026-03-04T10:00:00Z", "2026-03-04T10:00:00.123Z", "2026-03-04T10:00:00+02:00", "2026-03-04T10:00:00-05:30", "2026-03-04T10:00:00+14:00", "2026-03-04T10:00+00:00", "2024-02-29"]) {
    registry.addEvidence(ID, base({ metric: `d-${date}`, evaluation: { dates: { evaluated: date, published: date, retrieved: date } } }));
  }
  assert.equal(registry.getEvidence(ID).length, 11 + 3 + 8);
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
});

// ---------------------------------------------------------------- F5. the stored evaluation is isolated from returned records

test("the stored evaluation cannot be changed through the record addEvidence returns or the records getEvidence returns", async t => {
  const home = await scratch(t);
  const registry = registryWith(ID);
  const returned = registry.addEvidence(ID, base({ evaluation: full() }));
  const [fetched] = registry.getEvidence(ID);
  const original = structuredClone(fetched.evaluation);
  // This module is an ES module, so every one of these runs in strict mode: a write to a frozen object throws instead of failing silently.
  for (const [path, record] of [["returned", returned], ["fetched", fetched]]) {
    assert.throws(() => { record.evaluation.dates.evaluated = 7; }, TypeError, `${path} dates.evaluated`);
    assert.throws(() => { record.evaluation.evaluator = 7; }, TypeError, `${path} evaluator`);
    assert.throws(() => { record.evaluation.benchmark.version = 7; }, TypeError, `${path} benchmark.version`);
    assert.throws(() => { record.evaluation.configuration.effort = "nope"; }, TypeError, `${path} configuration.effort`);
    assert.throws(() => { record.evaluation.invented = 1; }, TypeError, `${path} added key`);
    assert.throws(() => { record.evaluation.dates.invented = 1; }, TypeError, `${path} added nested key`);
    assert.throws(() => { delete record.evaluation.status; }, TypeError, `${path} deleted key`);
    assert.throws(() => { record.evaluation = { dates: { evaluated: 7 } }; }, TypeError, `${path} replaced evaluation`);
    assert.throws(() => { delete record.evaluation; }, TypeError, `${path} removed evaluation`);
  }
  assert.deepEqual(registry.getEvidence(ID)[0].evaluation, original, "the registry still holds the original values");
  assert.deepEqual(registry.getEvidence(ID)[0].evaluation.dates, full().dates);
  // Only the evaluation is isolated: the rest of the record keeps the mutability existing consumers may rely on.
  assert.doesNotThrow(() => { fetched.verified = true; fetched.note = "x"; });
  assert.equal(registry.getEvidence(ID)[0].verified, true);
  // The evaluation is still an ordinary enumerable field for every serializer, and a copy of the record is a free-standing copy.
  assert.ok(Object.keys(returned).includes("evaluation") && Object.prototype.propertyIsEnumerable.call(returned, "evaluation"));
  assert.deepEqual(JSON.parse(JSON.stringify(returned)).evaluation, original);
  const copy = { ...fetched, evaluation: structuredClone(fetched.evaluation) };
  copy.evaluation.dates.evaluated = 7;
  assert.equal(registry.getEvidence(ID)[0].evaluation.dates.evaluated, "2026-03-04");
  // A cache write and a hydrate still work and carry the original values.
  await writeRoutingInputCache(home, "/project/f5", { registry, generatedAt: Date.now() });
  const stored = await readRoutingInputCache(home, "/project/f5");
  const hydrated = hydrateRoutingRegistry(stored.registry);
  assert.deepEqual(hydrated.getEvidence(ID)[0].evaluation, original);
});

// ---------------------------------------------------------------- 10. routing cache

const scratch = async t => {
  const dir = await mkdtemp(join(tmpdir(), "kairo-m1-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

// A cache envelope the production freshness gate accepts: a numeric generatedAt, eligibility, entitlement and capacity.
const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const envelope = registry => ({ generatedAt: NOW - 60_000, eligibility: { codex: { ok: true } }, modelEntitlement: { codex: {} }, providerCapacity: { codex: {} }, registry });

test("the routing input cache keeps the evaluation object through write, read, the route's freshness gate and hydrate, and its schema id is unchanged", async t => {
  const home = await scratch(t);
  const registry = registryWith(ID);
  registry.addEvidence(ID, base({ evaluation: full(), scale: "hundred", benchmarkVersion: "1.1" }));
  registry.addEvidence(ID, base({ metric: "plain" }));
  registry.addEvidence(ID, base({ metric: "partial", evaluation: { publisher: "Lab Two" } }));
  await writeRoutingInputCache(home, "/project/a", envelope(registry));
  const stored = await readRoutingInputCache(home, "/project/a");
  assert.equal(stored.schema, "kairo.routing-input-cache/v2");
  assert.equal(ROUTING_INPUT_CACHE_SCHEMA, "kairo.routing-input-cache/v2");
  // The route path: the real reader accepts the document as fresh and hands back the hydrated registry.
  const read = await readLocalBootstrapEvidence({ homeDir: home, projectRoot: "/project/a", now: NOW });
  assert.equal(read.evidence.state, "fresh", read.stale ?? "");
  assert.equal(read.stale, null);
  const hydrated = read.intelligence.registry;
  assert.equal(hydrated.getEvidence(ID, "frontiercode")[0].evaluation.publisher, "Lab One");
  assert.equal(hydrated.getEvidence(ID, "partial")[0].evaluation.publisher, "Lab Two");
  assert.deepEqual(hydrated.getEvidence(ID), registry.getEvidence(ID));
  assert.deepEqual(hydrated.getEvidence(ID, "frontiercode")[0].evaluation, registry.getEvidence(ID, "frontiercode")[0].evaluation);
  assert.equal(Object.hasOwn(hydrated.getEvidence(ID, "plain")[0], "evaluation"), false);
});

test("a cache document written before this field still hydrates to the same rows, and a stored key of any build is discarded without error", async t => {
  const legacy = [{ id: ID, adapterId: "codex", modelId: "model-one", displayName: null, evidence: [
    { metric: "gpqa", value: 0.5, source: "s", benchmarkVersion: null, modelConfig: null, date: "2026-01-01", verified: false, vendorReported: false, scale: "unit" },
    { metric: "gpqa", value: 0.6, source: "s", benchmarkVersion: null, modelConfig: null, date: "2026-01-02", verified: true, vendorReported: false, scale: "unit", provenance: "measured" }
  ] }];
  assert.deepEqual(hydrateRoutingRegistry(structuredClone(legacy)).getEvidence(ID), legacy[0].evidence);
  // A document through the real reader, too: an older build's rows (no evaluation) are accepted as fresh.
  const home = await scratch(t);
  await writeRoutingInputCache(home, "/project/legacy", { ...envelope(legacy), registry: legacy });
  const read = await readLocalBootstrapEvidence({ homeDir: home, projectRoot: "/project/legacy", now: NOW });
  assert.equal(read.evidence.state, "fresh");
  assert.deepEqual(read.intelligence.registry.getEvidence(ID), legacy[0].evidence);
  for (const evaluationKey of ["an-older-key-format", "evaluation-key/v1:[]", 5, {}]) {
    const other = structuredClone(legacy);
    other[0].evidence[0].evaluation = { ...full(), evaluationKey };
    const rehydrated = hydrateRoutingRegistry(other);
    assert.equal(rehydrated.getEvidence(ID)[0].evaluation.evaluationKey, null, JSON.stringify(evaluationKey));
    assert.equal(rehydrated.getEvidence(ID)[0].evaluation.publisher, "Lab One");
  }
});

// ---------------------------------------------------------------- 11. ingestion: only facts the source carries

const rowsOf = registry => registry.listIdentities().flatMap(identity => registry.getEvidence(identity.id).map(row => ({ identity, row })));
const NO_CONFIGURATION = { effortOriginal: null, effort: null, harness: null };
const EPOCH = new Date(0).toISOString();

test("official snapshot rows declare only what the snapshot states: publisher, benchmark and methodology, and no date", () => {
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
    // The hand-curated `published` is not an attested timestamp (the Fable page does not state 2026-09-03), so no date is declared;
    // the legacy row `date` keeps its exact value.
    assert.deepEqual(evaluation.dates, { evaluated: null, published: null, retrieved: null });
    assert.equal(row.date, snapshot.published);
    assert.deepEqual(evaluation.configuration, NO_CONFIGURATION, "the caveat is free text: no effort or harness is guessed from it");
    for (const field of ["modelMaker", "accessProvider", "benchmarkCreator", "evaluator", "relationship", "status", "evaluationKey"]) assert.equal(evaluation[field], null, field);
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
    // `date` field and no evaluated date is claimed. `retrieved` is Kairo's own record of when the leaderboard was read.
    assert.deepEqual(evaluation.dates, { evaluated: null, published: null, retrieved: snapshot.retrieved });
    for (const field of ["modelMaker", "accessProvider", "benchmarkCreator", "evaluator", "relationship", "status", "evaluationKey"]) assert.equal(evaluation[field], null, field);
    assert.equal(row.date, score.date, "the existing date field keeps its meaning");
    assert.equal(row.verified, true);
    assert.equal(row.modelConfig, `${score.agent}, effort ${score.effort}. ${snapshot.caveat}`);
  }
});

// Artificial Analysis publishes one row per effort variant; its own name or slug states the variant of the row it measured.
const AA = [
  { slug: "gpt-6-astra", name: "GPT-6 Astra", creatorName: "OpenAI", intelligenceIndex: 52.8, gpqa: 0.9, priceInputPerMTok: 10, endToEndSeconds: 30 },
  { slug: "gpt-6-astra-low", name: "GPT-6 Astra (Low)", creatorName: "Sibling Creator", endToEndSeconds: 8 },
  { slug: "gpt-6-astra-medium", name: "GPT-6 Astra (Medium)", creatorName: null, endToEndSeconds: 15 },
  { slug: "claude-opus-5-5", name: "Claude Opus 5.5 (Max, Default Fallback)", creatorName: "Anthropic", intelligenceIndex: 60, endToEndSeconds: 700 },
  { slug: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5", creatorName: "Anthropic", intelligenceIndex: 55 },
  { slug: "reasoner-x", name: "Reasoner X (Non-reasoning, High)", intelligenceIndex: 40 }
];
const AA_CATALOGS = [{ adapterId: "codex", models: [{ id: "gpt-6-astra" }] }, { adapterId: "claude", models: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5-medium" }] },
  { adapterId: "other", models: [{ id: "reasoner-x" }] }];
const FETCHED = { fetchedAt: "2026-12-01T00:00:00.000Z" };
const aaRows = (options, catalogs = AA_CATALOGS, models = AA) => {
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, catalogs, models, options);
  return rowsOf(registry);
};

test("Artificial Analysis rows declare the creator and the effort label their own row publishes, the fetch time, and nothing else", () => {
  const rows = aaRows(FETCHED);
  assert.ok(rows.length >= 9);
  for (const { row } of rows) {
    assert.equal(row.source, "artificial-analysis-free");
    const { evaluation } = row;
    assert.equal(evaluation.publisher, "artificial-analysis-free");
    assert.deepEqual(evaluation.dates, { evaluated: null, published: null, retrieved: "2026-12-01T00:00:00.000Z" });
    assert.deepEqual(evaluation.benchmark, { id: null, version: null, subset: null });
    for (const field of ["accessProvider", "benchmarkCreator", "evaluator", "relationship", "status", "evaluationKey"]) assert.equal(evaluation[field], null, field);
    assert.equal(evaluation.configuration.harness, null);
  }
  const of = (modelId, metric, modelConfig = null) => rows.filter(({ identity, row }) => identity.modelId === modelId && row.metric === metric && row.modelConfig === modelConfig).map(({ row }) => row.evaluation);
  // A bare slug and a name with no stated label: both stay null.
  assert.deepEqual(of("gpt-6-astra", "intelligenceIndex")[0].configuration, NO_CONFIGURATION);
  assert.equal(of("gpt-6-astra", "intelligenceIndex")[0].modelMaker, "OpenAI");
  // The effort-variant sibling row: the label as AA published it in the name, its class, and the maker of that row itself.
  const low = of("gpt-6-astra", "endToEndSeconds", "effort-variant:low");
  assert.equal(low.length, 1);
  assert.deepEqual(low[0].configuration, { effortOriginal: "Low", effort: "low", harness: null });
  assert.equal(low[0].modelMaker, "Sibling Creator", "the maker comes from the measurement row, not from the matched base row");
  const medium = of("gpt-6-astra", "endToEndSeconds", "effort-variant:medium");
  assert.deepEqual(medium[0].configuration, { effortOriginal: "Medium", effort: "medium", harness: null });
  assert.equal(medium[0].modelMaker, null, "a sibling that publishes no creator keeps null and never borrows the base row's");
  // The base row states its own variant in its name or in its slug.
  assert.deepEqual(of("claude-opus-5-5", "intelligenceIndex")[0].configuration, { effortOriginal: "Max", effort: "max", harness: null });
  assert.deepEqual(of("claude-sonnet-5-5-medium", "intelligenceIndex")[0].configuration, { effortOriginal: "medium", effort: "medium", harness: null });
  assert.equal(of("claude-opus-5-5", "intelligenceIndex")[0].modelMaker, "Anthropic");
  const compound = aaRows(FETCHED, [{ adapterId: "other", models: [{ id: "reasoner-x" }] }]);
  assert.deepEqual(compound[0].row.evaluation.configuration, { effortOriginal: "Non-reasoning, High", effort: "non-reasoning+high", harness: null });
  // The legacy fields keep their values.
  assert.equal(rows.find(({ row }) => row.modelConfig === "effort-variant:low").row.value, 8);
});

test("Artificial Analysis dates.retrieved is set only from a fetch time the caller really supplied; the legacy row date keeps its value", () => {
  const dateOf = rows => [...new Set(rows.map(({ row }) => row.date))];
  // Supplied: both fields carry it.
  const supplied = aaRows({ fetchedAt: "2026-12-01T00:00:00.000Z" });
  assert.deepEqual(supplied.map(({ row }) => row.evaluation.dates.retrieved), supplied.map(() => "2026-12-01T00:00:00.000Z"));
  assert.deepEqual(dateOf(supplied), ["2026-12-01T00:00:00.000Z"]);
  // No fetch time supplied: the default `now` is applied to the legacy date and is not an attested read.
  for (const options of [undefined, {}, { fetchedAt: undefined }]) {
    const before = Date.now();
    const rows = aaRows(options);
    assert.ok(rows.length > 0);
    for (const { row } of rows) {
      assert.equal(row.evaluation.dates.retrieved, null, "the default now is not an attested read");
      assert.ok(Date.parse(row.date) >= before - 5 && Date.parse(row.date) <= Date.now() + 5, "the legacy date still takes the default");
    }
  }
  // The epoch placeholder of default-evidence.js (an undated cache) is unknown, and the legacy date keeps the placeholder as before.
  for (const fetchedAt of [EPOCH, "1970-01-01", "1970-01-01T00:00:00+00:00"]) {
    const rows = aaRows({ fetchedAt });
    for (const { row } of rows) { assert.equal(row.evaluation.dates.retrieved, null, fetchedAt); assert.equal(row.date, fetchedAt); }
  }
  for (const fetchedAt of ["not a date", "", null, 5]) {
    for (const { row } of aaRows({ fetchedAt })) { assert.equal(row.evaluation.dates.retrieved, null, String(fetchedAt)); assert.equal(row.date, fetchedAt); }
  }
  // The real caller: an undated AA cache reaches the ingester with the epoch placeholder and leaves retrieved null.
  const catalogs = [{ adapterId: "codex", models: [{ id: "gpt-6-astra" }] }];
  const undated = buildDefaultEvidenceRegistry({ catalogs, aaModels: AA, aaFetchedAt: null });
  const undatedRows = rowsOf(undated).filter(({ row }) => row.source === "artificial-analysis-free");
  assert.ok(undatedRows.length > 0);
  for (const { row } of undatedRows) { assert.equal(row.date, EPOCH); assert.equal(row.evaluation.dates.retrieved, null); }
  const dated = rowsOf(buildDefaultEvidenceRegistry({ catalogs, aaModels: AA, aaFetchedAt: "2026-12-01T00:00:00.000Z" })).filter(({ row }) => row.source === "artificial-analysis-free");
  assert.ok(dated.length > 0);
  for (const { row } of dated) assert.equal(row.evaluation.dates.retrieved, "2026-12-01T00:00:00.000Z");
});

const OPENROUTER = [
  { source: "openrouter", model_permaslug: "openai/gpt-6.1-sol-20260929", benchmark_type: "gpqa_diamond", accuracy: 0.79, accuracy_stddev: 0.02, total_tasks: 100, last_run_timestamp: "2026-10-01T00:00:00Z" },
  { source: "design-arena", model_permaslug: "openai/gpt-6.1-sol-20260929", arena: "models", category: "codecategories", elo: 1234, win_rate: 56.8 },
  { source: "artificial-analysis", model_permaslug: "openai/gpt-6.1-sol-20260929", display_name: "GPT 6.1 Sol", coding_index: 68, agentic_index: 74 }
];
const OR_CATALOGS = [{ adapterId: "codex", models: [{ id: "gpt-6.1-sol" }] }];
const openRouterRows = options => {
  const registry = createCapabilityRegistry();
  ingestOpenRouterBenchmarksEvidence(registry, OR_CATALOGS, OPENROUTER, options);
  return rowsOf(registry);
};

test("OpenRouter rows name the relay as publisher and an evaluator only for the rows OpenRouter itself runs", () => {
  const rows = openRouterRows({ fetchedAt: "2026-12-02T00:00:00.000Z" });
  assert.deepEqual(rows.map(({ row }) => row.source).sort(), ["openrouter-benchmarks:artificial-analysis", "openrouter-benchmarks:artificial-analysis", "openrouter-benchmarks:design-arena", "openrouter-benchmarks:openrouter"]);
  for (const { row } of rows) {
    const origin = row.source.split(":")[1];
    const { evaluation } = row;
    assert.equal(evaluation.publisher, "openrouter-benchmarks");
    // `source` is an aggregation origin, not a statement of who ran the evaluation: only OpenRouter's own rows ("run by OpenRouter") name one.
    assert.equal(evaluation.evaluator, origin === "openrouter" ? "openrouter" : null, row.source);
    assert.deepEqual(evaluation.configuration, NO_CONFIGURATION);
    // last_run_timestamp is not documented as the evaluated date of the value: it stays in the row's `date`.
    assert.deepEqual(evaluation.dates, { evaluated: null, published: null, retrieved: "2026-12-02T00:00:00.000Z" });
    for (const field of ["modelMaker", "accessProvider", "benchmarkCreator", "relationship", "status", "evaluationKey"]) assert.equal(evaluation[field], null, field);
    assert.deepEqual(evaluation.benchmark, { id: origin === "openrouter" ? "gpqa_diamond" : null, version: null, subset: null });
  }
  assert.equal(rows.find(({ row }) => row.source === "openrouter-benchmarks:openrouter").row.date, "2026-10-01T00:00:00Z");
});

test("OpenRouter dates.retrieved is set only from a fetch time the caller supplied; an absent, epoch or malformed one leaves it null", () => {
  for (const options of [undefined, {}, { fetchedAt: null }, { fetchedAt: EPOCH }, { fetchedAt: "1970-01-01" }, { fetchedAt: "garbage" }]) {
    const rows = openRouterRows(options);
    assert.equal(rows.length, 4);
    for (const { row } of rows) assert.equal(row.evaluation.dates.retrieved, null, JSON.stringify(options));
  }
  for (const { row } of openRouterRows({ fetchedAt: EPOCH })) {
    assert.equal(row.date, row.source.endsWith(":openrouter") ? "2026-10-01T00:00:00Z" : EPOCH, "the legacy date keeps its value");
  }
});

test("every wired ingestion path attaches an evaluation object to every row it produces, and none of them has a key", () => {
  const registries = {
    official: createCapabilityRegistry(), independent: createCapabilityRegistry(), artificialAnalysis: createCapabilityRegistry(), openRouter: createCapabilityRegistry()
  };
  ingestOfficialSnapshotEvidence(registries.official);
  ingestIndependentBenchmarkEvidence(registries.independent);
  ingestArtificialAnalysisEvidence(registries.artificialAnalysis, AA_CATALOGS, AA, { fetchedAt: "2026-12-01T00:00:00.000Z" });
  ingestOpenRouterBenchmarksEvidence(registries.openRouter, OR_CATALOGS, OPENROUTER, { fetchedAt: "2026-12-02T00:00:00.000Z" });
  for (const [path, registry] of Object.entries(registries)) {
    const rows = rowsOf(registry);
    assert.ok(rows.length > 0, `${path} produced rows`);
    const bare = rows.filter(({ row }) => !row.evaluation || typeof row.evaluation !== "object");
    assert.deepEqual(bare.map(({ identity, row }) => `${identity.id}/${row.metric}`), [], `${path}: every row carries an evaluation object`);
    assert.deepEqual(rows.filter(({ row }) => row.evaluation.evaluationKey !== null).length, 0, `${path}: M1 derives no key`);
  }
});

test("an Artificial Analysis cost row takes the display label as effortOriginal, not the slug, and keeps the class classifyEffortVariant gives", () => {
  const models = [
    { slug: "gpt-6-astra-low", name: "GPT-6 Astra (Low)", creatorName: "OpenAI", costPerTask: 0.5, costPerTaskVariant: "gpt-6-astra-low", intelligenceIndex: 40 },
    { slug: "reasoner-y", name: "Reasoner Y (Non-reasoning,  High)", costPerTask: 1, costPerTaskVariant: "reasoner-y", intelligenceIndex: 10 }
  ];
  const rows = aaRows(FETCHED, [{ adapterId: "codex", models: [{ id: "gpt-6-astra-low" }] }, { adapterId: "other", models: [{ id: "reasoner-y" }] }], models);
  const configurationOf = (modelId, metric) => rows.find(({ identity, row }) => identity.modelId === modelId && row.metric === metric).row.evaluation.configuration;
  for (const metric of ["costPerTask", "intelligenceIndex"]) {
    assert.deepEqual(configurationOf("gpt-6-astra-low", metric), { effortOriginal: "Low", effort: "low", harness: null }, metric);
    assert.deepEqual(configurationOf("reasoner-y", metric), { effortOriginal: "Non-reasoning,  High", effort: "non-reasoning+high", harness: null }, metric);
  }
  assert.equal(rows.find(({ row }) => row.metric === "costPerTask" && row.value === 0.5).row.modelConfig, "gpt-6-astra-low", "the legacy modelConfig keeps its value");
});

// R2: the service's own call. Registry capture rides on the OpenRouter ingestion hook, which receives the same registry right after Artificial Analysis.
const serviceRegistry = async (aa) => {
  let captured = null;
  const service = createConversationService({
    homeDir: await mkdtemp(join(tmpdir(), "kairo-m1-service-")), env: {}, resolveRoot: async () => "/repo", enableProviderProbes: true,
    listPlans: async () => [], listRunRecords: async () => [], recoverRuns: async () => {}, readProjectStrategy: async () => null, readTeamReform: async () => null,
    inspectExecutionAdapters: () => [], inspectEngramIntegration: () => ({ status: "unconfigured" }),
    readCodexUsage: async () => null, readClaudeUsage: async () => null, readOpenCodeUsage: async () => null,
    appendUsageSamples: async () => {}, readAgentSessionTelemetry: async () => ({ records: [] }),
    readCodexModels: async () => ({ models: [{ id: "gpt-6-astra" }] }), readClaudeModels: () => ({ models: [] }),
    readOpenCodeModels: async () => ({ models: [] }), readCursorModels: async () => ({ models: [] }),
    readClaudeEntitlementCache: async () => null, verifyClaudeSubscriptionAuth: async () => null,
    readArtificialAnalysisModels: async () => ({ status: "ok", source: "fixture", age: null, models: AA, ...aa }),
    readHuggingFaceLeaderboard: async () => ({ entries: [] }),
    readOpenRouterBenchmarks: async () => ({ rows: [{ source: "openrouter", model_permaslug: "openai/gpt-6", benchmark_type: "gpqa_diamond", accuracy: 0.9 }], fetchedAt: "2026-11-14T00:00:00.000Z" }),
    ingestOpenRouterBenchmarksEvidence: registry => { captured = registry; }
  });
  await service.snapshot({ cwd: "/repo" });
  return captured;
};

test("the service passes the legacy fallback as the row date and no retrieved date when Artificial Analysis states no fetch time", async () => {
  const before = Date.now();
  const registry = await serviceRegistry({ fetchedAt: undefined });
  const rows = rowsOf(registry).filter(({ row }) => row.source === "artificial-analysis-free");
  assert.ok(rows.length > 0, "the service ingested Artificial Analysis rows");
  for (const { row } of rows) {
    assert.equal(row.evaluation.dates.retrieved, null, "a synthetic now is not an attested read");
    assert.ok(Date.parse(row.date) >= before - 5 && Date.parse(row.date) <= Date.now() + 5, "the legacy date still takes the fallback now");
  }
  const dated = await serviceRegistry({ fetchedAt: "2026-12-03T00:00:00.000Z" });
  const datedRows = rowsOf(dated).filter(({ row }) => row.source === "artificial-analysis-free");
  assert.ok(datedRows.length > 0);
  for (const { row } of datedRows) { assert.equal(row.date, "2026-12-03T00:00:00.000Z"); assert.equal(row.evaluation.dates.retrieved, "2026-12-03T00:00:00.000Z"); }
});

test("ingestArtificialAnalysisEvidence takes the attested read time separately from the legacy fallback", () => {
  // The exact arguments the service passes when aa.fetchedAt is missing.
  const missing = undefined;
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, AA_CATALOGS, AA, { fetchedAt: missing ?? "2026-12-04T00:00:00.000Z", retrievedAt: missing ?? null });
  for (const { row } of rowsOf(registry)) { assert.equal(row.date, "2026-12-04T00:00:00.000Z"); assert.equal(row.evaluation.dates.retrieved, null); }
  const real = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(real, AA_CATALOGS, AA, { fetchedAt: "2026-12-05T00:00:00.000Z", retrievedAt: "2026-12-05T00:00:00.000Z" });
  for (const { row } of rowsOf(real)) { assert.equal(row.date, "2026-12-05T00:00:00.000Z"); assert.equal(row.evaluation.dates.retrieved, "2026-12-05T00:00:00.000Z"); }
  // An explicit attested time wins over the legacy one, and an epoch or malformed one is unknown; absent, the legacy rule applies.
  const split = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(split, AA_CATALOGS, AA, { fetchedAt: "2026-12-06T00:00:00.000Z", retrievedAt: "2026-12-01T00:00:00.000Z" });
  for (const { row } of rowsOf(split)) { assert.equal(row.date, "2026-12-06T00:00:00.000Z"); assert.equal(row.evaluation.dates.retrieved, "2026-12-01T00:00:00.000Z"); }
  for (const retrievedAt of [EPOCH, "garbage", 5, null]) {
    const other = createCapabilityRegistry();
    ingestArtificialAnalysisEvidence(other, AA_CATALOGS, AA, { fetchedAt: "2026-12-06T00:00:00.000Z", retrievedAt });
    for (const { row } of rowsOf(other)) assert.equal(row.evaluation.dates.retrieved, null, String(retrievedAt));
  }
  const legacy = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(legacy, AA_CATALOGS, AA, { fetchedAt: "2026-12-06T00:00:00.000Z" });
  for (const { row } of rowsOf(legacy)) assert.equal(row.evaluation.dates.retrieved, "2026-12-06T00:00:00.000Z");
});

test("ingestion stays lenient: a malformed optional source value becomes null and never drops a score or throws", () => {
  const official = { source: "test-vendor", url: "https://\\example.com", published: "2026-13-45", benchmark: "terminal-bench", benchmarkVersion: "4.0", caveat: "vendor table",
    scores: [{ adapterId: "claude", modelId: "claude-sonnet-5-5", value: 50 }] };
  const registry = createCapabilityRegistry();
  assert.doesNotThrow(() => ingestOfficialSnapshotEvidence(registry, [official]));
  const [official1] = registry.getEvidence("claude:claude-sonnet-5-5", "terminal-bench");
  assert.equal(official1.value, 50);
  assert.equal(official1.date, "2026-13-45", "the legacy date keeps its value");
  assert.deepEqual(official1.evaluation.methodology, { url: null, note: "vendor table", margin: null });
  const independent = { source: "test-board", url: "https://example.com/board", retrieved: "2026-02-31", benchmark: "terminal-bench", benchmarkVersion: "4.1", caveat: "board",
    scores: [{ adapterId: "claude", modelId: "claude-sonnet-5-5", value: 61, margin: "wide", agent: "Agent", effort: "thinking budget 32k", date: "2026-10-01" }] };
  const lenient = createCapabilityRegistry();
  assert.doesNotThrow(() => ingestIndependentBenchmarkEvidence(lenient, [independent]));
  const [row] = lenient.getEvidence("claude:claude-sonnet-5-5", "terminal-bench");
  assert.equal(row.value, 61);
  assert.equal(row.date, "2026-10-01");
  assert.deepEqual(row.evaluation.configuration, { effortOriginal: "thinking budget 32k", effort: null, harness: "Agent" });
  assert.equal(row.evaluation.methodology.margin, null);
  assert.equal(row.evaluation.dates.retrieved, null, "a retrieved date that is not a real day is unknown");
});

test("describeEffortVariant keeps the written case of a slug label when lowercasing changes the text length", () => {
  const described = input => effortVariant.describeEffortVariant(input);
  // U+0130 (capital I with dot) lowercases to two characters, so the lowercase text is longer than the text as written.
  assert.notEqual("İ-LOW".toLowerCase().length, "İ-LOW".length);
  assert.deepEqual(described({ slug: "İ-LOW" }), { variantClass: "low", label: "LOW" });
  assert.deepEqual(described({ slug: "İ-Non-Reasoning-HIGH-Effort" }), { variantClass: "non-reasoning+high", label: "Non-Reasoning-HIGH-Effort" });
  assert.deepEqual(described({ slug: "  İ-Non-Reasoning  " }), { variantClass: "non-reasoning", label: "Non-Reasoning" });
  assert.deepEqual(described({ variant: "İ-MeDiUm" }), { variantClass: "medium", label: "MeDiUm" });
  assert.deepEqual(described({ slug: "İ-THINKING" }), { variantClass: "reasoning", label: "THINKING" });
  for (const input of [{ slug: "İ-LOW" }, { slug: "İ-Non-Reasoning-HIGH-Effort" }, { slug: "  İ-Non-Reasoning  " }, { variant: "İ-MeDiUm" }, { slug: "İ-THINKING" }]) {
    assert.equal(described(input).variantClass, effortVariant.classifyEffortVariant(input), JSON.stringify(input));
  }
});

test("a URL with any whitespace anywhere is rejected, including the no-break and other Unicode spaces", () => {
  const registry = registryWith(ID);
  for (const space of [" ", " ", "　", "﻿"]) {
    for (const url of [`https://example.com/a${space}b`, `https://exa${space}mple.com`, `https://example.com${space}`, `${space}https://example.com`, `https://example.com/?q=${space}`]) {
      assert.equal(provenance.isEvaluationUrl(url), false, JSON.stringify(url));
      assert.throws(() => registry.addEvidence(ID, base({ evaluation: { methodology: { url } } })), /methodology\.url/, JSON.stringify(url));
    }
  }
  for (const url of ["https://example.com/a%20b", "https://example.com/a%C2%A0b", "https://example.com/path?q=a%20b#c%20d"]) assert.equal(provenance.isEvaluationUrl(url), true, url);
  registry.addEvidence(ID, base({ evaluation: { methodology: { url: "https://example.com/a%20b" } } }));
  assert.equal(registry.getEvidence(ID).length, 1);
  // Ingestion stays lenient: a bad source URL becomes null, the score is kept and nothing throws.
  const official = { source: "test-vendor", url: "https://example.com/a b", published: "2026-10-01", benchmark: "terminal-bench", benchmarkVersion: "4.0", caveat: "vendor table",
    scores: [{ adapterId: "claude", modelId: "claude-sonnet-5-5", value: 50 }] };
  const lenient = createCapabilityRegistry();
  assert.doesNotThrow(() => ingestOfficialSnapshotEvidence(lenient, [official]));
  const [row] = lenient.getEvidence("claude:claude-sonnet-5-5", "terminal-bench");
  assert.equal(row.value, 50);
  assert.equal(row.evaluation.methodology.url, null);
});

test("ingestOpenRouterBenchmarksEvidence with fetchedAt only behaves exactly as before, and a stated retrievedAt alone decides retrieved", () => {
  const catalogs = [{ adapterId: "codex", models: [{ id: "model-one" }] }];
  const rows = [{ model_permaslug: "model-one", source: "openrouter", benchmark_type: "gpqa_diamond", accuracy: 0.5 }];
  const retrievedOf = options => {
    const registry = createCapabilityRegistry();
    ingestOpenRouterBenchmarksEvidence(registry, catalogs, rows, options);
    const [row] = registry.getEvidence("codex:model-one");
    return { date: row.date, retrieved: row.evaluation.dates.retrieved };
  };
  assert.deepEqual(retrievedOf({ fetchedAt: "2026-11-14T10:00:00.000Z" }), { date: "2026-11-14T10:00:00.000Z", retrieved: "2026-11-14T10:00:00.000Z" });
  assert.deepEqual(retrievedOf({}), { date: null, retrieved: null });
  assert.deepEqual(retrievedOf(), { date: null, retrieved: null });
  assert.deepEqual(retrievedOf({ fetchedAt: "1970-01-01T00:00:00.000Z" }), { date: "1970-01-01T00:00:00.000Z", retrieved: null });
  assert.deepEqual(retrievedOf({ fetchedAt: "2026-12-01T00:00:00.000Z", retrievedAt: undefined }), { date: "2026-12-01T00:00:00.000Z", retrieved: "2026-12-01T00:00:00.000Z" });
  assert.deepEqual(retrievedOf({ fetchedAt: "2026-12-01T00:00:00.000Z", retrievedAt: "2026-11-20T08:00:00.000Z" }), { date: "2026-12-01T00:00:00.000Z", retrieved: "2026-11-20T08:00:00.000Z" });
  assert.deepEqual(retrievedOf({ fetchedAt: "2026-12-01T00:00:00.000Z", retrievedAt: null }), { date: "2026-12-01T00:00:00.000Z", retrieved: null });
  assert.deepEqual(retrievedOf({ fetchedAt: "2026-12-01T00:00:00.000Z", retrievedAt: "not a date" }), { date: "2026-12-01T00:00:00.000Z", retrieved: null });
});
