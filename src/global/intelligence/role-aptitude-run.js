import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { harnessHomePaths, resolveHomeDir } from "../paths.js";
import { assertOperationalAuthorization } from "./role-aptitude-authorization.js";
import { failedCheckName, identityPermitsApproval, stableDigest } from "./role-aptitude-evidence.js";
import { getRoleAptitudeProbe } from "./role-aptitude-probes.js";
import { getServedIdentityCapability } from "./role-aptitude-providers.js";
import { runOperationalProbe, createOperationalCallLedger } from "./role-aptitude-runner.js";
import { currentContractDigest } from "./role-aptitude-state.js";

const fail = reason => { throw new Error(`aptitude-run: authorization refused: ${reason}`); };
const key = call => JSON.stringify([call.role, call.provider, call.modelId, call.probeId]);

/** Stage 2 is resolved from stage-1 results before authorization: competitive
 * candidates always stay; a fallback stays only for roles where no stage-1 model
 * passed. Authorization binds exactly the resolved list.
 */
export function resolveStageTwo(plan, stageOneResults) {
  if (!Array.isArray(plan?.roles)) fail("plan binding requires roles");
  if (!Array.isArray(stageOneResults)) fail("stage 2 is not requestable: no stage 1 results");
  return {
    ...plan,
    roles: plan.roles.map(entry => {
      const rows = stageOneResults.filter(row => row.role === entry.role);
      const stage2 = Array.isArray(entry.stage2) ? entry.stage2 : [];
      if (stage2.length && !rows.length) fail(`stage 2 is not requestable: no stage 1 results for role ${entry.role}`);
      // A pass whose served model the provider did not confirm (or that differs from the requested one) approves nothing.
      const passed = rows.some(row => row.verdict === "pass" && row.identityConfirmed !== false);
      return { ...entry, stage2: stage2.filter(item => item.reason !== "fallback-if-stage1-fails" || !passed) };
    })
  };
}

const GRANT_LIMIT_NAMES = ["absoluteTimeoutMs", "maxOutputBytes"];
/** The grant limit values a plan is bound to ({} for a plan with null limits, which keeps the previous grant behavior). */
function boundGrantLimits(plan) {
  return Object.fromEntries(GRANT_LIMIT_NAMES.map(name => [name, plan?.limits?.[name]?.value]).filter(([, value]) => value != null));
}

const modelKey = model => `${model.adapterId}::${model.modelId}`;
/** Probes still to run for one selected model: the plan's per-candidate list, else every probe of the role. */
const probesFor = (entry, model) => entry.probesByCandidate?.[modelKey(model)] ?? entry.probes;

function collectCalls(plan, stage, lookup) {
  const calls = [];
  for (const entry of plan.roles) {
    const models = stage === 1 ? entry.stage1 : entry.stage2?.map(item => item.model);
    if (!Array.isArray(models) || !Array.isArray(entry.probes)) fail("invalid plan binding");
    for (const model of models) for (const probeId of probesFor(entry, model)) {
      const probe = lookup(probeId);
      if (!probe || probe.role !== entry.role) fail("probe role outside binding");
      if (!model?.adapterId || !model.modelId) fail("model binding missing identity");
      calls.push({ role: entry.role, provider: model.adapterId, modelId: model.modelId, probeId });
    }
  }
  calls.sort((a, b) => key(a).localeCompare(key(b)));
  return calls;
}

// ---- Stage-1 snapshot (T42): the decisions and evidence authorized for stage 1, frozen and content-addressed ----
//
// A snapshot is the plan's exact stage-1 calls, its conditional stage-2 decisions and `fingerprintInputs` (candidate
// states and reason codes, evidence digests, capability values and known flags, role contracts, budget, limits,
// scope, criteria version). It holds no prompts, outputs, tokens or authentication data. Its digest is sha256 over
// canonical JSON, the authorization binding carries it, and an authorized stage-1 run writes it once (write-once file
// named by its digest) before the first call. Stage 2 is derived from THAT snapshot plus the stage-1 results, never
// from a fresh replan; replanning (which sees the stage-1 evidence) would promote other candidates to stage 1.
//
// Material change (requires replanning and a new authorization): criteria version and weights, experiment scope,
// limits flags, exploration budget, alias table, team providers, evidence account, the set of roles, the role
// contracts and the candidate set of each role. NOT material: quota, cost, scores, ranks, token estimates and the
// evidence/state changes that the stage-1 run itself produced.
export const STAGE1_SNAPSHOT_SCHEMA = "role-aptitude-stage1-snapshot/v1";
const DIGEST = /^[0-9a-f]{64}$/;

export function buildStage1Snapshot(plan, calls = collectCalls(plan, 1, getRoleAptitudeProbe)) {
  if (typeof plan?.fingerprint !== "string" || !plan.fingerprintInputs) fail("a stage-1 snapshot requires a plan with fingerprint inputs");
  const stage2Decisions = plan.roles.flatMap(entry => (entry.stage2 ?? []).map(item => ({
    role: entry.role, adapterId: item.model.adapterId, modelId: item.model.modelId, reason: item.reason, probes: [...probesFor(entry, item.model)]
  }))).sort((a, b) => `${a.role}${a.adapterId}${a.modelId}`.localeCompare(`${b.role}${b.adapterId}${b.modelId}`));
  const body = {
    schema: STAGE1_SNAPSHOT_SCHEMA, criteriaVersion: plan.fingerprintInputs.criteriaVersion, experimentScope: plan.experimentScope ?? null,
    planFingerprint: plan.fingerprint, stage1Calls: calls.map(call => ({ ...call })), stage2Decisions,
    inputs: structuredClone(plan.fingerprintInputs)
  };
  return { ...body, snapshotDigest: stableDigest(body) };
}

/** { ok: true } or { ok: false, code, detail }; never throws. */
export function verifyStage1Snapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) || snapshot.schema !== STAGE1_SNAPSHOT_SCHEMA
    || typeof snapshot.planFingerprint !== "string" || typeof snapshot.inputs !== "object" || snapshot.inputs === null
    || !Array.isArray(snapshot.stage1Calls) || !Array.isArray(snapshot.stage2Decisions) || !DIGEST.test(snapshot.snapshotDigest ?? "")) {
    return { ok: false, code: "schema_mismatch", detail: "not a stage-1 snapshot of this schema" };
  }
  const { snapshotDigest, ...body } = snapshot;
  if (stableDigest(body) !== snapshotDigest) return { ok: false, code: "digest_mismatch", detail: "snapshot content does not match its digest" };
  if (stableDigest(snapshot.inputs) !== snapshot.planFingerprint) return { ok: false, code: "fingerprint_mismatch", detail: "snapshot inputs do not hash to the plan fingerprint" };
  return { ok: true };
}

/**
 * Write-once, content-addressed snapshot files next to the evidence file. `write` is the only write of the snapshot
 * path and runs only inside an authorized run; an existing file with the same verified digest is not an overwrite.
 */
export function createStage1SnapshotStore({ homeDir = resolveHomeDir() } = {}) {
  const directory = join(dirname(harnessHomePaths(homeDir).roleAptitudeEvidencePath), "role-aptitude-snapshots");
  const pathFor = digest => join(directory, `${digest}.json`);
  async function read(digest) {
    if (typeof digest !== "string" || !DIGEST.test(digest)) return { ok: false, code: "invalid_digest", detail: "a snapshot digest is 64 lowercase hex characters" };
    let text;
    try { text = await readFile(pathFor(digest), "utf8"); }
    catch (error) {
      if (error?.code === "ENOENT") return { ok: false, code: "missing", detail: "no stored snapshot with this digest" };
      return { ok: false, code: "unreadable", detail: typeof error?.code === "string" ? error.code : "read_failed" };
    }
    let snapshot;
    try { snapshot = JSON.parse(text); }
    catch { return { ok: false, code: "corrupt", detail: "stored snapshot is not valid JSON" }; }
    const verdict = verifyStage1Snapshot(snapshot);
    if (!verdict.ok) return verdict;
    if (snapshot.snapshotDigest !== digest) return { ok: false, code: "digest_mismatch", detail: "stored snapshot does not match its address" };
    return { ok: true, snapshot };
  }
  async function write(snapshot) {
    const verdict = verifyStage1Snapshot(snapshot);
    if (!verdict.ok) throw new Error(`aptitude snapshot refused (${verdict.code}): ${verdict.detail}`);
    await mkdir(directory, { recursive: true });
    const path = pathFor(snapshot.snapshotDigest);
    try { await writeFile(path, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: "wx", mode: 0o400 }); }
    catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existing = await read(snapshot.snapshotDigest);
      if (existing.ok) return { written: false, existed: true, path };
      throw new Error(`aptitude snapshot refused: a different or damaged file already exists at ${snapshot.snapshotDigest} (${existing.code})`);
    }
    return { written: true, path };
  }
  return { read, write, pathFor, directory };
}

/** Plan-shaped view of a stored snapshot, used to derive stage 2 from the authorized decisions. */
export function planFromStage1Snapshot(snapshot) {
  const roles = snapshot?.inputs?.roles;
  if (Array.isArray(roles)) {
    for (const entry of roles) {
      const first = new Set((entry?.calls?.stage1 ?? []).map(call => call.key));
      if ((entry?.calls?.stage2 ?? []).some(call => first.has(call.key))) fail(`stage 2 would reselect a stage-1 member of role ${entry.role}`);
    }
  }
  const verdict = verifyStage1Snapshot(snapshot);
  if (!verdict.ok) fail(`stage-1 snapshot unusable (${verdict.code}): ${verdict.detail}`);
  return {
    fingerprint: snapshot.planFingerprint, snapshotDigest: snapshot.snapshotDigest, experimentScope: snapshot.experimentScope ?? null,
    limits: snapshot.inputs.limits ?? null,
    roles: snapshot.inputs.roles.map(entry => ({
      role: entry.role, probes: entry.contracts.map(contract => contract.probeId),
      stage1: entry.calls.stage1.map(call => ({ adapterId: call.adapterId, modelId: call.modelId })),
      stage2: entry.calls.stage2.map(call => ({ model: { adapterId: call.adapterId, modelId: call.modelId }, reason: call.reason })),
      probesByCandidate: Object.fromEntries([...entry.calls.stage1, ...entry.calls.stage2].map(call => [call.key, [...call.probes]]))
    }))
  };
}

// Flags plus the owner-approved grant limit values (maxCalls and token estimates drift with the plan and are not material).
const limitFlags = limits => Object.fromEntries(Object.entries(limits ?? {}).map(([name, value]) => [name, { enforced: value?.enforced ?? null, requiredInGrant: value?.requiredInGrant ?? false,
  ...(GRANT_LIMIT_NAMES.includes(name) ? { value: value?.value ?? null } : {}) }]));

/** Material differences between the authorized snapshot and the current plan (see the block above); [] means stage 2 may continue. */
export function stage1SnapshotMaterialChanges(snapshot, currentPlan) {
  const before = snapshot?.inputs;
  const now = currentPlan?.fingerprintInputs;
  if (!before || !now) return ["inputs"];
  const changes = [];
  const differs = (name, a, b) => { if (stableDigest(a ?? null) !== stableDigest(b ?? null)) changes.push(name); };
  differs("criteriaVersion", before.criteriaVersion, now.criteriaVersion);
  differs("weights", before.weights, now.weights);
  differs("experimentScope", before.experimentScope, now.experimentScope);
  differs("limits", limitFlags(before.limits), limitFlags(now.limits));
  differs("explorationBudget", before.explorationBudget, now.explorationBudget);
  differs("aliasTable", before.aliasTable, now.aliasTable);
  differs("teamProviders", before.teamProviders, now.teamProviders);
  differs("identityCapabilities", before.identityCapabilities, now.identityCapabilities);
  differs("evidenceAccount", before.evidence?.accountKey, now.evidence?.accountKey);
  const names = roles => roles.map(entry => entry.role).sort();
  differs("roleSet", names(before.roles), names(now.roles));
  const common = before.roles.filter(entry => now.roles.some(other => other.role === entry.role));
  const other = entry => now.roles.find(candidate => candidate.role === entry.role);
  differs("roleContracts", common.map(entry => [entry.role, entry.contracts]), common.map(entry => [entry.role, other(entry).contracts]));
  const keys = entry => entry.candidates.map(item => item.key).sort();
  differs("candidateSet", common.map(entry => [entry.role, keys(entry)]), common.map(entry => [entry.role, keys(other(entry))]));
  return changes;
}

/** Separate hash binding: existing grants bind identity/roles, not stage/probes.
 * This fingerprint is not an identity or billing receipt and cannot replace one.
 * A plan that carries its own fingerprint (criteria, evidence summary, role contracts, capability data)
 * folds it in, so any material change of the plan invalidates an earlier authorization. Plans without
 * one keep the previous binding formula. An experiment scope and the stage-1 snapshot digest are folded in
 * when present; stage 2 of a snapshot-derived plan carries the digest of the snapshot it continues.
 */
export function buildAptitudeAuthorizationRequest({ plan: rawPlan, stage = 1, maxCalls, stageOneResults, probeLookup = getRoleAptitudeProbe } = {}) {
  if (stage !== 1 && stage !== 2) fail("stage binding must be 1 or 2");
  const plan = stage === 2 ? resolveStageTwo(rawPlan, stageOneResults) : rawPlan;
  if (!Array.isArray(plan?.roles)) fail("plan binding requires roles");
  const calls = collectCalls(plan, stage, probeLookup);
  if (new Set(calls.map(key)).size !== calls.length) fail("duplicate calls in plan binding");
  if (!calls.length && plan.blockers?.length) {
    // Nothing is planned because of a blocker the plan itself reports: say so, never issue an empty authorization.
    fail(`no probe is planned: ${plan.blockers.map(item => `${item.code} (${item.scope} ${item.adapterId})${item.affectedCandidates?.length ? `, ${item.affectedCandidates.length} candidate(s) affected` : ""}: ${item.detail}; ${item.resolution}`).join("; ")}. Resolve it before planning more probes`);
  }
  const cap = maxCalls ?? calls.length;
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > calls.length) fail("invalid maximum call binding");
  const snapshot = stage === 1 && typeof plan.fingerprint === "string" && plan.fingerprintInputs ? buildStage1Snapshot(plan, calls) : null;
  const snapshotDigest = snapshot?.snapshotDigest ?? (stage === 2 ? plan.snapshotDigest : undefined);
  const grantLimits = boundGrantLimits(plan);
  const binding = { stage, calls, maxCalls: cap, ...(typeof plan.fingerprint === "string" ? { planDigest: plan.fingerprint } : {}),
    ...(plan.experimentScope ? { experimentScope: plan.experimentScope } : {}), ...(snapshotDigest ? { snapshotDigest } : {}),
    ...(Object.keys(grantLimits).length ? { grantLimits } : {}) };
  return { ...binding, planFingerprint: createHash("sha256").update(JSON.stringify(binding)).digest("hex"), ...(snapshot ? { stage1Snapshot: snapshot } : {}) };
}

export async function executeAuthorizedAptitudeRun({
  plan, stage = 1, authorization, invokeAdapter, createInvokeAdapter, evidenceStore, maxCalls, snapshotStore,
  now = () => new Date(), bridge, providerPolicy, sessionInspectionPermission = false
}) {
  // Snapshot all untrusted inputs before any asynchronous verification.
  const auth = structuredClone(authorization);
  if (!auth) fail("explicit operational authorization is required");
  if (stage === 2) {
    const completed = Date.parse(auth.stage1Report?.completedAt);
    const issued = Date.parse(auth.issuedAt);
    if (!Number.isFinite(completed) || !Number.isFinite(issued) || issued <= completed
      || !Array.isArray(auth.stage1Report?.results) || !auth.stage1Report.results.length) {
      fail("stage 2 requires stage 1 results and a subsequently issued authorization");
    }
  }
  const request = buildAptitudeAuthorizationRequest({ plan, stage, maxCalls: maxCalls ?? auth.maxCalls, stageOneResults: auth.stage1Report?.results });
  if (auth.stage !== stage || auth.maxCalls !== request.maxCalls
    || auth.planFingerprint !== request.planFingerprint || JSON.stringify(auth.calls) !== JSON.stringify(request.calls)) {
    fail("plan binding mismatch (stage, roles, models, probes or maximum calls)");
  }
  if (stage === 2) {
    for (const entry of plan.roles) {
      for (const model of entry.stage1) for (const probeId of probesFor(entry, model)) {
        if (!auth.stage1Report.results.some(row => row.role === entry.role && row.provider === model.adapterId
          && row.modelId === model.modelId && row.probeId === probeId && ["pass", "fail"].includes(row.verdict))) {
          fail("stage 1 report does not cover the plan");
        }
      }
    }
  }
  if ((typeof invokeAdapter !== "function" && typeof createInvokeAdapter !== "function") || !evidenceStore?.recordAttempt) fail("adapter and evidence store required");
  if (!Array.isArray(auth.grants)) fail("binding requires per-model authorization grants");
  const groups = new Map();
  for (const call of request.calls) {
    const id = JSON.stringify([call.provider, call.modelId]);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(call);
  }
  if (auth.grants.length !== groups.size) fail("grant models outside binding");
  const grants = new Map();
  const bound = boundGrantLimits(plan);
  for (const [id, calls] of groups) {
    const matching = auth.grants.filter(grant => JSON.stringify([grant.provider, grant.modelId]) === id);
    const grant = matching[0];
    // A plan bound to owner-approved limits runs only grants that carry exactly those limits and exactly the calls bound for
    // their model; a missing or different value refuses before any call. A plan with null limits keeps the previous behavior.
    if (matching.length === 1 && Object.keys(bound).length) {
      for (const [name, value] of Object.entries(bound)) {
        if (grant[name] !== value) fail(grant[name] === undefined ? `grant ${name} is missing; the bound plan limit is ${value}` : `grant ${name} ${grant[name]} differs from the bound plan limit ${value}`);
      }
      const exact = Math.min(calls.length, auth.maxCalls);
      if (grant.maxCalls !== exact) fail(`grant maxCalls ${grant.maxCalls} differs from the ${exact} call(s) bound for this model`);
    }
    if (matching.length !== 1 || !Number.isSafeInteger(grant.maxCalls) || grant.maxCalls > auth.maxCalls
      || grant.maxCalls < Math.min(calls.length, auth.maxCalls)
      || JSON.stringify([...(grant.roles ?? [])].sort()) !== JSON.stringify([...new Set(calls.map(call => call.role))].sort())) {
      fail("grant role/model/call binding mismatch");
    }
    const checked = await assertOperationalAuthorization(grant, { bridge, providerPolicy, sessionInspectionPermission });
    if (!checked.ok) fail(`${checked.code}: ${checked.reason}`);
    grants.set(id, { grant, ledger: createOperationalCallLedger(checked.grant) });
  }
  // The stage-1 snapshot is the only write besides evidence and happens only here, after every binding and grant
  // check passed and before the first call, so a stage 2 can always continue from what was authorized.
  if (stage === 1 && request.snapshotDigest) {
    if (typeof snapshotStore?.write !== "function") fail("snapshot store required to persist the stage-1 snapshot");
    try { await snapshotStore.write(buildStage1Snapshot(plan)); }
    catch (error) { fail(`stage-1 snapshot could not be persisted (${error.message})`); }
  }
  const activeAdapter = invokeAdapter ?? createInvokeAdapter();
  const results = [];
  let invoked = 0;
  let evidenceError = null;
  try {
    for (const call of request.calls) {
      if (invoked >= auth.maxCalls) {
        results.push({ ...call, verdict: "error", tokens: null, durationMs: 0, errorKind: "call_cap" });
        continue;
      }
      const { grant, ledger } = grants.get(JSON.stringify([call.provider, call.modelId]));
      let tokens = null;
      let durationMs = null;
      let errorKind = null;
      let tokenUsage = null;
      let launchDiagnostic = null;
      const guarded = async ctx => {
        if (invoked >= auth.maxCalls) throw new Error("authorized call cap exhausted");
        invoked++; // Failures spend a call too; never retry.
        const output = await activeAdapter(ctx);
        tokens = output?.tokenUsage?.total ?? output?.tokens ?? null;
        tokenUsage = output?.tokenUsage ?? null;
        launchDiagnostic = output?.launchDiagnostic ?? null;
        durationMs = output?.durationMs ?? null;
        errorKind = output?.errorKind ?? null;
        return output;
      };
      guarded.executionKind = activeAdapter.executionKind;
      guarded.adapterVersion = activeAdapter.adapterVersion;
      // New rows record the identity condition in force (declared capability, probe contract), so a later plan can tell
      // whether another probe could bring new identity information. Historical rows are never touched.
      const identityCondition = () => {
        const declaration = getServedIdentityCapability(call.provider);
        const probe = getRoleAptitudeProbe(call.probeId);
        return declaration && probe ? { identityCondition: { source: declaration.source, version: declaration.version, contractDigest: currentContractDigest(probe) } } : {};
      };
      const outcome = await runOperationalProbe({
        probeId: call.probeId, authorization: grant, store: { ...evidenceStore, recordAttempt: fields => evidenceStore.recordAttempt({ ...fields,
          ...(fields.identity ? { identity: { ...fields.identity, ...identityCondition() } } : {}), ...(durationMs === null ? {} : { durationMs }) }) },
        invokeAdapter: guarded, ledger, bridge, providerPolicy, sessionInspectionPermission
      });
      const errorCode = diagnosticCode(outcome.errorKind ?? errorKind ?? (outcome.blocked ? outcome.code : outcome.verdict === "error" ? "invoke_error"
        : outcome.verdict === "pass" ? null : "validation"));
      results.push({ ...call, // error = infrastructure (no model verdict); fail = model output failed validation.
        verdict: outcome.verdict === "pass" ? "pass" : outcome.verdict === "error" || outcome.blocked ? "error" : "fail",
        tokens, ...(tokenUsage ? { tokenUsage } : {}), ...(launchDiagnostic ? { launchDiagnostic } : {}), durationMs: durationMs ?? outcome.attempt?.durationMs ?? 0,
        cleanupFailed: outcome.cleanupFailed ?? false,
        workspaceRetained: outcome.workspaceRetained ?? false,
        transcriptRetained: outcome.transcriptRetained === true,
        ...(outcome.workspaceRoot ? { workspaceRoot: outcome.workspaceRoot } : {}),
        ...(outcome.preflightCancellationLimitation ? { preflightCancellationLimitation: outcome.preflightCancellationLimitation } : {}),
        errorKind: errorCode, errorCode,
        ...(identityPermitsApproval(outcome.attempt?.identity) ? {} : { identityConfirmed: false }),
        // Rule names only; failedCheckName strips interpolated model values.
        ...(outcome.verdict === "fail" ? { failedChecks: (outcome.validation?.reasons ?? []).map(failedCheckName).filter(Boolean) } : {}),
        // Fixed text only: provider and model output never reaches reports.
        error: errorCode ? (DIAGNOSTIC_MESSAGES[errorCode] ?? DIAGNOSTIC_MESSAGES.unclassified) : null });
    }
  } finally {
    // Persistent stores buffer writes; settle them on success and failure paths alike.
    try { await evidenceStore.flush?.(); } catch (error) { evidenceError = error; }
  }
  return { stage, planFingerprint: request.planFingerprint, ...(request.snapshotDigest ? { snapshotDigest: request.snapshotDigest } : {}), calls: invoked, results, completedAt: new Date(now()).toISOString(),
    evidencePersisted: !evidenceError, ...(evidenceError ? { evidenceError: evidenceError.message } : {}) };
}

const DIAGNOSTIC_MESSAGES = {
  timeout: "call exceeded the authorized timeout",
  run_failed: "provider run did not complete",
  unparsable_output: "provider output could not be parsed",
  invoke_error: "call failed before producing a result",
  validation: "output failed deterministic validation",
  call_cap: "authorized call cap reached; call skipped",
  unclassified: "call failed; see the evidence store for details"
};
/** Stable lowercase diagnostic code, or "unclassified" for anything else. */
function diagnosticCode(value) {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && /^[a-z][a-z_]{0,40}$/.test(value) ? value : "unclassified";
}

/** Stage-1 result rows for a plan, read from the aptitude evidence store. */
export function stageOneResultsFromEvidence(plan, evidenceStore, { accountKey } = {}) {
  const results = [];
  for (const entry of plan?.roles ?? []) for (const model of entry.stage1 ?? []) for (const probeId of probesFor(entry, model) ?? []) {
    const probe = getRoleAptitudeProbe(probeId);
    const stored = probe && evidenceStore?.getValidatedVerdict({
      adapterId: model.adapterId, modelId: model.modelId, accountKey, role: entry.role, probeId, probeVersion: probe.probeVersion
    });
    if (stored && ["pass", "fail"].includes(stored.verdict)) {
      results.push({ role: entry.role, provider: model.adapterId, modelId: model.modelId, probeId, verdict: stored.verdict,
        ...(identityPermitsApproval(stored.identity) ? {} : { identityConfirmed: false }) });
    }
  }
  return results;
}
