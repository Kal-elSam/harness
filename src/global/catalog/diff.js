// Diff between catalog snapshots, keyed by canonical model id.
//
// `history` is the list of PRIOR snapshots, newest first (history[0] is the
// previous one); the snapshot being diffed is not part of it. A failed fetch
// never produces a snapshot, so no diff can be derived from a failure.
import { resolveLineage } from "../intelligence/model-candidate-catalog.js";
import { EXISTENCE, HINT_CLASS } from "./contract.js";
import { classifyHints } from "./hint-policy.js";

// An id leaves the catalog only after this many consecutive successful
// snapshots of the same source lack it (the current one counts).
export const REMOVAL_CONSECUTIVE_MISSES = 2;

const byId = (snapshot) => new Map((snapshot?.models ?? []).map((model) => [model.id, model]));
const sameList = (a, b) => a.length === b.length && a.every((item, index) => item === b[index]);

function lineageOf(entry) {
  const resolved = resolveLineage(entry.id);
  if (resolved) return resolved;
  if (entry.family && entry.generation != null) return { lineageKey: entry.family, generation: entry.generation };
  return null;
}

// Only `current` hints count as a generation signal. A legacy hint is older than
// a documented generation by definition, and an uncertain (malformed) hint says
// nothing: neither may move the reference generation. Classes are recomputed so
// snapshots written before `hintClass` existed behave the same.
function generationSignals(models) {
  const classes = classifyHints(models);
  return models.filter((model) => model.existence !== EXISTENCE.HINT || classes.get(model.id) === HINT_CLASS.CURRENT);
}

function maxGenerations(models) {
  const max = new Map();
  for (const model of generationSignals(models)) {
    const lineage = lineageOf(model);
    if (!lineage) continue;
    if (!max.has(lineage.lineageKey) || lineage.generation > max.get(lineage.lineageKey)) max.set(lineage.lineageKey, lineage.generation);
  }
  return max;
}

export function coverageOf(snapshot) {
  const counts = { total: 0, hint: 0, documented: 0, observed: 0 };
  for (const model of snapshot?.models ?? []) {
    counts.total += 1;
    counts[model.existence] += 1;
  }
  return counts;
}

/**
 * @param {object} current snapshot just built
 * @param {Array<object>} history prior snapshots, newest first
 */
export function diffSnapshots(current, history = []) {
  const sameSource = history.filter((snapshot) => snapshot?.sourceId === current.sourceId);
  const previous = history[0] ?? null;
  const diff = {
    initial: previous === null,
    fromDigest: previous?.digest ?? null,
    toDigest: current.digest,
    added: [], removed: [], accessChanged: [], aliasChanged: [], newerGenerationDetected: [], coverageChanged: null
  };
  const now = byId(current);
  if (!previous) {
    diff.added = [...now.keys()];
    return diff;
  }
  const before = byId(previous);
  // One earlier miss followed by a return is not a new id.
  const beforeThat = byId(history[1] ?? null);
  for (const id of now.keys()) {
    if (!before.has(id) && !beforeThat.has(id)) diff.added.push(id);
  }

  // Removal: lacks in this snapshot and the previous same-source one, present before that.
  const prevSame = byId(sameSource[0] ?? null);
  const priorSame = byId(sameSource[1] ?? null);
  if (sameSource.length >= REMOVAL_CONSECUTIVE_MISSES) {
    for (const [id, model] of priorSame) {
      if (now.has(id) || prevSame.has(id)) continue;
      // A hint source vanishing is silent: only documented/observed ids are removed.
      if (model.existence === EXISTENCE.HINT) continue;
      diff.removed.push(id);
    }
  }

  for (const [id, model] of now) {
    const old = before.get(id);
    if (!old) continue;
    if (old.access !== model.access) diff.accessChanged.push({ id, from: old.access, to: model.access });
    if (!sameList(old.aliases, model.aliases)) {
      diff.aliasChanged.push({
        id,
        added: model.aliases.filter((alias) => !old.aliases.includes(alias)),
        removed: old.aliases.filter((alias) => !model.aliases.includes(alias))
      });
    }
  }

  const maxBefore = maxGenerations(previous.models);
  const signalsNow = generationSignals(current.models);
  const maxNow = maxGenerations(current.models);
  for (const [lineageKey, to] of [...maxNow].sort((a, b) => a[0].localeCompare(b[0]))) {
    const from = maxBefore.get(lineageKey);
    if (from == null || to <= from) continue;
    const ids = signalsNow.filter((model) => {
      const lineage = lineageOf(model);
      return lineage?.lineageKey === lineageKey && lineage.generation === to;
    }).map((model) => model.id);
    diff.newerGenerationDetected.push({ lineageKey, from, to, ids });
  }

  const from = coverageOf(previous);
  const to = coverageOf(current);
  if (JSON.stringify(from) !== JSON.stringify(to)) diff.coverageChanged = { from, to };
  return diff;
}

/** True when there is something to re-evaluate. A baseline snapshot is not a change. */
export function hasChanges(diff) {
  if (!diff || diff.initial) return false;
  return Boolean(diff.added.length || diff.removed.length || diff.accessChanged.length
    || diff.aliasChanged.length || diff.newerGenerationDetected.length || diff.coverageChanged);
}
