# Official Team selection: current implementation, evidence and data (analysis for owner review)

Worktree `integration-mvp`, HEAD `3ceacf671` ("fix(team): stale official approval when declared model limits change (D-OD1)"). Written 2026-11-26. Read-only analysis: no code changed, no `claude` or `codex` command, no network, no inference, no agent launched.

## Owner request (verbatim)

> "Antes de autorizar las cuatro piezas propuestas, necesito revisar la implementación actual con evidencia directa del código. No implementar cambios todavía. Entrégame:
> 1. El código relevante de buildAiTeam y buildEfficientTeam, incluyendo sus funciones compartidas.
> 2. Las fórmulas, ponderaciones y umbrales actuales de selección para los nueve roles y el Master.
> 3. Una matriz de todos los modelos actuales de Claude y Codex, con sus esfuerzos disponibles, capacidades medidas, fuentes, puntuaciones y evidencia faltante.
> 4. El ranking completo de candidatos por rol para Performance y Efficiency, incluyendo por qué se selecciona o descarta cada modelo.
> 5. El mecanismo actual de selección de esfuerzos.
> 6. La telemetría disponible realmente: tokens, contexto, duración, cuota y consumo por modelo y rol. Diferenciar observaciones de estimaciones y precios de API.
> 7. Las restricciones del compositor y cómo interactúan entre sí.
> 8. El mecanismo de recomendación del Master para cada host.
> Incluye rutas de archivos, referencias a líneas y fragmentos relevantes de código. No quiero únicamente conclusiones o recomendaciones. Utiliza los datos existentes y los resultados del experimento que acabas de realizar. No repetir investigaciones, ejecutar inferencias, modificar código ni lanzar nuevos agentes innecesariamente."

## Sources and labels used in this report

| Label | Meaning |
|---|---|
| **Observed** | Read directly from a data file below (a value the code produced or a cached source holds). |
| **Code** | Read directly from source at HEAD `3ceacf671` (path:line, verbatim excerpt). |
| **Derived** | Computed by me from the code and the observed values (arithmetic only, no product code run). Each derivation is checked against an observed number when one exists. |
| **Audit** | External benchmark facts from the already verified audit summary in the delegation brief and spec L12. Not refetched. |
| **Not determined** | Cannot be established from the existing data. |

Data used (read only):

- `T1` = `/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/tmp.jIECfm236B` (today's experiment).
  - `T1/dump.json`: raw builder output, four teams: `perf` (buildAiTeam, standard list on, `alternatives: true`), `eff` (buildEfficientTeam, standard list on), `perfNoStd`, `effNoStd` (standard list off: `standardTeam: null`), plus `providerCapacity` (`{}`), `standardTeam`, `eligibility` (`{"claude":{"ok":true},"codex":{"ok":true}}`).
  - `T1/out-perf-claude.json`, `T1/out-perf-codex.json` (`team default --json`, buildAiTeam, host claude-code / codex), `T1/out-eff-claude.json`, `T1/out-eff-codex.json` (same, from the patched copy `T1/eff/`, buildEfficientTeam).
  - `T1/home/.harness/`: cache snapshot (`model-intelligence.json` AA 771 rows, `lmarena-leaderboard.json`, `codex-models-last-good.json`, `claude-entitlement.json`, `catalog/claude/published-docs.json`).
- `T2` = `/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/tmp.JQ5fLdWPWG/out2/` (the L12 live run; same composition as `T1`).
- `odd/tasks/official-team-readiness.md` L11 to L14 (`L12` at line 248).

The experiment patch (`T1/eff/src/global/team/default-team-bootstrap.js` against the worktree, `diff` output, verbatim):

```diff
0a1
> import { writeFileSync } from "node:fs";
2c3
< import { buildAiTeam } from "../intelligence/model-intelligence.js";
---
> import { buildAiTeam, buildEfficientTeam } from "../intelligence/model-intelligence.js";
154c155
<       ? buildAiTeam(candidates, eligibility, registry, capabilities, { roleCatalog: { registry: currentRegistry() }, providerCapacity, standardTeam, ...(teamProviders ? { teamProviders } : {}),
---
>       ? buildEfficientTeam(candidates, eligibility, registry, { roleCapabilities: capabilities, roleCatalog: { registry: currentRegistry() }, providerCapacity, standardTeam, ...(teamProviders ? { teamProviders } : {}),
156a158,164
>     if (process.env.KAIRO_EXP_DUMP && candidates.length) {
>       const opts = { roleCatalog: { registry: currentRegistry() }, providerCapacity, standardTeam, ...(teamProviders ? { teamProviders } : {}), ...(Array.isArray(generationInventory) ? { generationInventory } : {}) };
>       const perf = buildAiTeam(candidates, eligibility, registry, capabilities, { ...opts, alternatives: true });
>       const effNoStd = buildEfficientTeam(candidates, eligibility, registry, { roleCapabilities: capabilities, ...opts, standardTeam: null });
>       const perfNoStd = buildAiTeam(candidates, eligibility, registry, capabilities, { ...opts, standardTeam: null, alternatives: true });
>       writeFileSync(process.env.KAIRO_EXP_DUMP, JSON.stringify({ eff: built, perf, effNoStd, perfNoStd, providerCapacity, standardTeam, eligibility }, null, 1));
>     }
```

Which host environment produced `dump.json` is **not determined** from the files; the composition is host-independent in every observed output (the four `out-*.json` files have identical seats; L12 reports 0 seat differences between hosts).

---

## 1. Code of buildAiTeam and buildEfficientTeam, with their shared functions

### 1.1 Call path of `kairo team default`

`composeDefaultPreset` (`src/global/team/default-preset.js:633`) builds the candidate list and calls `buildDefaultTeamBootstrap` (`src/global/team/default-team-bootstrap.js:138`), which filters by billing and access and then calls the shared selector `buildAiTeam`. The Performance profile in this report is this path unchanged; the Efficiency profile is the same path with line 154 switched to `buildEfficientTeam` (patch above).

`src/global/team/default-team-bootstrap.js:142-156` (Code):

```js
    const candidates = models.filter(model => {
      // Billing (slice 1): a model billing does not admit (credit family, unrecognized line) is reported, never seated.
      const billing = catalogRowBillingGate(model);
      if (billing) { excluded.push({ provider: model.adapterId, modelId: model.modelId, reason: billing.code, billingState: billing.state, billingReason: billing.reason }); return false; }
      const verdict = routable(model);
      if (verdict !== true && verdict !== undefined) { excluded.push({ provider: model.adapterId, modelId: model.modelId, reason: typeof verdict === "string" ? verdict : "access_unverified_or_not_automatic" }); return false; }
      return true;
    });
    const capabilities = Object.fromEntries(roles.map(role => [role, currentRegistry()[role].capabilities]));
    // `standardTeam: null` (the default) turns the shipped standard list off: a catalog name is never a provisional seat, whatever the list says.
    // The account-scope default preset passes a list so that its seats can be shown as provisional; a seat the list fills is always withheld below.
    const built = candidates.length
      ? buildAiTeam(candidates, eligibility, registry, capabilities, { roleCatalog: { registry: currentRegistry() }, providerCapacity, standardTeam, ...(teamProviders ? { teamProviders } : {}),
        ...(Array.isArray(generationInventory) ? { generationInventory } : {}), ...(alternatives === true ? { alternatives: true } : {}) })
      : [];
```

Note (Code): the bootstrap does not pass `roleTelemetry`, `projectDemand`, `ownedEvidenceStore` or `capabilityFloor`. Superseded rows stay in `candidates`; the generation policy removes them per role inside the selector.

After the selector, a seat is withheld (provisional) by structured state, `default-team-bootstrap.js:169-171` (Code):

```js
    const withheldReason = entry => entry.standard ? "standard_list_without_aptitude" : entry.primary?.evidenceStatus === "unscored" ? "capability_unscored"
      : entry.decisionEvidence?.decisionType === "fallback" ? "below_role_floor"
      : verdicts.get(entry.role) && verdicts.get(entry.role).tier !== "recommended" ? "insufficient_evidence" : null;
```

### 1.2 `buildAiTeam` (Performance)

`src/global/intelligence/model-intelligence.js:3299-3372` (Code):

```js
export function buildAiTeam(models, eligibility = {}, registry = null, roleCapabilities = DEFAULT_ROLE_CAPABILITIES, options = {}) {
  return withCapScope(models, () => withRoleCatalog(options.roleCatalog, () => {
    const team = buildAiTeamImpl(models, eligibility, registry, roleCapabilities, options);
    if (options[COST_ONLY_EXPLANATION]) return team;
    const reference = buildAiTeamImpl(models, eligibility, registry, roleCapabilities, { ...options, [COST_ONLY_EXPLANATION]: true });
    return withStandardDiagnosis(withGenerationReasons(withStableSelectionReasons(team, reference, models)), team.standardDiagnosis, team.composition, team.generationExclusions);
  }));
}
function buildAiTeamImpl(models, eligibility, registry, roleCapabilities, options) {
  const { ownedEvidenceStore = null, accountKey = "default", allowSyntheticOwnedEvidence = false, providerCapacity = null, projectDemand = null, roleTelemetry = null } = options;
  const volumes = roleTelemetry?.volumes ?? null;
  const evidenceModels = options.evidenceModels ?? models;
  const standardTeam = resolveStandardTeamOption(options.standardTeam);
  models = models.filter(model => (options.teamProviders ?? TEAM_PROVIDERS).includes(model.adapterId));
  // Catalog-only competitors have no public evidence; partial AA rows may
  // lack composite indices while retaining real registry benchmarks.
  const aaModels = models.filter((model) => model.evidenceStatus !== "unscored");
  const effectiveRegistry = ensureRegistry(aaModels, registry);
  roleCapabilities = Object.fromEntries(normalizeBuilderRoles(Object.entries(roleCapabilities)
    .map(([role, capabilities]) => ({ role, capabilities })))
    .map(({ role, capabilities }) => [role, capabilities]));
  const evidenceCapabilities = roleCapabilities;
  roleCapabilities = poolAwareRoleCapabilities(effectiveRegistry, aaModels, roleCapabilities, eligibility, projectDemand);
  const { roleDefinitions, evaluationsByRole, optionalEvaluationsByRole, gapValueByRole, incompleteByRole, evidenceGapByRole } = buildAiTeamRoleDefinitions(effectiveRegistry, aaModels, roleCapabilities, { evidenceCapabilities, evidenceModels });
  const compatibilityCatalog = models;
  // Slice 10: the generation policy is built before the rankings, so a superseded row it excludes from a role never enters that role's candidates.
  const generationPolicy = buildGenerationPolicy({ options, models, registry, roleCapabilities, roles: roleDefinitions.map(definition => definition.role), eligibility, providerCapacity, compatibilityCatalog });
  const roleRankings = roleDefinitions.map(({ role, compute, better }) => {
    const excluded = generationExcludedFor(generationPolicy, role);
    // Slice 11: a role that declares a context minimum never takes a model below it (or with an unknown window).
    const compatible = model => isModelCompatibleWithRole(model, role, compatibilityCatalog) && !excluded.has(modelKey(model)) && meetsRoleContextMinimum(model, role);
    const owned = collectOwnedEvidenceCompetitors({
      models: models.filter(compatible), eligibility, store: ownedEvidenceStore, role, accountKey,
      allowSynthetic: allowSyntheticOwnedEvidence
    });
    if (owned.path === "owned") {
      return { role, compute, better, ranked: withMeasuredQuality(rankOwnedEvidenceQuality(owned.competitors), roleTelemetry, role, [], eligibility, roleDemandFloor(role, projectDemand)), usedProvisionalFallback: false, ownedPath: true };
    }
    // S18: a model that failed this role's own probe is discarded, not re-ranked on public scores.
    const roleModels = aaModels.filter(model => compatible(model) && !owned.failed.has(`${model.adapterId}::${model.modelId}`));
    const eligibleRanked = withMeasuredQuality(attachGapValues(rankEligible(roleModels, eligibility, compute, better), gapValueByRole[role], incompleteByRole[role]), roleTelemetry, role, models.filter(model => compatible(model) && !owned.failed.has(`${model.adapterId}::${model.modelId}`)), eligibility, roleDemandFloor(role, projectDemand));
    // Broad evidence wins at similar strength; clearly stronger thin evidence
    // still competes after the incomplete-evidence penalty.
    const { pool: ranked, usedProvisionalFallback } = preferComparableCandidates(eligibleRanked, evaluationsByRole[role], role, providerCapacity);
    return { role, compute, better, ranked, reviewerRanked: eligibleRanked, usedProvisionalFallback };
  });
  ...
  let rolePools = roleRankings.map(({ role, better, ranked, reviewerRanked, ownedPath }) => {
    const weighted = withQuotaCosts(ranked, providerCapacity, (model, key) => resolveMetric(effectiveRegistry, model, key), measuredRoleCosts(roleTelemetry, role));
    const demand = demandCandidates(weighted, role, roleDemandFloor(role, projectDemand, normalizeRoleCapabilities(roleCapabilities[role]).required));
    const tiedCosts = lowestCostCandidates(demand.pool).length === demand.pool.length;
    return { role, better, reviewerRanked: isIndependentReview(role) ? withQuotaCosts(reviewerRanked ?? ranked, providerCapacity, (model, key) => resolveMetric(effectiveRegistry, model, key), measuredRoleCosts(roleTelemetry, role)) : null, ...demand, pool: tiedCosts && !ownedPath ? capabilityPool(demand.pool, better, role) : demand.pool, fullRanked: weighted,
      evidenceGaps: ownedPath ? null : evidenceGapByRole[role] };
  });
  rolePools = restrictRoleBands(rolePools, roleRankings, options.roleBandPools, providerCapacity, effectiveRegistry, roleTelemetry);
  const makeSorter = (role, modelUsage, providerTechnicalUsage) => {
    const { better } = rolePools.find((r) => r.role === role);
    const roleEvaluations = evaluationsByRole[role];
    const roleOptionalEvaluations = optionalEvaluationsByRole[role];
    const getConfidenceRank = (model) => CONFIDENCE_RANK[roleEvaluations?.get(modelKey(model))?.confidence] ?? 0;
    const getOptionalFitRank = (model) => roleOptionalEvaluations?.get(modelKey(model))?.capabilityPercentile ?? 0;
    return partitionSorter((candidates) => sortByCapabilityPriority(candidates, better, modelUsage, providerTechnicalUsage, getConfidenceRank, getOptionalFitRank),
      generationPolicy ? dominatedKeysOf(generationPolicy.classification, role) : null);
  };
  const { results, standardDiagnosis, composition, substitutions } = assignCoordinatedTeam(rolePools, makeSorter, "capability", providerCapacity, projectDemand, volumes, options.strictModelCap === true, false, compatibilityCatalog, options.teamProviders ?? TEAM_PROVIDERS,
    standardContext(standardTeam, models, eligibility, null, generationExcludedAny(generationPolicy)), options[COST_ONLY_EXPLANATION] === true, compositionBudgetOf(options), options.builderReviewerFeasibility !== false);
```

(The lines elided with `...` are 3345-3353: the price-class filter `isModelCompatibleWithRole` applied again to `ranked`/`reviewerRanked`, and `ownedPathRoles`.) Lines 3376-3540 turn each `results[role]` into a team entry and its `reason` text (standard seat, `model_cap`, `reviewer_independence`, unavailable leader, leader or fallback); they do not change which model is seated.

### 1.3 `buildEfficientTeam` (Efficiency)

`src/global/intelligence/model-intelligence.js:4058-4065` and `4111-4161` (Code):

```js
export function buildEfficientTeam(models, eligibility = {}, registry = null, options = {}) {
  return withCapScope(models, () => withRoleCatalog(options.roleCatalog, () => {
    const team = buildEfficientTeamImpl(models, eligibility, registry, options);
    if (options[COST_ONLY_EXPLANATION]) return team;
    const reference = buildEfficientTeamImpl(models, eligibility, registry, { ...options, [COST_ONLY_EXPLANATION]: true });
    return withStandardDiagnosis(withGenerationReasons(withStableSelectionReasons(team, reference, models)), team.standardDiagnosis, team.composition, team.generationExclusions);
  }));
}
```

```js
  let rolePools = roleRankings.map(({ role, better, ranked, reviewerRanked, ownedPath }) => {
    const weighted = withQuotaCosts(ranked, providerCapacity, (model, key) => resolveMetric(effectiveRegistry, model, key), measuredRoleCosts(roleTelemetry, role));
    return {
      role, better,
      reviewerRanked: isIndependentReview(role) ? withQuotaCosts(reviewerRanked ?? ranked, providerCapacity, (model, key) => resolveMetric(effectiveRegistry, model, key), measuredRoleCosts(roleTelemetry, role)) : null,
      ...demandCandidates(weighted, role, capabilityFloor ?? roleDemandFloor(role, projectDemand, normalizeRoleCapabilities(roleCapabilities[role]).required)),
      leader: weighted[0] ?? null,
      ranked: weighted,
      evidenceGaps: ownedPath ? null : evidenceGapByRole[role]
    };
  });
  ...
    const { leader } = rolePools.find((r) => r.role === role);
    return partitionSorter((candidates) => sortByEfficiencyPriority(candidates, effectiveRegistry, providerCapacity, modelUsage, providerTechnicalUsage, leader, role), dominated);
  };
  const { results, standardDiagnosis, composition } = assignCoordinatedTeam(rolePools, makeSorter, "efficient", providerCapacity, projectDemand, volumes, options.strictModelCap === true, options.phaseProviders != null, compatibilityCatalog, options.teamProviders ?? TEAM_PROVIDERS,
    standardContext(standardTeam, models, eligibility, options.phaseProviders ?? null, generationExcludedAny(generationPolicy)), options[COST_ONLY_EXPLANATION] === true, compositionBudgetOf(options), options.builderReviewerFeasibility !== false);
```

The ranking part (`4066-4101`) is the same as `buildAiTeamImpl` except that it goes through `efficientPublicRoleRanking` (`3996-4001`), which calls the same `rankEligible`, `attachGapValues`, `withMeasuredQuality` and `preferComparableCandidates`.

The docstring of `buildEfficientTeam` (`4035-4057`) says: "the lowest quota-adjusted cost among eligible models clearing the absolute normalized role-demand floor (.60 demanding, .60 standard, .35 light ...)". The code uses `ROLE_DEMAND_FLOORS` (`role-demand.js:19`), where standard is `.55`, so the docstring's standard value is stale (Code).

### 1.4 What differs between the two builders (Code)

| Step | buildAiTeam | buildEfficientTeam | Where |
|---|---|---|---|
| Role ranking (gap value, penalty, generation, class, context) | same | same | `3326-3344` / `4086-4101` |
| Role pool when every cost ties | `capabilityPool` (near-equivalence band of the leader) | `demandCandidates` pool only | `3357-3358` / `4113-4120` |
| Tie-break sorter inside `assignOneRole` | `sortByCapabilityPriority` (value, confidence, optional fit, usage, provider, stable) | `sortByEfficiencyPriority` (Pareto balance score, then telemetry, price, latency for Test Runner, throughput, usage, quota, stable) | `3362-3370` / `4140-4159` |
| `mode` passed to `assignCoordinatedTeam` | `"capability"` (enables `findWiderAlternative` and `decisive-override`) | `"efficient"` (lone pool gets `only-adequate-floor`) | `987-1044` |
| Phase budgeting | never (`false`) | `options.phaseProviders != null` | `3371` / `4160` |
| Substitution check (`alternatives: true`) | attached | not supported (no `substitutions` field) | `3374` / none |
| Tier trade-off (`bestTradeoffCandidates` with role weights), floors, cap, independence, standard list, repairs, composition search | shared | shared | `assignCoordinatedTeamOnce` `1907-3019` |

Derived consequence, observed today: because the tier trade-off (`model-intelligence.js:2169-2236`, excerpt in 2.5) runs inside the shared `assignCoordinatedTeamOnce` for both modes and narrows each pool to the best-utility candidate before the mode-specific sorter is called, every evidence seat today reaches `assignOneRole` with one candidate. The four teams in `T1/dump.json` give the same nine seats for `perf` and `eff` (and for `perfNoStd` and `effNoStd`); `eff` Builder, Documenter and Test Repro Runner carry `reasonKind: "only-adequate-floor"` (lone pool in efficient mode), `perf` carries `null` (Observed).

### 1.5 Shared functions (list with locations)

| Function | File:line | Role in selection |
|---|---|---|
| `poolAwareRoleCapabilities` | `model-intelligence.js:432-450` | Turns sparse conditional required capabilities into optional ones |
| `buildAiTeamRoleDefinitions` | `model-intelligence.js:535-651` | Per role: percentile evaluation, gap value, S20 penalty, F5 imputation, evidence gaps |
| `computeRoleEvaluations`, `computeCapabilityPercentile`, `computeCapabilityGapValue`, `computeRoleGapValue`, `weightedAverage` | `capability-scoring.js:709, 474, 546, 605, 637` | Scoring engine |
| `rankEligible`, `rankBy`, `attachGapValues` | `model-intelligence.js:673-682, 743-751` | Ranking by percentile, gap value attached |
| `preferComparableCandidates` | `model-intelligence.js:690-710` | Comparable-before-provisional gate (non-light roles) |
| `withMeasuredQuality` | `model-intelligence.js:714-732` | Measured success rate replaces public fit (needs `roleTelemetry`) |
| `withQuotaCosts`, `lowestCostCandidates`, `bestTradeoffCandidates` | `model-cost.js:111-142, 145-152, 164-189` | Cost basis and capability/cost utility |
| `demandCandidates`, `roleDemandFloor`, `roleTradeoffWeights`, `nearEquivalenceBandFor`, `roleFitScore` | `role-demand.js:283-299, 32-34, 215-229, 258-260, 279-281` | Floors, weights, bands |
| `assignCoordinatedTeam`, `assignCoordinatedTeamOnce` | `model-intelligence.js:1896-1905, 1907-3019` | Coordinated assignment, standard list, cap, independence, repairs |
| `orderRolesForAssignment`, `reviewerFirstAmongEqualCriticality` | `model-intelligence.js:882-912` | Assignment order |
| `assignOneRole`, `findWiderAlternative`, `concentrationBlockCause` | `model-intelligence.js:987-1044, 931-938, 1052-1058` | Per-role choice under concentration |
| `reserveCandidates`, `rolePriceCandidates`, `demandingClassCandidates`, `independenceLadder`, `canFitCappedRoles`, `sharedBuilderProvider` | `model-intelligence.js:1183-1217, 1245-1255, 1274-1291, 1295-1307, 1311-1330, 1257-1272` | Quota reserve, price band, class guard, independence ladder, cap feasibility |
| `applyEvidenceGuard`, `repairEvidenceGaps`, `repairComposition`, `searchComposition`, `compositionBlockCause`, `compositionCriticality` | `model-intelligence.js:1442-1468, 2637-3018, 2829-3017, 1732-1867, 1707-1719, 1688-1697` | Post-pass repairs and composition search |
| `standardContext`, `standardCandidates` | `model-intelligence.js:1471-1478`, `standard-team.js:102-111` | Standard list fallback |
| `buildGenerationPolicy`, `generationExcludedFor` | `model-intelligence.js:1510-1552` | Superseded-row exclusion |
| `isModelCompatibleWithRole` / `modelRoleCompatibility` | `role-registry.js:532-550` | Role class (frontier, labor, cell lead) |

Key shared excerpts follow in sections 2 and 7.

---

## 2. Formulas, weights and thresholds for the nine roles and the Master

### 2.1 Role fit (gap value) and ranking value

The seat is decided on the **gap value** (a 0-1 magnitude), the order inside the role on the **percentile** value (`compute`). Both use the role's required capabilities only.

`capability-scoring.js:605-624` (role gap value) and `637-642` (weighted average with renormalized weights) (Code):

```js
export function computeRoleGapValue(registry, models, relevantCapabilities, weights = null) {
  const perCapability = relevantCapabilities.map((capability) => computeCapabilityGapValue(registry, models, capability));
  const result = new Map();
  for (const model of models) {
    const key = modelKey(model);
    if (weights) {
      const byCapability = {};
      relevantCapabilities.forEach((capability, i) => {
        const v = perCapability[i].get(key);
        if (v != null) byCapability[capability] = v;
      });
      const value = weightedAverage(byCapability, weights);
      if (value != null) result.set(key, value);
      continue;
    }
```

```js
export function weightedAverage(valuesByCapability, weights) {
  const applied = renormalizedWeights(Object.keys(valuesByCapability), weights);
  const keys = Object.keys(applied);
  if (!keys.length) return null;
  return keys.reduce((sum, key) => sum + applied[key] * valuesByCapability[key], 0);
}
```

Scale conversion, `capability-scoring.js:203-206` (a latency of 30 s scores 0.5, `LATENCY_HALF_SCORE_SECONDS = 30` at line 191):

```js
function convertByScale(scale, value, asMagnitude = false) {
  if (scale === "seconds") return asMagnitude ? 1 / (1 + Math.max(0, value) / LATENCY_HALF_SCORE_SECONDS) : value;
  return scale === "hundred" ? value / 100 : value;
}
```

Composite fallback, `capability-scoring.js:103-109` and `564-572` (Code): reasoning falls back to AA `intelligenceIndex`, coding to `codingIndex`, **only when no component benchmark has a value anywhere in the pool**:

```js
export const COMPOSITE_FALLBACKS = { reasoning: "intelligenceIndex", coding: "codingIndex" };
```

```js
  if (!anyComponentValue && COMPOSITE_FALLBACKS[capability]) {
    const fallbackIdentity = { metricAliases: [{ metric: COMPOSITE_FALLBACKS[capability], scale: "hundred" }] };
    for (const model of models) {
      if (perModel.get(modelKey(model)).length) continue;
```

S20 penalty and F5 imputation, `model-intelligence.js:580-618` (Code, abridged to the scoring lines):

```js
    const poolWideAbsent = (capability) => POOL_SOFT_SIGNALS.has(capability)
      && computeCapabilityGapValue(registry, models, capability).size === 0;
    for (const model of models) {
      const evaluation = evaluations.get(modelKey(model));
      if (!evaluation) continue;
      const missing = required.filter((capability) => evaluation.capabilities[capability] == null && !poolWideAbsent(capability));
      if (!missing.length) continue;
      const penalty = incompleteEvidencePenalty(missing.length, required.length);
      ...
        const base = !imputed ? gap : Math.min(gap, metricWeights ? weightedAverage(completed, metricWeights) : medianOf(Object.values(completed)));
        gapValueByRole[role].set(modelKey(model), base - penalty);
```

with `role-demand.js:310-313`:

```js
export const INCOMPLETE_EVIDENCE_PENALTY = .10;
export function incompleteEvidencePenalty(missingCount, requiredCount) {
  return requiredCount > 0 ? Math.round(INCOMPLETE_EVIDENCE_PENALTY * missingCount / requiredCount * 1e6) / 1e6 : 0;
}
```

`POOL_SOFT_SIGNALS = new Set(["agenticExecution"])` (`model-intelligence.js:453`): an `agenticExecution` absent from every model of the pool is not counted as missing and gets no penalty.

Formula (Derived from the excerpts): `gap(model, role) = Σ_c w'_c · v_c(model) − 0.10 · missing/required`, where `v_c` is the median (weighted, vendor rows weight 0.5) of the model's own normalized benchmark values for capability `c`, `w'` the role `metricWeights` renormalized over the capabilities the model has, and `missing` excludes pool-wide-absent `agenticExecution`. Check against observed Builder: Opus 5.5 `0.658 − 0.033333 = 0.624667` = `dump.json` perf Builder `gapValue 0.6246669999999999`, with `decisionEvidence.weights {"terminalExecution":1}` (Observed).

### 2.2 Floors, trade-off weights and bands

`role-demand.js:17-34` (Code):

```js
export const BUILDER_FIT_MARGIN = 0.05;

export const ROLE_DEMAND_FLOORS = Object.freeze({ demanding: .60, standard: .55, light: .35 });
function tierFloor(role) {
  if (isBuildRole(role)) return ROLE_DEMAND_FLOORS[ROLE_REGISTRY[role]?.tier ?? "standard"];
  const explicit = currentRegistry()[role]?.floor;
  return typeof explicit === "number" ? explicit : ROLE_DEMAND_FLOORS[roleTier(role)];
}
...
export function roleDemandFloor(role, projectDemand = null, requiredCapabilities = null) {
  return Math.round(((roleTier(role) === "demanding" && !isBuildRole(role) ? projectDemand?.floors?.[role] : null) ?? tierFloor(role)) * 1e6) / 1e6;
}
```

`role-demand.js:170-174` and `215-229` (Code):

```js
export const ROLE_TRADEOFF_WEIGHTS = Object.freeze({
  demanding: Object.freeze({ capability: .90, cost: .10 }),
  standard: Object.freeze({ capability: .50, cost: .50 }),
  light: Object.freeze({ capability: .10, cost: .90 })
});
```

```js
export function roleTradeoffWeights(role, projectDemand = null, pressure = 0, measuredVolumes = null) {
  const tier = roleTier(role);
  const base = ROLE_TRADEOFF_WEIGHTS[tier];
  // S39: critical demand maximizes capability before S23 pressure/reserve.
  // High/low retain the existing S19 project shift and S22 volume weights.
  const projectCapability = isCriticalDemandingRole(role, projectDemand) ? 1 : projectDemand?.floors?.[role]
    ? Math.min(MAX_CAPABILITY_WEIGHT, Math.round((base.capability + PROJECT_WEIGHT_SHIFT) * 100) / 100)
    : base.capability;
  // Volume above a deciding role's small workload increases its cost share.
  // Preserve demanding-role capability dominance at healthy pace.
  const volumeCost = isCriticalDemandingRole(role, projectDemand) ? 0
    : 1 - projectCapability + projectCapability * Math.max(0, Math.min(1, roleWorkVolume(role, measuredVolumes)) - .2);
  const cost = Math.max(0, Math.min(1, volumeCost + (1 - volumeCost) * Math.max(0, Math.min(1, pressure))));
  return { capability: Math.round((1 - cost) * 1e12) / 1e12, cost: Math.round(cost * 1e12) / 1e12 };
}
```

Formula (Derived): `cost = v + (1 − v)·pressure`, `v = 1 − c₀ + c₀·max(0, min(1, workVolume) − 0.2)`, `c₀` = tier capability weight (raised by +0.05 under a project floor raise, 1 under critical demand). The Builder uses `BUILDER_POLICY_VOLUME = .2` and pressure 0 (`model-intelligence.js:873-876`). Today `pressure = 0` for every provider (no quota data, section 6).

### 2.3 Per-role table (nine seats and the Master criterion)

Values computed by importing `role-registry.js` and `role-demand.js` (pure data modules) and confirmed against the registry source (Code: `role-registry.js:23-26, 69-72, 136-139, 244-246, 280-284, 294-297, 362-363, 372-375, 384-385, 393-394, 460-491`).

| Role | Tier | Floor | Weights cap / cost (pressure 0) | Required (registry) | Optional | metricWeights | Near-eq. band | workVolume | Risk | Class / cell / permission | Flags |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Explorer | light | 0.35 | 0.07 / 0.93 | reasoning | instructionFollowing, agenticExecution | reasoning .45, agenticExecution .25, coding .30 | 0.06 | 0.5 | low | labor / design / read-only | technical |
| Builder | standard | 0.55 | 0.50 / 0.50 | coding, terminalExecution, agenticExecution | softwareExecution, instructionFollowing | coding .45, agenticExecution .30, terminalExecution .25 | 0.06 | 1 (policy .2) | medium | labor / implementation / scoped-write | builder, technical |
| Reviewer | demanding | 0.60 | 0.90 / 0.10 | reasoning, coding | none | coding .50, reasoning .50 | 0.05 | 0.2 | high | analysis / quality / read-only | independentReview, assessmentRaised |
| Security Reviewer | demanding | 0.60 | 0.90 / 0.10 | reasoning, coding | none | coding .50, reasoning .50 | 0.05 | 0.2 | high | analysis / quality / read-only | independentReview, promoted |
| Documenter | light | 0.35 | 0.10 / 0.90 | coding, instructionFollowing, responseTime | none | coding .3, instructionFollowing .5, responseTime .2 | 0.06 | 0.2 | medium | labor / implementation / docs-only | promoted |
| Deliverer | light | 0.35 | 0.10 / 0.90 | terminalExecution, instructionFollowing, responseTime | none | terminalExecution .4, instructionFollowing .4, responseTime .2 | 0.06 | 0.1 | medium | labor / delivery / authorized-delivery | promoted |
| Technical Lead | demanding | 0.60 | 0.90 / 0.10 | reasoning, coding, agenticExecution | instructionFollowing | reasoning .40, coding .30, agenticExecution .30 | 0.03 | 0.2 | high | analysis / design / read-only | cellLead, assessmentRaised |
| Quality Lead | demanding | 0.60 | 0.90 / 0.10 | reasoning, coding | none | coding .50, reasoning .50 | 0.05 | 0.2 | high | verification / quality / read-only | cellLead, independentReview |
| Test Repro Runner | light | 0.35 | 0.06 / 0.94 | coding, terminalExecution | responseTime | coding .50, terminalExecution .30, responseTime .20 | 0.06 | 0.6 | medium | labor / quality / scratch-only | executionRole (build role for floors) |
| **Master criterion: Execution Coordinator** | demanding | 0.60 | 0.90 / 0.10 | reasoning, agenticExecution, instructionFollowing | none | reasoning .4, agenticExecution .4, instructionFollowing .2 | 0.04 | 0.2 | high | coordination / implementation / read-only | cellLead, promoted |

No role declares `contextWindowMin` (`role-demand.js:183-184`: "No shipped role declares one today").

Execution Coordinator definition, `role-registry.js:372-375` (Code):

```js
catalogRole("Execution Coordinator", "Architect", {
  orchestrator: false, tier: "demanding", workVolume: .2, nearEquivalenceBand: .04, assessmentRaised: false, activation: { all: ["ui", "server"] },
  capabilities: { required: ["reasoning", "agenticExecution", "instructionFollowing"], optional: [] },
  metricWeights: { reasoning: .4, agenticExecution: .4, instructionFollowing: .2 }
```

`promoted` (`role-registry.js:490-491`) matters because `poolAwareRoleCapabilities` relaxes a promoted role's weighted required capabilities when they are sparse.

`model-intelligence.js:432-450` (Code):

```js
function poolAwareRoleCapabilities(registry, models, roleCapabilities, eligibility, projectDemand) {
  return Object.fromEntries(Object.entries(roleCapabilities).map(([role, raw]) => {
    const { required, optional } = normalizeRoleCapabilities(raw);
    const definition = currentRegistry()[role];
    const base = new Set(definition?.capabilities.required ?? []);
    const additions = new Set(ASSESSMENT_CAPABILITY_RULES.filter(rule => rule.roles.includes(role)
      && (projectDemand?.assessment?.levels?.[rule.category] ?? 0) >= rule.minLevel).map(rule => rule.capability));
    const conditional = required.filter(capability => !base.has(capability) || additions.has(capability)
      || (definition?.promoted === true && Object.hasOwn(definition.metricWeights, capability)));
    if (!conditional.length) return [role, raw];
    const signals = new Map(required.map(capability => [capability, computeCapabilityGapValue(registry, models, capability)]));
    const eligible = models.filter(model => eligibility[model.adapterId]?.ok === true
      && required.some(capability => signals.get(capability).has(modelKey(model))));
    const sparse = conditional.filter(capability => !eligible.length
      || eligible.filter(model => signals.get(capability).has(modelKey(model))).length * 2 < eligible.length);
    return [role, { required: required.filter(capability => !sparse.includes(capability)),
      optional: [...new Set([...optional, ...sparse])] }];
  }));
}
```

### 2.4 Effective required capabilities in today's data (Derived, checked against observed numbers)

| Role | Required after `poolAwareRoleCapabilities` | Capabilities that actually produce a gap value for current models | Check |
|---|---|---|---|
| Explorer | reasoning (not promoted, unchanged) | none (see 3.3: the composite fallback is suppressed) | `perfNoStd` has no Explorer entry (Observed) |
| Builder | coding, terminalExecution, agenticExecution (unchanged) | terminalExecution only; agenticExecution pool-wide absent (no penalty); coding missing (penalty 1/3 × .10 = .033333) | `weights {"terminalExecution":1}`, `evidenceCoverage ... "penalty": 0.033333` (Observed) |
| Reviewer, Quality Lead | reasoning, coding (unchanged) | none | `perfNoStd` Reviewer and Quality Lead blocked with empty `evaluated` (Observed) |
| Security Reviewer | promoted: coding sparse → optional; reasoning kept | none | blocked with empty `evaluated` (Observed) |
| Technical Lead | reasoning, coding, agenticExecution (unchanged) | none | `perfNoStd` TL blocked "No qualified non-frontier model is available for this seat." (Observed) |
| Documenter | promoted: coding and instructionFollowing sparse → required = responseTime | responseTime (AA end-to-end seconds) | Luna `0.2643` = `1/(1+83.51/30)` (Observed vs Derived) |
| Deliverer | promoted: terminalExecution and instructionFollowing sparse → required = responseTime | responseTime | `perfNoStd` Deliverer gap values equal Documenter's exactly (Observed) |
| Test Repro Runner | coding, terminalExecution (not promoted, unchanged) | terminalExecution; coding missing (penalty .05) | Opus `0.608 = 0.658 − 0.05` (Observed) |
| Execution Coordinator (Master) | promoted: on the Claude-only pool, agenticExecution and instructionFollowing sparse → required = reasoning (composite applies, no component benchmark among Claude rows); on the Codex-only pool reasoning has a component cohort of two superseded rows | claude-code: reasoning via intelligenceIndex; codex: none | Master results in section 8 |

The Deliverer relaxation depends on counting superseded rows: `terminalExecution` evidence exists for 9 of the 20 scored rows that also carry other signals (Derived: `opus-5-5, sonnet-5-5, haiku-5-5, opus-5, gpt-6.1-terra, gpt-6.1-sol, gpt-6-astra, gpt-6-luna, gpt-5.6-sol`), and `9 × 2 < eligible`, so it became optional (the observed Deliverer gap values confirm it).

### 2.5 Pool construction and the capability/cost utility

`role-demand.js:283-299` (floor and floor-miss band) (Code):

```js
export function demandCandidates(entries, role, explicitFloor = null, { fallback = true } = {}) {
  const floor = explicitFloor ?? roleDemandFloor(role);
  // A validated owned pass is the existing binary aptitude score (1), not
  // an invented public benchmark value or the efficient cost-ordering value.
  const score = roleFitScore;
  entries = entries.filter(entry => entry.measuredQuality == null || score(entry) >= floor);
  const qualified = entries.filter(entry => score(entry) != null && score(entry) >= floor);
  if (qualified.length || !fallback) return { pool: qualified, floorMiss: false, floor };
  const best = [...entries].sort((a, b) => (score(b) ?? -Infinity) - (score(a) ?? -Infinity) || b.value - a.value)[0];
  // Missing the floor does not bypass S19/S22/S23. Retain only candidates
  // close to the strongest absolute capability, then let the coordinated
  // selector apply the same volume- and pressure-adjusted cost trade-off.
  const bestScore = best ? score(best) : null;
  const pool = bestScore == null ? (best ? [best] : []) : entries.filter(entry =>
    score(entry) != null && (bestScore - score(entry)) / (Math.abs(bestScore) || 1) <= nearEquivalenceBandFor(role));
  return { pool, floorMiss: !!best, floor };
}
```

`model-cost.js:164-189` (utility) (Code):

```js
export function bestTradeoffCandidates(entries, { capability: capabilityWeight, cost: costWeight }) {
  const usable = entries.filter(entry => !entry.quotaExhausted);
  const available = usable.length ? usable : entries;
  const known = available.filter(entry => entry.knownHealthyQuota);
  const pool = known.length ? known : available;
  const finite = pool.map(entry => entry.quotaCostBase ?? entry.quotaCostWeight).filter(Number.isFinite);
  const scale = Math.max(0, ...finite) || 1;
  ...
  const capabilityOf = entry => entry.gapValue ?? 0;
  const capabilities = pool.map(capabilityOf);
  const weakest = Math.min(...capabilities);
  const span = Math.max(CAPABILITY_REFERENCE_SPAN, Math.max(...capabilities) - weakest);
  const utility = entry => {
    if (!Number.isFinite(entry.quotaCostWeight)) return -Infinity;
    const weights = entry.tradeoffWeights ?? { capability: capabilityWeight, cost: costWeight };
    return (capabilityOf(entry) - weakest) / span * weights.capability - entry.quotaCostWeight / scale * weights.cost;
  };
  const scored = pool.map(entry => ({ entry, value: utility(entry) }));
  const best = Math.max(...scored.map(item => item.value));
  if (best === -Infinity) return pool;
  return scored.filter(item => item.value >= best - TRADEOFF_TIE_BAND).map(item => item.entry);
}
```

`TRADEOFF_TIE_BAND = .002`, `CAPABILITY_REFERENCE_SPAN = .10` (`model-cost.js:154-155`). Formula: `U = (gap − gap_min)/max(0.10, gap_max − gap_min) · w_cap − costWeight/cost_max · w_cost`.

Cost axis, `model-cost.js:9-25` (Code): AA cost per task, else AA input+output price, divided by the remaining quota fraction when known:

```js
export function resolveModelCost(model, providerCapacity = null, priceToTaskRatio = 1) {
  const valid = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const input = model.priceInputPerMTok;
  const output = model.priceOutputPerMTok;
  const taskCost = valid(model.costPerTask) ? model.costPerTask : null;
  const price = valid(input) && valid(output) ? (input + output) * (valid(priceToTaskRatio) && priceToTaskRatio > 0 ? priceToTaskRatio : 1) : null;
  const baseCost = taskCost ?? price;
  ...
  const weight = baseCost == null || (quotaRemainingPercent === 0 || quotaPaceFactor === 0)
    ? Infinity
    : baseCost / (quotaPaceFactor ?? (quotaRemainingPercent == null ? 1 : quotaRemainingPercent / 100));
```

Where the shared assignment applies the weights, `model-intelligence.js:2208-2236` (Code):

```js
    const scoredPool = pool.map(entry => ({ ...entry,
      tradeoffWeights: roleTradeoffWeights(role, projectDemand, policyPressure(role, entry.quotaPolicy?.pressure ?? 0),policyVolumes(role, volumes)) }));
    const builderPool = scoredPool;
    const reserved = reserveCandidates(builderPool, costOnlyExplanation ? null : role, costOnlyExplanation ? null : priceTiers);
    // Quota reserve/availability precede band preference, preserving downshift.
    const bandSource = availableQuotaCandidates(reserved.pool);
    const withRoom = bandSource.filter(entry => (modelUsage.get(capKey(entry.model)) ?? 0) < modelRoleCap);
    const pricedBands = bandSource.some(entry => ["light", "standard", "demanding"].includes(priceTiers.get(`${entry.model.adapterId}/${entry.model.modelId}`)));
    const reservePool = costOnlyExplanation ? reserved : { ...reserved, pool: rolePriceCandidates(strictModelCap && pricedBands && withRoom.length ? withRoom : bandSource, role, priceTiers) };
    const unbalanced = bestTradeoffCandidates(reservePool.pool, weights);
    ...
    const cheapest = bestTradeoffCandidates(weightedPool, weights);
    const costRestricted = cheapest.length < (isBuilder(role) ? beforeBuilderCost.length : pool.length);
    ...
    const initialSelectionPool = costRestricted ? cheapest : weightedPool;
```

### 2.6 The Efficient "risk floors" (Code)

`model-intelligence.js:3627-3643`:

```js
export const EFFICIENT_CAPABILITY_FLOOR = 0.80;

const EFFICIENT_FLOOR_BY_RISK = { high: 0.90, medium: 0.85, low: EFFICIENT_CAPABILITY_FLOOR };
...
function resolveEfficientFloor(role, explicitFloor) {
  if (explicitFloor != null) return explicitFloor;
  const profile = getRoleProfile(role);
  return (profile && EFFICIENT_FLOOR_BY_RISK[profile.riskLevel]) ?? EFFICIENT_CAPABILITY_FLOOR;
}
```

These retention floors (fraction of the leader's gap value) are used only by `bestEfficientModelPerRoleGlobalImpl` (`model-intelligence.js:3238`):

```js
    const pool = adequateCandidates(eligibleRanked, eligibleRanked[0], better, resolveEfficientFloor(role, capabilityFloor));
```

`buildEfficientTeam` does not call `resolveEfficientFloor` or `adequateCandidates`; it uses the absolute `roleDemandFloor` (`4116`, `4207`). Observed effect: the `eff` Test Repro Runner seat (Haiku 5.5) records `decisionEvidence.retention 0.5756578947368423` with `requiredFloor 0.35` (`T1/dump.json`), a retention far below the 0.85 the `medium` risk level would give.

Risk levels from `role-registry.js` profiles: high = Reviewer, Security Reviewer, Technical Lead, Quality Lead, Execution Coordinator; medium = Builder, Documenter, Deliverer, Test Repro Runner; low = Explorer (table 2.3).

### 2.7 Other thresholds (Code)

| Constant | Value | File:line |
|---|---|---|
| `HARD_MODEL_ROLE_CAP` | 2 roles per physical model (cap identity) | `model-intelligence.js:1660` |
| Scaled cap | `min(2, max(1, ceil(assignableRoles / availableModels)))` | `model-intelligence.js:1975` |
| `MAX_TECHNICAL_ROLES_PER_PROVIDER` (soft target) | 3 | `model-intelligence.js:760` |
| `BUILDER_FIT_MARGIN` (Builder/light exchange) | 0.05 | `role-demand.js:17` |
| `INCOMPLETE_EVIDENCE_PENALTY` | 0.10 × missing/required | `role-demand.js:310` |
| `DISPERSION_FLOOR` / min observations | 0.10 / 3 | `role-demand.js:331-332` |
| `COMPARABILITY_THRESHOLD_RATIO` | 0.5 of active families | `capability-scoring.js:169` |
| `VENDOR_REPORTED_WEIGHT` | 0.5 | `capability-scoring.js:431` |
| `LATENCY_HALF_SCORE_SECONDS` | 30 | `capability-scoring.js:191` |
| `QUOTA_RESERVE_FRACTION` | 0.10 | `quota-pacing.js:63` |
| `TIGHT_QUOTA_PERCENT` (effort drop) | 25 | `effort-policy.js:18` |
| `MIN_ROLE_RUNS` (telemetry trust) | 5 | `role-telemetry.js:10` |
| `COMPOSITION_SEARCH_NODE_BUDGET` | 20000 | `model-intelligence.js:1670` |
| Composition tier / risk weights | demanding 3, standard 2, light 1 / high 3, medium 2, low 1 | `model-intelligence.js:1671-1672` |
| `PROJECT_FLOOR_RAISE`, `MAX_PROJECT_FLOOR` | .05, .95 | `role-demand.js:42-43` |
| `ASSESSMENT_FLOOR_RAISE`, `MAX_ASSESSMENT_FLOOR` | high .05, critical .10; .65 | `role-demand.js:60-61` |

---

## 3. Model matrix (current and superseded Claude and Codex models)

### 3.1 Current models

Values: Observed from `T1/out-perf-claude.json` (`candidates`), `T1/home/.harness/*` and `src/global/intelligence/independent-benchmark-snapshots.js`, `official-benchmark-snapshots.js`; Terminal-Bench 4.1 live values from the Audit. AA base row = the row with no effort tag.

| Model | Lifecycle / discovery | Billing | Efforts (source) | Context window | AA intelligenceIndex | AA cost/task (API) | AA price in+out per MTok (API) | AA tokens/s | AA end-to-end s (base) | TB 4.1 in code snapshot (effort) | TB 4.1 live (Audit) | Vendor rows (benchmark 4.0 etc.) | LMArena (weight null) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| claude-opus-5-5 | active (Anthropic pages); discovered (entitlement cache, allowed) | ok (subscription line) | none listed; route uses provider fallback low, medium, high; published default `medium` | 1,000,000 declared | 59.1 | 10.0364 | 4 + 20 = 24 | 97.89 | 734.11 (low 14.62, medium 26.45, high 43.54, xhigh 130.48) | 65.8 (max) | 65.8 | none | agent_capability max 1321.2-1379.9 (4 rows), high 1241.4-1315.1 (4); webdev max 1758.4-1873.8; text:coding high 1542.8 |
| claude-sonnet-5-5 | active; discovered, allowed | ok | none listed (fallback); default `high` | 1,000,000 declared | 54.7 | 10.0206 | 2 + 10 = 12 | 132.99 | 432.31 (low 5.82, medium 5.85, high 16.08, xhigh 39.95) | 63.9 (max) | 63.9 | anthropic-official TB 4.0 70.6 | agent max 1285.2-1328.7, high 1136.3-1244.2; webdev xhigh 1746.4-1819.3, high 1707.1-1750.3; text:coding xhigh 1499.6 |
| claude-haiku-5-5 | active; discovered, allowed | ok | none listed (fallback); default `medium` | 1,000,000 declared | 36.5 | 0.411 | 0.1 + 0.5 = 0.6 | 225.34 | 323.56 (low 11.64, medium 15.95, high 28.24, xhigh 64.03) | 40.0 (max) | 40.0 | anthropic-official TB 4.0 39.2 | agent high 1055.7-1146.9; webdev high 1570.9-1616.7; text:coding high 1452.2 |
| claude-fable-5-1 | not in Anthropic pages; discovered, allowed | **billing_blocked** (`conditional_subscription`, `credit_family_without_billing_evidence`) | none | unmeasured | 49.3 | 12.994 | 10 + 50 = 60 | 68.35 | 226.38 | 57.6 (xhigh) | not in Audit list | openai-official and anthropic-official TB 4.0 55.8; anthropic-official TB-science 52.6; cursorbench 73.4 | agent max 1262.8-1267.8; webdev max 1686.7-1787.1; text:coding max 1528.1 |
| claude-fable-5-2 | active in Anthropic pages (1,000,000, default `high`); **not in the entitlement cache**, so not a candidate | would be `conditional_subscription` (credit family) per `billing-policy.js` (Derived) | none (pages `efforts: null`) | 1,000,000 declared (pages) | no AA row in candidates (not determined if AA lists it) | | | | | absent | 65.8 | none | not determined |
| codex gpt-6.2-sol | Codex model/list (default model); no lifecycle field | ok (listed visible) | low, medium, high, xhigh, max, ultra (model/list); default `low` | unmeasured (model/list has no context field) | 57.3 | 1.0144 | 2 + 10 = 12 | 68.01 | 292.42 (low 11.25, medium 13.03, high 48.27, xhigh 123.79) | **absent** | 61.5 | none | agent max 1227.3-1257.8; webdev max 1754.8-1851.0; text:coding max 1449.8 |
| codex gpt-6.2-astra | model/list | ok | low ... ultra (model/list); default `low` | unmeasured | 62.2 | 3.9979 | 8 + 40 = 48 | 57.03 | 346.11 (low 15.69, medium 15.77, high 44.82, xhigh 95.21) | **absent** | 62.1 | none | agent max 1230.3-1313.1; webdev max 1760.7-1849.1; text:coding max 1446.6 |
| codex gpt-6.1-terra | model/list | ok | low ... ultra (model/list); default `low` | unmeasured | 51.4 | 0.9611 | 1 + 5 = 6 | 72.05 | 430.43 (low 10.7, medium 14.06, high 27.94, xhigh 94.61) | 53.3 (max) | 53.3 | none | agent medium 1125.2-1190.3, max 1190.7-1274.6; webdev max 1674.2-1733.3; text:coding max 1480.8 |
| codex gpt-6-luna | model/list | ok | low, medium, high, xhigh, max (no ultra); default `medium` | unmeasured | 27.9 | 0.152 | 0.1 + 0.5 = 0.6 | 149.06 | 83.51 (low 6.09, medium 10.78, high 17.79, xhigh 31.55) | 15.2 (max) | 15.2 | anthropic-official TB 4.0 16.4 | agent low 975.6-1033.7, medium 1018.8-1083.1, max 1063.8-1121.6; webdev max 1567.5-1592.2; text:coding max 1433.7 |

Notes (Observed):

- Claude efforts: `T1/home/.harness/catalog/claude/published-docs.json` entries carry `"efforts":null`; `default-preset.js:231` turns that into `efforts: []`, so candidates show `"efforts":{"listed":[],"defaultEffort":"medium","source":null}` for Opus 5.5 and every Claude seat uses `provider_fallback`.
- Codex context window: `codex-models-last-good.json` rows have no `contextWindow` field, so every Codex candidate carries `"label":"unmeasured"` and the label `context_window_unmeasured`.
- `claude-entitlement.json` (`fetchedAt 2026-11-24T19:23:23.145Z`, `subscriptionType "max"`) lists 13 Claude models, all `allowed`; `claude-fable-5-2` is not among them.
- LMArena rows for Claude sit in `signalsOutsideListedEfforts` (Claude has no listed efforts); for Codex they sit inside the effort configurations. `capabilityEvidence.lmarena` is `{"weight":null,"matchedRows":221}`.
- AA coverage over 771 rows (`capabilityEvidence.artificialAnalysis.coverage`): intelligenceIndex 156; codingIndex, agenticIndex and mathIndex 0 (`not_provided`).

### 3.2 Superseded models (all excluded from all nine roles by gate `generation`)

| Model | Basis (Observed `excluded`) | AA II | AA cost/task | Price in+out | Benchmark rows that still enter the scoring cohort |
|---|---|---|---|---|---|
| claude-opus-5 | catalog lineage (successor opus-5-5) | 44.2 | 11.8215 | 30 | anthropic-official TB 4.0 52.3, TB-science 29, cursorbench 70 |
| claude-sonnet-5 | catalog lineage | none | none | 12 | none |
| claude-haiku-4-5-20251001 | catalog lineage | none | none | 6 | none |
| claude-opus-4-8, 4-7, 4-6 | catalog lineage | none | none | 30 | none |
| claude-sonnet-4-6 | catalog lineage | none | none | 18 | none |
| claude-haiku-4-5 (undated) | not in `excluded`; no evidence row (its only configuration is `unmeasured`); never ranked and absent from every standard-list ranking (cause not determined) | | | | none |
| claude-fable-5 | billing_blocked (credit family) | none | none | 60 | none |
| gpt-6.1-sol | catalog lineage (successor gpt-6.2-sol) | 54.7 | 1.2721 | 12 | TB 4.1 60.9 (max) |
| gpt-6-astra | catalog lineage (successor gpt-6.2-astra) | 56.9 | 6.2447 | 60 | TB 4.1 60.3 (max); openai-official TB 4.0 57.9; **openai-official gpqa-diamond 96** |
| gpt-6-sol | catalog lineage | 44.1 | 2.4658 | 12 | none |
| gpt-5.6-sol | Codex model/list `upgrade: gpt-6.2-sol` | none | none | 24 | openai-official TB 4.0 37.3; **openai-official gpqa-diamond 94.6**; anthropic-official TB 4.0 37.3, TB-science 22.4, cursorbench 67.2 |
| gpt-5.6-terra | Codex model/list `upgrade: gpt-6.1-terra` | 32.2 | 3.7349 | 14 | none |
| gpt-5.6-luna | catalog lineage | 23.8 | 0.3313 | 1.4 | none |

### 3.3 Capability coverage: what each source feeds (Code + Observed)

`BENCHMARK_IDENTITIES`, `capability-scoring.js:60-101` (Code, the identities that exist):

```js
  { benchmarkId: "gpqa", capability: "reasoning", metricAliases: [{ metric: "gpqa", scale: "unit" }, { metric: "gpqa-diamond", scale: "hundred" }, { metric: "gpqa_diamond", scale: "unit" }] },
  { benchmarkId: "hle", capability: "reasoning", metricAliases: [{ metric: "hle", scale: "unit" }] },
  { benchmarkId: "mmlu-pro", capability: "reasoning", metricAliases: [{ metric: "mmluPro", scale: "unit" }] },
  { benchmarkId: "livecodebench", capability: "coding", metricAliases: [{ metric: "liveCodeBench", scale: "unit" }] },
  { benchmarkId: "scicode", capability: "coding", metricAliases: [{ metric: "sciCode", scale: "unit" }] },
  ...
  { benchmarkId: "terminal-bench-v4-1", benchmarkVersion: "4.1", family: "terminal-bench", capability: "terminalExecution", metricAliases: [
    { metric: "terminal-bench", scale: "hundred", versions: ["4.1"] }
  ] },
  { benchmarkId: "cursorbench", capability: "softwareExecution", metricAliases: [{ metric: "cursorbench", scale: "hundred" }] },
  ...
  { benchmarkId: "ifbench", capability: "instructionFollowing", metricAliases: [{ metric: "ifBench", scale: "unit" }] },
  { benchmarkId: "aa-agentic-index", capability: "agenticExecution", metricAliases: [{ metric: "agenticIndex", scale: "hundred" }] },
  { benchmarkId: "tau-airline", family: "aa-agentic-index", capability: "agenticExecution", metricAliases: [{ metric: "tau_bench_verified_airline", scale: "unit" }] },
  ...
  { benchmarkId: "aa-end-to-end-time", capability: "responseTime", variantSensitive: true, metricAliases: [{ metric: "endToEndSeconds", scale: "seconds" }] }
```

| Capability | Identities in code | Values present for current models | Used by the selector today | Missing evidence |
|---|---|---|---|---|
| reasoning | gpqa, hle, mmlu-pro; composite intelligenceIndex | AA intelligenceIndex for all current models; gpqa-diamond only for superseded gpt-6-astra (96) and gpt-5.6-sol (94.6) | **No** for the nine seats: the two superseded gpqa rows form a component cohort (`percentileForBenchmark` needs 2 results, `capability-scoring.js:409`), so `anyComponentCohort`/`anyComponentValue` is true and the composite fallback is skipped for every other model (Derived from `capability-scoring.js:480-508, 552-572`; consistent with Explorer absent and Reviewer/TL/QL/SecRev empty in `perfNoStd`). Yes for the Claude-only Master pool (no component rows there) | gpqa/hle/mmlu-pro for every current model |
| coding | livecodebench, scicode; supplementary OpenRouter coding index and Design Arena; composite codingIndex | none (AA free `codingIndex` not provided; OpenRouter `no_key`, 0 rows) | No | every current model |
| terminalExecution | Terminal-Bench 2.0, 4.0, 4.1 (one family; newest version per model preferred, `capability-scoring.js:353-372`) | TB 4.1 snapshot for Opus/Sonnet/Haiku 5.5, Terra, Luna; vendor TB 4.0 for Sonnet, Haiku, Luna (not used where 4.1 exists) | Yes (Builder, Test Repro Runner) | gpt-6.2-sol, gpt-6.2-astra (snapshot dated 2026-11-16 lacks them; live 61.5 and 62.1 per Audit) |
| agenticExecution | AA agenticIndex, tau-airline | none (AA free agenticIndex not provided; LMArena agent_capability has no identity) | No; pool-wide absent, so no penalty (`POOL_SOFT_SIGNALS`) | every current model |
| instructionFollowing | ifbench | none | No | every current model |
| softwareExecution | cursorbench, kairo-success, effort prior | cursorbench only for fable-5-1 (73.4) and superseded rows | Not required by any of the nine roles (Builder optional) | every current non-Fable model |
| responseTime | AA end-to-end seconds (variant-sensitive) | all current models | Yes (Documenter, Deliverer after relaxation) | none |
| SWE-bench (Verified, Pro) | **no identity exists** in `BENCHMARK_IDENTITIES` | Audit: SWE-bench Pro V2 only Sonnet 5.5 (xhigh 70.59) and Haiku 5.5 (high 52.94) under mini-swe-agent; Verified has no current models | No | all |
| LMArena (agent_capability, webdev, text:coding) | not in `BENCHMARK_IDENTITIES`; `default-preset.js:296` "LMArena is shown with no weight (D2)" | rows above | No | |

The evidence policy that decides `recommended` (`default-evidence.js:54-64`, `describeEvidenceRow`) maps `intelligenceIndex` to reasoning directly and does not apply the pool-wide suppression; that is why `capabilityEvidence.roles.Explorer` reports `"meetingThreshold":13` while the selector ranks no Explorer candidate (Observed).

### 3.4 Price band and frontier class of current models (Derived from code and observed prices)

`price-tier.js:28-44` assigns per provider light (cheapest), demanding (priciest), standard (rest) over the catalog passed to the selector, which includes superseded rows. `frontier-reference.js:104-134` marks frontier as the provider's maximum price level, where the shipped reference adds `claude-fable-5-1 60` and `gpt-6-astra 60` (`frontier-reference.js:83-91`).

| Model | List price | Price band | Frontier (role class) |
|---|---|---|---|
| claude-opus-5-5 | 24 | standard (Claude max in catalog is 30, superseded Opus rows) | no (max level 60 from the reference) |
| claude-sonnet-5-5 | 12 | standard | no |
| claude-haiku-5-5 | 0.6 | light | no |
| gpt-6.2-astra | 48 | standard (Codex max 60 = superseded gpt-6-astra) | no |
| gpt-6.2-sol | 12 | standard | no |
| gpt-6.1-terra | 6 | standard | no |
| gpt-6-luna | 0.6 | light | no |

So the frontier rules (`frontier_labor`, `frontier_non_authority`, `role-registry.js:541-545`) exclude no current model today.

---

## 4. Full candidate ranking per role, Performance and Efficiency

### 4.1 How to read these tables

- `gap` = role gap value used for floors and trade-off (Observed in `selection.evaluated`). `U` = trade-off utility (Derived with the 2.5 formula, using the role weights at pressure 0).
- `blockedBy` is computed by `buildSelectionEvidence` against the usage at assignment time (Observed). `substitutions.blocked` is computed against the **final** composition (`model-intelligence.js:2519-2592`, Observed).
- The Performance and Efficiency rankings are identical row for row in `T1/dump.json` for every role (same `evaluated` arrays, same seats). Differences are listed per role.
- Generation diagnostics (Observed, same in every role): the 13 superseded rows carry `filteredBy: "generation_superseded"`, status `upgrade_pending_qualification`; `claude-fable-5-1` carries `not_in_candidate_pool` (billing filter); `gpt-6.2-sol` and `gpt-6.2-astra` carry `not_ranked` in roles where they have no evidence.
- Assignment order (Derived from `orderRolesForAssignment`, pool sizes 0 Explorer/Reviewer/SecRev/TL/QL, 1 Documenter/Deliverer, 2 Builder, 4 TRR, and confirmed by every seat's observed `providerVolumeBefore`): **Explorer, Technical Lead, Documenter, Deliverer, Builder, Reviewer, Quality Lead, Security Reviewer, Test Repro Runner**.

### 4.2 Explorer (light, floor 0.35, required reasoning)

Evidence ranking: **empty** (no current model has a reasoning value, 3.3). Every current model: rejected `not_ranked`; superseded: `generation_superseded`; Fable 5.1: billing.

| Run | Seat | Why |
|---|---|---|
| perf / eff (standard on) | gpt-6-luna (standard list position 1) | `"Standard team list 2026.11.14.price-position.1 (2026-11-14T15:44:00.175Z) seats gpt-6-luna for Explorer: the evidence model for this role is on a provider that is not available or accessible. Provisional and not backed by evidence."` |
| perfNoStd / effNoStd | **no entry at all** | `model-intelligence.js:3383-3389`: no eligible and no global ranking, and Explorer is not a tier seat, so the role is skipped |

Standard list walk (perf `substitutions`, final composition): `claude-haiku-5-5` rank 2 `model_cap` (held by Deliverer, Test Repro Runner); `gpt-6.1-terra` rank 3 `model_cap` (held by Technical Lead, Reviewer). Remaining list rows are superseded (skipped by `standardCandidates`, `standard-team.js:109-110`).

The cause text "on a provider that is not available or accessible" comes from `STANDARD_FALLBACK_CAUSES.unavailable` (`model-intelligence.js:2336`): the evidence list is empty and `standard.unreachableEvidence` holds compatible scored models, which are the superseded rows (`standardContext`, `model-intelligence.js:1474-1476`) (Derived).

### 4.3 Builder (standard, floor 0.55, required coding, terminalExecution, agenticExecution; weights .50/.50)

| Rank | Candidate | gap (terminal only, −.033333) | AA cost/task | Band | Floor | blockedBy (at assignment) | U (Derived) | Result |
|---|---|---|---|---|---|---|---|---|
| 1 | claude-opus-5-5 | 0.624667 | 10.0364 | standard | pass | none | −0.40500 | **seated** (perf, eff, perfNoStd, effNoStd) |
| 2 | claude-sonnet-5-5 | 0.605667 | 10.0206 | standard | pass | none | −0.49921 | rejected: lower utility (cost nearly equal, gap lower) |
| 3 | gpt-6.1-terra | 0.499667 | 0.9611 | standard | **fail** | `provider_cap` (perf/eff), null (NoStd) | | rejected: below floor 0.55 |
| 4 | claude-haiku-5-5 | 0.366667 | 0.411 | light | fail | none | | rejected: below floor |
| 5 | gpt-6-luna | 0.118667 | 0.152 | light | fail | `model_cap` | | rejected: below floor |

Not ranked: gpt-6.2-sol, gpt-6.2-astra (no terminalExecution, coding or agentic value). Coverage (Observed): every candidate `present ["terminalExecution","agenticExecution"]`, `missing ["coding"]`, penalty 0.033333 (agenticExecution reported "present" because it is pool-wide absent, not measured).

Reason text perf (Observed, verbatim): "Builder choice: evidence-based quality 0.625 (measured fit, quality first), 10.0364 per task; ... Discarded alternatives: claude-sonnet-5-5 (quality 0.606, 10.0206 per task, lower quality/cost trade-off); gpt-6.1-terra (quality 0.500, 0.9611 per task, blocked by provider_cap); claude-haiku-5-5 (quality 0.367, 0.411 per task, lower quality/cost trade-off); gpt-6-luna (quality 0.119, 0.152 per task, blocked by model_cap)." (The text says "lower quality/cost trade-off" for Haiku, which is below the floor.)

Differences: `eff` `reasonKind "only-adequate-floor"`, `decisionEvidence.retention 1`, `requiredFloor 0.55`, `riskLevel "medium"`; `perf` `reasonKind null`. perf substitutions: Sonnet 5.5 admitted (rank 2); Terra, Haiku, Luna blocked `below_role_floor`. Evidence policy verdict: `insufficient_evidence` (coding and agenticExecution not covered), so the seat is provisional (Observed out files).

### 4.4 Reviewer (demanding, floor 0.60, required reasoning, coding; independent review)

Evidence ranking: **empty** (no reasoning or coding value for current models).

| Run | Seat | Why |
|---|---|---|
| perf / eff | gpt-6.1-terra (standard list, `rankPosition 5`) | `"... seats gpt-6.1-terra for Reviewer: no evidence model on a provider other than the Builder's clears this role's floor."` |
| perfNoStd / effNoStd | blocked, `failureCode "reviewer_independence"` | Empty independent pool and no ladder candidate: `independenceUnmet = !pool.length` (`model-intelligence.js:2152`) produces the code even with no candidate at all |

Standard list for Reviewer (accessible, not superseded, in order): claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5, gpt-6-luna, gpt-6.1-terra (the list has no gpt-6.2 row). perf substitutions (final composition): Opus rank 1 and Sonnet rank 2 `reviewer_independence` (Builder on claude); Haiku rank 3 `model_cap`; Luna rank 4 `model_cap` (Explorer, Documenter). Terra seated (at assignment time Terra held Technical Lead only).

### 4.5 Security Reviewer (demanding, floor 0.60; promoted: coding relaxed to optional, reasoning required)

Evidence ranking: empty. All four runs: blocked `reviewer_independence` (Observed). With the standard list on, the list path also fails: the accessible list rows are Opus, Sonnet, Haiku (claude, independence) and Luna, Terra (both at 2 roles when Security Reviewer is assigned) (Derived from the final composition and `pickStandardSeat`, `model-intelligence.js:2007-2058`). The standard diagnosis string is stored as a non-enumerable property and is not serialized in `dump.json` (`model-intelligence.js:1494`), so its exact text is **not determined** from the files. `team default` shows `UNAVAILABLE no_candidate`.

### 4.6 Documenter (light, floor 0.35; promoted: required responseTime only; weights .10/.90)

| Rank | Candidate | gap = 1/(1 + e2e/30) | e2e s | AA cost/task | In floor-miss band (≤ 6% below best) | Result |
|---|---|---|---|---|---|---|
| 1 | gpt-6-luna | 0.2643 | 83.51 | 0.152 | yes | **seated** (all four runs) |
| 2 | gpt-6.2-sol | 0.0930 | 292.42 | 1.0144 | no | rejected: outside floor-miss band |
| 3 | claude-haiku-5-5 | 0.0849 | 323.56 | 0.411 | no | rejected |
| 4 | gpt-6.2-astra | 0.0798 | 346.11 | 3.9979 | no | rejected |
| 5 | gpt-6.1-terra | 0.0652 | 430.43 | 0.9611 | no | rejected |
| 6 | claude-sonnet-5-5 | 0.0649 | 432.31 | 10.0206 | no | rejected |
| 7 | claude-opus-5-5 | 0.0393 | 734.11 | 10.0364 | no | rejected |

No candidate reaches 0.35: `floorMiss` (reason "No candidate meets the Documenter absolute demand floor (0.35)"), `decisionType "fallback"`, so the seat is withheld `below_role_floor` (Observed). The gap uses the base AA end-to-end time (no effort tag) for every model, not the time at the effort the seat would run.

### 4.7 Deliverer (light, floor 0.35; promoted: required responseTime only; weights .10/.90)

| Run | Seat | Why |
|---|---|---|
| perf / eff | claude-haiku-5-5 (standard list position 2) | evidence pool = Luna only (same latency ranking as Documenter, floor miss), and Luna already held Explorer and Documenter (cap 2): cause `modelCap` "no evidence candidate fits under the model cap". Standard list: Luna rank 1 `model_cap`, Haiku seated, Terra rank 3 `model_cap` (final composition) |
| perfNoStd / effNoStd | gpt-6-luna (second role) | scaled cap 1 (`selection.modelRoleCap 1`); reason: "Strict model cap (2): the scaled cap of 1 left no model with room, so this model holds a second role instead of leaving the seat incomplete." |

Ranking in NoStd (Observed): identical gap values to Documenter (Luna 0.2643 first; 6.2-sol 0.093; Haiku 0.0849; 6.2-astra 0.0798; Terra 0.0652; Sonnet 0.0649; Opus 0.0393), all below floor; band keeps Luna only.

### 4.8 Technical Lead (demanding, floor 0.60, required reasoning, coding, agenticExecution; cell lead)

Evidence ranking: empty.

| Run | Seat | Why |
|---|---|---|
| perf / eff | gpt-6.1-terra (standard list position 1) | cause `unavailable` (same text as Explorer). Substitutions: Haiku rank 2 `model_cap`, Luna rank 3 `model_cap` |
| perfNoStd / effNoStd | blocked | "No qualified non-frontier model is available for this seat." (tier-seat message for a cell lead, `model-intelligence.js:3386-3387`; no current model is frontier, 3.4, the cause is the empty ranking) |

### 4.9 Quality Lead (demanding, floor 0.60, required reasoning, coding; cell lead, independent review)

Evidence ranking: empty. All four runs: blocked `reviewer_independence`. With the standard list on, the Quality Lead list (accessible, not superseded): claude-haiku-5-5, gpt-6-luna, gpt-6.1-terra; Haiku breaks independence (claude), Luna and Terra already hold two roles when Quality Lead is assigned (Derived). Exact diagnosis text not serialized (as 4.5).

### 4.10 Test Repro Runner (light, floor 0.35, required coding, terminalExecution; weights .06/.94)

| Rank | Candidate | gap (terminal − .05) | AA cost/task | Band | Floor | blockedBy (perf / perfNoStd) | U without band filter (Derived) | Result |
|---|---|---|---|---|---|---|---|---|
| 1 | claude-opus-5-5 | 0.608 | 10.0364 | standard | pass | none / `model_cap` | −0.880 | rejected: band preference light, lower utility |
| 2 | claude-sonnet-5-5 | 0.589 | 10.0206 | standard | pass | none / none | −0.883 | rejected: band, utility |
| 3 | gpt-6.1-terra | 0.483 | 0.9611 | standard | pass | `model_cap` / none | −0.059 | rejected: cap (perf), band and utility |
| 4 | claude-haiku-5-5 | 0.35 | 0.411 | light | pass (0.4 − 0.05 = 0.35000000000000003 ≥ 0.35) | none | −0.038 | **seated** (all four runs) |
| 5 | gpt-6-luna | 0.102 | 0.152 | light | fail | `model_cap` | | rejected: below floor |

Band filter: `rolePriceCandidates` keeps the light band (Haiku) before the utility (`model-intelligence.js:2216`). `eff` `decisionEvidence.retention 0.5756578947368423`, `requiredFloor 0.35`. perf substitutions (final): Opus and Sonnet admitted; Terra `model_cap` (Technical Lead, Reviewer); Luna `below_role_floor`. Evidence policy: `insufficient_evidence` (coding not covered).

### 4.11 Summary of today's composition (Observed, identical for both profiles and both hosts)

| Seat | Model | Source | Tier in `team default` |
|---|---|---|---|
| Explorer | gpt-6-luna | standard list | provisional |
| Builder | claude-opus-5-5 | evidence (terminalExecution only) | provisional (`insufficient_evidence`) |
| Reviewer | gpt-6.1-terra | standard list | provisional |
| Security Reviewer | none | | unavailable |
| Documenter | gpt-6-luna | evidence, floor miss | provisional (`below_role_floor`) |
| Deliverer | claude-haiku-5-5 | standard list | provisional |
| Technical Lead | gpt-6.1-terra | standard list | provisional |
| Quality Lead | none | | unavailable |
| Test Repro Runner | claude-haiku-5-5 | evidence | provisional (`insufficient_evidence`) |

0 recommended, 7 provisional, 2 unavailable; `reviewIndependence.satisfied: true` (Builder claude, Reviewer codex) (Observed).

---

## 5. Effort selection mechanism

### 5.1 The selector ranks physical models, not efforts

Ranking keys are `adapterId::modelId`; benchmark rows measured at an effort (Terminal-Bench 4.1 at `max`, AA end-to-end at low to xhigh) feed the physical model's score (`capability-scoring.js:546-590`). The effort is chosen after the seat, per seat, by `chooseEffort`.

### 5.2 `chooseEffort` and its inputs

`src/global/team/effort-policy.js:11-16, 29-36, 57-74` (Code):

```js
export const PROVIDER_EFFORT_LEVELS = Object.freeze({
  codex: Object.freeze(['low', 'medium', 'high']),
  claude: Object.freeze(['low', 'medium', 'high'])
});

const BASE_BY_TIER = Object.freeze({ light: 'low', standard: 'medium', demanding: 'high' });
```

```js
export function allowedEfforts({ provider, supportedEfforts } = {}) {
  const listed = Array.isArray(supportedEfforts)
    ? EFFORT_RANK.filter((level) => supportedEfforts.includes(level))
    : [];
  if (listed.length) return { levels: listed, source: 'model' };
  const fallback = PROVIDER_EFFORT_LEVELS[provider];
  return fallback ? { levels: [...fallback], source: 'provider_fallback' } : { levels: [], source: 'none' };
}
```

```js
export function chooseEffort({ role, tier, provider, quotaRemainingPercent, risk, supportedEfforts } = {}) {
  const { levels } = allowedEfforts({ provider, supportedEfforts });
  const base = BASE_BY_TIER[tier];
  if (!levels.length || !base) return null;
  // A model list without the base level: the nearest listed level at or above it, else the highest.
  let index = levels.indexOf(base);
  if (index < 0) {
    index = levels.findIndex((level) => EFFORT_RANK.indexOf(level) >= EFFORT_RANK.indexOf(base));
    if (index < 0) index = levels.length - 1;
  }
  const notes = [`${tier} role`];
  if (risk === 'high') { index += 1; notes.push('high-risk demand raises it'); }
  if (Number.isFinite(quotaRemainingPercent) && quotaRemainingPercent <= TIGHT_QUOTA_PERCENT) {
    index -= 1; notes.push(`${provider} quota ${quotaRemainingPercent}% left lowers it`);
  }
  const effort = levels[Math.max(0, Math.min(levels.length - 1, index))];
  return { effort, reason: `${role} effort ${effort}: ${notes.join(', ')}.` };
}
```

The default preset calls it without `risk`, `default-preset.js:739-748` (Code):

```js
  const configurationOf = (role, provider, modelId) => withRoleCatalog(roleCatalog, () => {
    const listed = declared.index.get(`${provider}::${modelId}`)?.efforts ?? [];
    const supportedEfforts = listed.length ? listed : null;
    const picked = chooseEffort({ role, tier: currentRegistry()[role]?.tier, provider, supportedEfforts, quotaRemainingPercent: providerCapacity[provider]?.quotaRemainingPercent });
    const evidence = seatConfigurationEvidence({ adapterId: provider, modelId, effort: picked?.effort ?? null, capabilities: roleCapabilities[role],
      rows: registry.getEvidence(`${provider}:${modelId}`) ?? [] });
    const { configurationKey: key, effort, ...rest } = evidence;
    return { configurationKey: key, effort, effortSource: picked ? allowedEfforts({ provider, supportedEfforts }).source : null, effortReason: picked?.reason ?? null,
      evidence: rest, tier: evidence.status === 'qualified' ? 'qualified' : 'provisional' };
  });
```

So the effort is a pure function of the role tier (light low, standard medium, demanding high), the declared list (or provider fallback), and remaining quota ≤ 25 % (one level down). `risk` is never passed here, so the `high-risk` raise does not occur in `team default` (Code). Efforts above `high` (xhigh, max, ultra) are never chosen by this mechanism (Derived: base levels are low/medium/high; only `risk: 'high'` could move up).

### 5.3 Configuration-level qualification (second level)

`default-preset.js:251-262` (which effort a benchmark row belongs to) and `394-401` (a seat qualifies only on rows of its own effort) (Code):

```js
function effortOfRow(row) {
  if (row.source === 'tbench-leaderboard') {
    const match = /effort ([a-z][a-z0-9_-]*)\./.exec(String(row.modelConfig ?? ''));
    return { effort: match ? match[1] : null };
  }
  if (row.source === 'artificial-analysis-free' && typeof row.modelConfig === 'string' && row.modelConfig) {
    const variant = classifyEffortVariant({ variant: row.modelConfig });
    if (EFFORT_WORDS.has(variant)) return { effort: variant };
    return variant ? { effort: null, outside: `variant_not_an_effort:${variant}` } : { effort: null };
  }
  return { effort: null };
}
```

```js
export function seatConfigurationEvidence({ adapterId, modelId, effort = null, capabilities, rows = [] }) {
  const own = (rows ?? []).filter((row) => { const placed = effortOfRow(row); return !placed.outside && (placed.effort ?? null) === (effort ?? null); });
  const verdict = classifyRoleEvidence({ capabilities, rows: own });
```

Two levels, `default-preset.js:186-194` (Code):

```js
    const physicalTier = recommended.includes(held) ? 'recommended' : 'provisional';
    const configuration = configurationOf(role, held.provider, held.modelId)
      ?? { configurationKey: configurationKey({ adapterId: held.provider, modelId: held.modelId }), effort: null, effortSource: null, effortReason: null, evidence: null, tier: 'provisional' };
    const tier = physicalTier === 'recommended' && configuration.tier === 'qualified' ? 'recommended' : 'provisional';
```

### 5.4 Efforts chosen today (Observed, all four out files)

| Seat | Model | Effort | Source | Reason |
|---|---|---|---|---|
| Explorer | gpt-6-luna | low | model | "Explorer effort low: light role." |
| Builder | claude-opus-5-5 | medium | provider_fallback | "Builder effort medium: standard role." |
| Reviewer | gpt-6.1-terra | high | model | "Reviewer effort high: demanding role." |
| Documenter | gpt-6-luna | low | model | "Documenter effort low: light role." |
| Deliverer | claude-haiku-5-5 | low | provider_fallback | "Deliverer effort low: light role." |
| Technical Lead | gpt-6.1-terra | high | model | "Technical Lead effort high: demanding role." |
| Test Repro Runner | claude-haiku-5-5 | low | provider_fallback | "Test Repro Runner effort low: light role." |
| Master claude-code | claude-opus-5-5 | high | provider_fallback | "Execution Coordinator effort high: demanding role." |
| Master codex | gpt-6.1-terra | high | model | same |

Consequence visible in the data (Observed): the Builder was ranked on Terminal-Bench 4.1 measured at `max`, and runs at `medium`; the configuration `claude::claude-opus-5-5::medium` has no Terminal-Bench row of its own. `quotaRemainingPercent` is unknown for both providers (section 6), so no quota downshift applied.

---

## 6. Telemetry actually available

### 6.1 Table

| Signal | Kind | Available in today's data? | Real value (today) | Feeds selection? | File:line |
|---|---|---|---|---|---|
| AA `costPerTask` | **API price** (AA measures "API cost of running the Intelligence Index suite; information only, never a measured subscription consumption") | yes for current models | Opus 10.0364, Sonnet 10.0206, Haiku 0.411, 6.2-astra 3.9979, 6.2-sol 1.0144, Terra 0.9611, Luna 0.152 | yes: cost axis (`quotaCostWeight`) | `model-cost.js:9-26`; measure text in `out-*.json` signals |
| AA input/output price per MTok | **API list price** | yes | table 3.1 | fallback cost, price bands, frontier class, composition price term | `model-cost.js:14`, `price-tier.js:28-44`, `frontier-reference.js:104` |
| AA output tokens/s | API provider measurement (external) | yes | table 3.1 | efficient cascade last key (`EFFICIENCY_DIMENSIONS`) | `model-intelligence.js:3559-3571` |
| AA end-to-end s, TTFT | API provider measurement (external), per effort variant | yes | table 3.1 | responseTime gap (Documenter, Deliverer); Test Runner latency tie-break | `capability-scoring.js:100`, `model-intelligence.js:3671-3677` |
| Context window | **declared** (Anthropic pages) | Claude 5.5 models 1,000,000; Codex unmeasured | as stated | only `meetsRoleContextMinimum`, and no role declares a minimum | `role-demand.js:185-197`, `default-preset.js:226-244` |
| Provider quota (`providerCapacity`) | observed usage samples | **no**: `quota` rows `validity "unknown"`, `windows []`, `observedAt null` for both providers | `{}` | would scale cost, reserve, pressure, effort downshift | `default-preset.js:661-662`, `quota-pacing.js:121-150` |
| Kairo run telemetry (`kairo.totalTokens`, `kairo.cost`, `kairo.durationMs`, `kairo.success`) | **observed** (own runs) | not read by `team default` | none | `EFFICIENCY_DIMENSIONS` first keys; not ingested here | `kairo-telemetry-source.js:19-24, 29-58`; `default-evidence.js:196-199` ("Hugging Face and Kairo run telemetry are not read here") |
| Role telemetry (`buildRoleTelemetry`: median tokens, `medianCostUsd`, success rate, volumes) | tokens observed; `medianCostUsd` is an **estimate**: tokens × AA API price | not passed by the bootstrap | none | `withMeasuredQuality`, measured role cost, measured workVolume | `role-telemetry.js:36-43, 73-138`; wired only in `team/service.js:1655` and `intelligence-cli.js:489` |
| Per-launch consumption (`kairo.consumption/v1`) | tokens **observed** from a provider artifact joined by id; `estimatedTokens` labelled estimate; `quota.delta` observed per provider | not read by the selector (imported only by `launch-view.js` and `team-cli.js`) | none in the experiment home | no | `launch-consumption.js:1-7, 103-140` |
| Launch duration | observed (process exit) or bounded (host stop) | ledger field | none in the experiment home | no | `launch-ledger.js:326`, `launch-consumption.js:124-125` |
| LMArena | external human-preference ratings | yes, 221 matched rows | weight `null` | no | `default-preset.js:296`, `capabilityEvidence.lmarena` |
| Subscription consumption per model | none exists | no | | no | `launch-consumption.js:1-7`: "no per-model share is ever invented from it" |
| Work volume per role | assumption (`workVolume` in registry) unless measured | assumption only | table 2.3 | trade-off weights, composition volume | `role-demand.js:205-211` |

### 6.2 Code excerpts

`launch-consumption.js:1-7` (Code):

```js
// kairo.consumption/v1: passive per-execution consumption, kept beside the launch ledger in the private session area.
// It reads data that already exists locally (the ledger, usage samples, a Codex rollout, a Claude subagent transcript an exact resolver
// supplies) and never spawns a provider or contacts a model. Observed, estimated and unattributed values are separate fields:
//   tokens          observed usage from a provider artifact joined by an exact id (thread id, agent id); null when there is none, never 0
//   estimatedTokens a labelled estimate, never summed into tokens
//   quota.delta     a change in the account quota snapshot; per launch only when exactly one recorded launch overlaps the bracketed span
// A quota delta is never copied into tokens, and no per-model share is ever invented from it. This module changes no quota policy.
```

`role-telemetry.js:35-43` (Code), the cost of a run is AA API price × tokens:

```js
/** USD cost of one run at the matched model's AA price per MTok; null when a price is missing. */
export function runCostUsd(record, model) {
  const priceInput = model?.priceInputPerMTok;
  const priceOutput = model?.priceOutputPerMTok;
  if (!finite(priceInput) || !finite(priceOutput)) return null;
  const billable = billableTokens(record);
  if (!billable) return null;
  return (billable.input * priceInput + billable.output * priceOutput) / 1e6;
}
```

`model-intelligence.js:3559-3571` (Code):

```js
const EFFICIENCY_DIMENSIONS = [
  { key: "kairo.totalTokens", better: "min", label: "lower real observed token consumption" },
  { key: "kairo.cost", better: "min", label: "lower real observed cost per task" },
  { key: "kairo.durationMs", better: "min", label: "lower real observed duration" },
  ...
  { key: "totalPricePerMTok", better: "min", label: "lower real full input+output price", resolve: resolveTotalPrice },
  { key: "outputTokensPerSecond", better: "max", label: "higher reported throughput" }
];
```

**Not determined**: whether the live account (`~/.harness` outside the experiment snapshot) holds Kairo run records, consumption rows or usage samples. The experiment home `T1/home/.harness` holds none of them, and this report did not read the real home.

---

## 7. Composer constraints and how they interact

### 7.1 Constraints in order of application

| # | Constraint | Where enforced | Hard or soft |
|---|---|---|---|
| 1 | Billing gate (credit family, unknown line) | `default-team-bootstrap.js:144-145` (`catalogRowBillingGate`) | hard, before the selector |
| 2 | Access / routable (entitlement, eligibility) | `default-team-bootstrap.js:146-147`; `rankEligible` `model-intelligence.js:680-682` | hard |
| 3 | Team providers filter | `model-intelligence.js:3312` | hard |
| 4 | Scored evidence only (`evidenceStatus !== "unscored"`) | `model-intelligence.js:3315` | hard |
| 5 | Pool-aware relaxation of promoted roles' sparse required capabilities | `model-intelligence.js:432-450` | changes the role definition |
| 6 | Role scoring: gap value, S20 penalty, F5 imputation, composite fallback rule | `model-intelligence.js:535-651`, `capability-scoring.js:474-590` | decides who is ranked at all |
| 7 | Generation exclusion (superseded rows) | `model-intelligence.js:3325-3329` | hard per role |
| 8 | Role class (frontier labor, frontier cell lead, authority) | `role-registry.js:532-546`; applied `3329`, `3347`, `1913` | hard |
| 9 | Context minimum | `role-demand.js:193-197` (no role declares one) | hard, inactive |
| 10 | Comparable-before-provisional (non-light roles) | `model-intelligence.js:690-710` | narrows pool |
| 11 | Absolute floor, floor-miss near-equivalence band | `role-demand.js:283-299`; `3356`, `4116` | hard floor; band fallback |
| 12 | Capability band when all costs tie (Performance only) | `model-intelligence.js:3357-3358`, `3031-3038` | narrows pool |
| 13 | Assignment order (fewest candidates first; Builder before review roles; Reviewer first among equal criticality) | `model-intelligence.js:882-912` | ordering |
| 14 | Model cap: scaled `min(2, ceil(assignable/available))`, widened to 2 per role in listed cases; hard 2; `canFitCappedRoles` lookahead | `1975`, `2063-2122`, `2253-2327`, `1311-1330` | hard 2 |
| 15 | Standard list fallback when evidence cannot seat a role (same gates: class, independence, Builder unity, cap) | `1932-2058`, `2331-2341` | fallback |
| 16 | Evidence guard (drop relative-gap candidates when a gap-free one is feasible) | `1442-1468`, `2124-2126` | narrows pool |
| 17 | Reviewer independence (no independent-review role on a Builder provider), independence ladder | `2136-2157`, `990-998`, `1295-1307` | hard |
| 18 | Demanding class guard (bottom third AA intelligence) | `1274-1291`, `2158-2167` | narrows pool |
| 19 | Builder provider unity, shared Builder provider reservation | `1257-1272`, `2171-2176` | hard |
| 20 | Builder/Reviewer feasibility clause (F6) | `1896-1905`, `2183-2193` | kept only when it seats more |
| 21 | Phase budget (Efficiency with phases only) | `1992-2001`, `2196` | hard in phases |
| 22 | Quota reserve (10 %) and availability | `1183-1217`, `2211-2213` | narrows pool |
| 23 | Price band preference by role tier | `1245-1255`, `2216` | narrows pool |
| 24 | Capability/cost utility (`bestTradeoffCandidates`) | `model-cost.js:164-189`; `2217-2236` | selects |
| 25 | Concentration in `assignOneRole` (model cap, provider target, independence), wider search and decisive override (Performance only) | `987-1044`, `1052-1058` | selects / overrides |
| 26 | Soft provider target 3 technical roles (traced, never enforced) | `760`, `2376-2379`, `2601-2627` | soft |
| 27 | Post-pass: Builder/light exchange (+0.05 fit), cap repair, evidence-gap repair, composition search (coverage by criticality, then light band, regret, band, provider excess, price, spread) | `2406-2505`, `2637-2818`, `2829-3017`, `1732-1867` | repairs |
| 28 | Withheld: standard seat, unscored, `fallback` decision, evidence policy not `recommended` | `default-team-bootstrap.js:169-171`; `default-evidence.js:160-179` | display tier |
| 29 | Configuration qualification at the chosen effort | `default-preset.js:183-194`, `394-401` | display tier |

### 7.2 Key excerpts

Concentration check order, `model-intelligence.js:1052-1058` (Code):

```js
function concentrationBlockCause(candidate, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, modelRoleCap) {
  const key = capKey(candidate.model);
  if ((modelUsage.get(key) ?? 0) >= modelRoleCap) return "model_cap";
  if (TECHNICAL_ROLES.includes(role) && (providerTechnicalUsage.get(candidate.model.adapterId) ?? 0) >= MAX_TECHNICAL_ROLES_PER_PROVIDER) return "provider_cap";
  if (isIndependentReview(role) && reviewerBuilderAdapter?.size > 0 && reviewerBuilderAdapter.has(candidate.model.adapterId)) return "reviewer_independence";
  return null;
}
```

Composition hard gate, `model-intelligence.js:1707-1719` (Code):

```js
function compositionBlockCause(state, role, option) {
  const { usage, builderProviders, reviewProviders, hardCap, builderRoles, reviewRoles, independenceRequired, builderProvider, builderProviderLimit } = state;
  if ((usage.get(option.family) ?? 0) >= hardCap) return "model_cap";
  if (builderRoles.has(role)) {
    if (builderProvider != null && option.adapterId !== builderProvider) return "builder_provider_unity";
    const providers = new Set([...builderProviders.entries()].filter(([, count]) => count > 0).map(([provider]) => provider));
    providers.add(option.adapterId);
    if (providers.size > builderProviderLimit) return "builder_provider_unity";
    if (independenceRequired && (reviewProviders.get(option.adapterId) ?? 0) > 0) return "reviewer_independence";
  }
  if (reviewRoles.has(role) && independenceRequired && (builderProviders.get(option.adapterId) ?? 0) > 0) return "reviewer_independence";
  return null;
}
```

Composition objective, `model-intelligence.js:1775-1785` (Code):

```js
  const better = (a, b) => {
    if (a.coverage !== b.coverage) return a.coverage > b.coverage;
    if (reviewerFirst(a, b)) return a.reviewerSeated;
    if (a.costBand !== b.costBand) return a.costBand < b.costBand;
    if (a.loss !== b.loss) return a.loss < b.loss;
    if (a.band !== b.band) return a.band < b.band;
    if (a.excess !== b.excess) return a.excess < b.excess;
    if (Math.abs(a.price - b.price) > COMPOSITION_EPSILON) return a.price < b.price;
    if (Math.abs(a.spread - b.spread) > COMPOSITION_EPSILON) return a.spread < b.spread;
    return a.key.localeCompare(b.key) < 0;
  };
```

Role order, `model-intelligence.js:882-894` (Code):

```js
function orderRolesForAssignment(rolePools, balancing = false) {
  const demanding = role => currentRegistry()[role]?.tier === "demanding" ? 0 : isBuilder(role) ? 1 : 2;
  const ordered = [...rolePools].sort((a, b) => (balancing ? demanding(a.role) - demanding(b.role) : 0) || a.pool.length - b.pool.length);
  for (const review of ordered.filter(entry => isIndependentReview(entry.role))) {
    const reviewerIndex = ordered.indexOf(review);
    const builderIndex = ordered.findLastIndex(entry => isBuilder(entry.role));
    if (reviewerIndex < builderIndex) {
      ordered.splice(reviewerIndex, 1);
      ordered.splice(builderIndex, 0, review);
    }
  }
  return reviewerFirstAmongEqualCriticality(ordered).map((r) => r.role);
}
```

`balancing` needs more than one provider with a positive quota share (`model-intelligence.js:1977-1979`); with `providerCapacity = {}` every share is 0 (`provider-balance.js:6-17`), so balancing is off today and the order is by pool size.

Standard seat gates, `model-intelligence.js:2024-2029` (Code):

```js
    for (const model of candidates) {
      if (isIndependentReview(role) && builderAdapters.has(model.adapterId)) breaks.push([model, "provider independence (it shares a Builder provider)"]);
      else if (fixed && model.adapterId !== fixed) breaks.push([model, `Builder provider unity (every Builder uses ${fixed})`]);
      else if (isBuilder(role) && independenceRequired && reviewerProviders.has(model.adapterId)) breaks.push([model, "provider independence (an independent-review seat already uses that provider)"]);
      else valid.push(model);
    }
```

### 7.3 Interactions (Code, with today's evidence)

1. **Evidence scoring decides which roles fall to the standard list, and the standard list then consumes cap slots.** Five roles have an empty evidence ranking (Explorer, Technical Lead, Reviewer, Security Reviewer, Quality Lead). The standard list (ordered by price position; version `2026.11.14.price-position.1`; contains no gpt-6.2 model) seats the cheapest accessible rows, Luna and Terra, which then hold 2 roles each and block later roles.
2. **The superseded rows act twice.** Excluded from candidacy by the generation gate (7), they still sit in the scoring universe (`aaModels`) and their two gpqa-diamond rows suppress the composite reasoning fallback for every current model (6), which empties five rankings. They are also the `unreachableEvidence` that produces the standard cause text "the evidence model for this role is on a provider that is not available or accessible".
3. **Superseded rows also move the sparse threshold** of `poolAwareRoleCapabilities` (Deliverer lost `terminalExecution` as a required capability because 9 of the eligible rows carry it).
4. **Scaled cap versus standard reservation.** With the standard list on, the five standard-reserved roles raise `assignableRoles` to 9 over 7 model families, so the base cap is 2 (`ceil(9/7)`); without the list it is `ceil(4/7) = 1` (`selection.modelRoleCap 1` in `perfNoStd`), and Deliverer only gets Luna through the hard-cap second-role clause.
5. **Independence plus cap empties the review seats.** Builder lands on claude (Opus), so every claude row is barred from Reviewer, Security Reviewer and Quality Lead; the only codex rows on the standard lists are Luna and Terra, already at 2 roles after Explorer, Documenter, Technical Lead and Reviewer. Hence 2 unavailable seats.
6. **Price band before utility for light roles.** Test Repro Runner keeps the light band (Haiku) before the utility; Builder stays in the standard band (Opus, Sonnet).
7. **The tier utility makes the two builders converge.** Both modes run `bestTradeoffCandidates` before the mode sorter (2.5); the efficient sorter and the capability sorter only see one candidate per evidence seat today.
8. **The evidence policy is separate from the selector.** The seat is chosen on terminalExecution or latency alone; `classifyRoleEvidence` then withholds it because coding, agenticExecution or instructionFollowing are not covered (`insufficient_evidence`), so 0 seats are `recommended`.

### 7.4 Worked example: today's Performance composition (Derived order, Observed outcomes)

| Step | Role | State before | What happened |
|---|---|---|---|
| 1 | Explorer | nothing seated | evidence empty → standard list → Luna (Luna 1 role) |
| 2 | Technical Lead | Luna 1 | evidence empty → standard list → Terra (Terra 1) |
| 3 | Documenter | Luna 1, Terra 1 | evidence pool Luna (floor miss) → Luna (Luna 2); `providerVolumeBefore {"codex":0.7}` |
| 4 | Deliverer | Luna 2 | evidence pool Luna, at cap → standard list: Luna `model_cap`, Haiku seated (Haiku 1) |
| 5 | Builder | codex .9, claude .1 (`providerVolumeBefore` observed) | floor pool Opus, Sonnet → utility Opus −0.405 vs Sonnet −0.499 → Opus; Builder provider = claude |
| 6 | Reviewer | Builder claude | evidence empty → independence unmet → standard list: Opus/Sonnet/Haiku break independence, Luna at cap → Terra (Terra 2) |
| 7 | Quality Lead | Luna 2, Terra 2 | evidence empty → standard list exhausted (claude rows independence, codex rows cap) → unavailable |
| 8 | Security Reviewer | same | same → unavailable |
| 9 | Test Repro Runner | codex 1.1, claude 1.1 (observed) | floor pool Opus, Sonnet, Terra, Haiku; Terra at cap; light band → Haiku (Haiku 2) |

No cap repair or composition search changed a seat: the unseated roles fail `reviewer_independence`, not `model_cap`, and `repairComposition` runs only for `model_cap` seats (`model-intelligence.js:2830-2831`) (Code).

---

## 8. Master recommendation per host

### 8.1 Code

`src/global/team/default-preset.js:499-511, 524-546` (Code):

```js
const MASTER_ROLE = 'Execution Coordinator';
/** The host sessions the Master section always reports, each limited to its own native providers. */
export const MASTER_HOSTS = Object.freeze(['claude-code', 'codex']);
// The Master Orchestrator and the Execution Coordinator are different responsibilities. No Master aptitude is measured, so the
// Execution Coordinator capabilities are only the starting criterion of the advisory, and that limitation is shown.
export const MASTER_CRITERION = Object.freeze({
  capabilitiesOf: MASTER_ROLE,
  status: 'starting_criterion',
  limitation: 'Master aptitude is not measured; the Execution Coordinator capabilities are a starting criterion, not a Master qualification.'
});
```

```js
function masterForHost({ host, pool, eligibility, registry, providerCapacity, generationInventory, declared, evidence }) {
  const candidates = pool.filter((model) => !catalogRowBillingGate(model) && hostRunsSessionOn(host, model.adapterId));
  const team = candidates.length ? buildAiTeam(candidates, eligibility ?? {}, registry ?? null, { [MASTER_ROLE]: ROLE_REGISTRY[MASTER_ROLE].capabilities },
    { providerCapacity, ...(Array.isArray(generationInventory) ? { generationInventory } : {}), alternatives: true }) : [];
  const row = team.find((entry) => entry.role === MASTER_ROLE);
  const model = row?.primary?.available ? row.primary : null;
  const reasonCode = model ? null : evidence?.status === 'unknown' ? 'evidence_unavailable' : 'no_qualified_candidate';
  const reason = model ? 'Suggested coordination fit only; your host session model is unchanged.'
    : reasonCode === 'evidence_unavailable' ? evidence?.note ?? 'Model evaluation data is unavailable, so no suggestion is made.'
      : `No qualified non-frontier coordination model is available on the active host ${host.id}.`;
  if (!model) return { host: host.id, model: null, reasonCode, reason, recommendation: null };
  const known = declared.index.get(`${model.adapterId}::${model.modelId}`) ?? null;
  const supportedEfforts = known?.efforts?.length ? known.efforts : null;
  const picked = chooseEffort({ role: MASTER_ROLE, tier: ROLE_REGISTRY[MASTER_ROLE].tier, provider: model.adapterId, supportedEfforts,
    quotaRemainingPercent: providerCapacity?.[model.adapterId]?.quotaRemainingPercent });
```

`hostRunsSessionOn`, `src/global/hosts/active-host.js:44-50` (Code):

```js
export function hostRunsSessionOn(host, provider) {
  if (!host?.id || !hostAllowsProvider(host, provider)) return false;
  try {
    const native = getHost(host.id).capabilities().nativeProviders;
    return Array.isArray(native) && (native.includes('*') || native.includes(provider));
  } catch { return false; }
}
```

Active host detection, `active-host.js:17-21` (Code): `CLAUDECODE === '1'` gives claude-code, `CODEX_THREAD_ID` or `CODEX_SESSION_ID` gives codex; both together throw `ambiguous_host`.

Facts from the code: the Master is a separate single-role `buildAiTeam` call per host, over that host's native providers only. It passes no `standardTeam` option, so `resolveStandardTeamOption(undefined)` uses the shipped list (`standard-team.js:84-88`). It passes no `roleCatalog`, so the shipped registry applies. The reason text does not distinguish an evidence seat from a standard-list seat, and the call does not read `decisionType` (a floor-miss fallback is shown with the same text).

### 8.2 Today's result (Observed in all four out files and T2)

| Host | Model | Effort (source) | Context window | Rank | Session model |
|---|---|---|---|---|---|
| claude-code | claude-opus-5-5 | high (provider_fallback) | 1,000,000 declared | 1 | "not accredited" |
| codex | gpt-6.1-terra | high (model) | unmeasured | 1 | "not accredited" |

Reason for both: "Suggested coordination fit only; your host session model is unchanged."

### 8.3 Why these models (Derived, not in the output files)

- **claude-code pool** (Claude rows only, Fable removed by billing): no Claude row has a gpqa, hle or mmlu-pro value, so reasoning uses the AA intelligenceIndex composite. Execution Coordinator is promoted: agenticExecution and instructionFollowing have no value, so they become optional; required = reasoning. Gaps: Opus 5.5 0.591, Sonnet 5.5 0.547, Haiku 5.5 0.365 (superseded Opus 5 excluded). The demanding floor 0.60 is missed by all; the floor-miss band (0.04) keeps Opus only (Sonnet is 7.4 % below). Opus 5.5 is not frontier (Claude max level 60 from the reference), so the cell-lead rule allows it. Rank 1 is the evidence ranking position.
- **codex pool** (Codex rows only): the gpqa-diamond rows of superseded gpt-6-astra and gpt-5.6-sol form a reasoning cohort, so current Codex models have no reasoning value and the evidence ranking is empty after the generation exclusion. The shipped standard list for Execution Coordinator starts with `codex/gpt-6.1-terra`, so Terra is seated from the list; rank 1 is the list position.

The selection trace of the Master build (`selection`, `decisionType`) is not serialized in `team default`, so these two derivations are **not confirmed by an observed field**; they are consistent with the observed model, effort source and rank.

---

## 9. Facts relevant to building two profiles

1. Both builders share the ranking, floors, tier trade-off weights, cap, independence, standard list, repairs and composition search; the only selection differences are the tied-cost capability band, the tie-break sorter and the `capability`/`efficient` mode in `assignOneRole` (`model-intelligence.js:3357-3370` vs `4113-4159`; `987-1044`).
2. The tier trade-off `bestTradeoffCandidates` runs for both modes before the sorter (`model-intelligence.js:2217-2236`, `model-cost.js:164-189`), and today it leaves one candidate per evidence seat; `perf` and `eff` produce identical seats in `T1/dump.json` with and without the standard list.
3. Tier weights are capability/cost .90/.10 (demanding), .50/.50 (standard), .10/.90 (light), adjusted by work volume and quota pressure (`role-demand.js:170-229`).
4. `buildEfficientTeam` uses the absolute floors .60/.55/.35 (`role-demand.js:19`); the risk retention floors .90/.85/.80 (`model-intelligence.js:3627-3643`) are used only by `bestEfficientModelPerRoleGlobal` (`model-intelligence.js:3238`). Today's efficient Test Repro Runner retention is 0.576.
5. `buildEfficientTeam` returns no `substitutions` (no `alternatives` support); the efficient out files show `rankPosition null` (Observed).
6. The default preset calls only `buildAiTeam` (`default-team-bootstrap.js:154`); Efficiency in this experiment exists only in the patched copy `T1/eff/`.
7. The cost axis is the AA `costPerTask` (API cost of AA's suite) or AA list price, divided by the remaining quota fraction when known (`model-cost.js:9-26`); no observed subscription consumption per model exists anywhere (`launch-consumption.js:1-7`).
8. `team default` reads no Kairo run telemetry and passes no `roleTelemetry` (`default-evidence.js:196-199`, `default-team-bootstrap.js:153-155`); quota is unknown for both providers in today's data, so pressure is 0 and no reserve or effort downshift applies.
9. The effort is chosen after the seat, from the role tier only (light low, standard medium, demanding high), one level lower at quota ≤ 25 %, with no `risk` input in `team default` (`effort-policy.js:57-74`, `default-preset.js:739-748`). xhigh, max and ultra are never chosen.
10. Claude models list no efforts (Anthropic pages `efforts: null`), so Claude seats use the provider fallback low/medium/high; Codex seats use the model/list efforts (`default-preset.js:226-244`).
11. Codex context windows are unmeasured (model/list has no field); Claude 5.5 models declare 1,000,000; no role declares a context minimum (`role-demand.js:183-197`).
12. In today's data the selector measures only terminalExecution (Terminal-Bench 4.1 snapshot of 2026-11-16) and responseTime (AA end-to-end time) for current models; reasoning, coding, agenticExecution and instructionFollowing produce no value (3.3).
13. The composite reasoning fallback (AA intelligenceIndex) is suppressed for every model whenever two models of the scoring universe hold a component reasoning benchmark (`capability-scoring.js:409, 480-508, 552-572`); today those two are superseded rows (gpt-6-astra, gpt-5.6-sol gpqa-diamond), which empties Explorer, Technical Lead, Reviewer, Security Reviewer and Quality Lead.
14. The Terminal-Bench 4.1 snapshot in code lacks gpt-6.2-sol, gpt-6.2-astra and claude-fable-5-2 (`independent-benchmark-snapshots.js:13-31`); live values are 61.5, 62.1 and 65.8 (Audit).
15. No SWE-bench identity exists in `BENCHMARK_IDENTITIES` (`capability-scoring.js:60-101`); LMArena has weight `null` (D2) and no identity.
16. agenticExecution absent from the whole pool carries no penalty (`model-intelligence.js:453, 580-585`); coding and instructionFollowing absent carry the 0.10 × missing/required penalty.
17. Promoted roles (Security Reviewer, Documenter, Deliverer, Execution Coordinator) drop sparse weighted required capabilities to optional, counted over every scored row including superseded ones (`model-intelligence.js:432-450`).
18. The standard list `2026.11.14.price-position.1` orders by price position, names no gpt-6.2 model, and fills 4 of today's 7 seats; standard seats are always withheld as provisional (`default-team-bootstrap.js:169`).
19. The model cap is a hard 2 per physical model (efforts are not separate models); the scaled cap is `min(2, ceil(assignable/available))`, which is 2 with the standard list on and 1 with it off today (`model-intelligence.js:1660, 1975`).
20. Reviewer independence is a hard gate for Reviewer, Security Reviewer and Quality Lead against every Builder provider; with Builder on claude and only Luna and Terra on the codex side of the lists, two review seats are unavailable today.
21. The `reviewer_independence` failure code is emitted when the independent pool is empty, including when the role has no evidence candidate at all (`model-intelligence.js:2152-2155`).
22. Fable 5.1 and Fable 5 are excluded by billing (`conditional_subscription`, `credit_family_without_billing_evidence`); Fable 5.2 is published but absent from the entitlement cache, so it is never a candidate.
23. No current model is frontier for the role-class rule (Claude max level 60 from the reference row of Fable; Codex max 60 = superseded gpt-6-astra) (`frontier-reference.js:78-134`).
24. Price bands (light/standard/demanding per provider) are computed over the catalog including superseded rows: Opus 5.5 and gpt-6.2-astra are in the standard band today (`price-tier.js:28-44`).
25. The Master is a separate single-role `buildAiTeam` per host over native providers, with the shipped standard list on and no trace of whether the seat came from evidence or the list (`default-preset.js:524-546`); today claude-code gets Opus 5.5 (high, fallback) and codex gets Terra (high, model).
26. `withStableSelectionReasons` replaces a seat's reason with the reason of a cost-only reference build when the same model results (`model-intelligence.js:1149-1173`); reason texts therefore come from a second build.

## Points not determined from the existing data

- The exact standard diagnosis text for Security Reviewer and Quality Lead (non-enumerable, not serialized; `model-intelligence.js:1494`).
- The Master build's internal selection trace (gap values, `decisionType`) per host; section 8.3 is a derivation.
- Which host environment produced `T1/dump.json` (composition is host-independent in every observed output).
- Whether AA lists `claude-fable-5-2` (it is not a candidate because the entitlement cache lacks it).
- Why `claude-haiku-4-5` (undated, listed in several standard lists, allowed in the entitlement cache) never appears in a standard-list ranking: `capabilityEvidence.roles.*.candidates` is 20 for 23 discovered rows minus 2 billing exclusions, so one more row is filtered before the selector, and it is not reported in `excluded`.
- Whether the live account holds Kairo run records, consumption rows or quota usage samples (only the experiment snapshot was read).
- Per-model subscription consumption: no source exists in the code or the data.
