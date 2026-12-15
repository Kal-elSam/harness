// Official Team Readiness G4 (T14): the versioned approval of the official default team (D-OD1).
//
// The approval covers a policy and an authorized adaptation scope, never a frozen snapshot of the composition. Two identities:
//   Approval Fingerprint     the policy, the roles, the constraints and the approved scope (stored in the record)
//   Composition Fingerprint  the models and configurations seated at one moment (recomputed on every read)
// A composition change inside the approved scope (quota, effort within the authorized list, a pre-authorized alternative, a benchmark
// update alone) keeps the approval valid; a material change outside it (a model outside the authorized set, a new provider, a changed
// role responsibility, safety constraint or composition policy, or a changed declared limit of an authorized model) makes it stale.
//
// The approved scope records the seven dimensions of S14 point 4:
//   policy        the composition policy version and the per-role ranking policy (tier, metric weights) the shared selector uses
//   providers     the providers of every authorized physical model
//   models        the authorized physical models (`adapter::model`): every seated model plus every admitted alternative of every role
//   roles         the nine official roles and their responsibilities (cell, class, permission, review and builder flags, capabilities,
//                 allowed actions, responsibility, dependencies)
//   efforts       per role and authorized model, the effort levels it may run at (the model's own declared list, else the provider fallback)
//                 declared: per authorized model, the limits its provider sources declare (effort list and context window; a published
//                 alias declares its snapshot's), so a change of a declared limit changes the Approval Fingerprint
//   alternatives  per role, the physical models it may be seated on (its seat and its admitted alternatives at approval time)
//   constraints   independence, billing, permissions (none granted) and limits (two roles per physical model)
//
// Stage 03A (S23, S26): the record also stores the eligibility policy it approves (approval-authority.js, derived from the scope) and the
// composition fingerprint of every approved version as history. A seat outside the listed alternatives that the policy admits (an approved
// provider, its own qualifying evidence, an effort within its own levels) is a recorded policy substitution, not a stale approval.
//
// Approval grants nothing operational: no launch, write or delivery permission, no project strategy. The confirmation is bound to the
// previewed fingerprint: `--yes` requires `--fingerprint FP` and writes only when FP equals the scope recomputed at confirmation.
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { harnessHomePaths } from '../paths.js';
import { writeAtomicJson } from '../runtime/write-atomic-json.js';
import { ROLE_REGISTRY } from '../intelligence/role-registry.js';
import { HARD_MODEL_ROLE_CAP } from '../intelligence/model-intelligence.js';
import { allowedEfforts } from './effort-policy.js';
import { loadGlobalProfile, loadProjectProfile, validateTeamProviders, KNOWN_TEAM_PROVIDER_IDS } from '../profile.js';
import { policyStanding, providerAuthority, authorizedProviderSet, SUBSTITUTION_RULE, eligibilityPolicyOf } from './approval-authority.js';

export const OFFICIAL_TEAM_APPROVAL_SCHEMA = 'kairo.official-team-approval/v1';
/** The composition policy the approval covers. Bump it only for a material change of the composition rules (D-OD1: needs re-approval). */
export const OFFICIAL_COMPOSITION_POLICY_VERSION = 'kairo.official-composition-policy/v1';
// The shared selector's own hard cap (roles per physical model) is recorded, never a copy: a change of it is a material composition-policy
// change (D-OD1) and also changes the approved limits, so an existing approval goes stale.

export const APPROVAL_STATE = Object.freeze({ NONE: 'none', VALID: 'valid', STALE: 'stale', INVALID: 'invalid' });
/** The D-OD1 events that make an approval stale, in report order. */
export const STALE_EVENTS = Object.freeze(['composition_policy_changed', 'safety_constraint_changed', 'role_responsibility_changed', 'new_provider',
  'model_outside_authorized_set', 'effort_outside_authorized_limits', 'declared_limits_changed']);
export const APPROVAL_GRANTS = Object.freeze({ launch: false, write: false, delivery: false, projectStrategy: false });

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
const digest = (value) => `sha256:${createHash('sha256').update(stableStringify(value)).digest('hex')}`;

/** The Approval Fingerprint of an approved scope. */
export function approvalFingerprintOf(scope) {
  return digest({ schema: OFFICIAL_TEAM_APPROVAL_SCHEMA, scope });
}

/** The Composition Fingerprint: the seated configuration of every official role (null when unseated), at one moment. */
export function compositionFingerprintOf(preset) {
  return digest((preset?.seats ?? []).map((seat) => [seat.role, seat.available ? seat.configurationKey ?? null : null]));
}

/** What a role is responsible for, from the role registry. A change here is a change of the role's responsibilities. */
function responsibilitiesOf(role) {
  const entry = ROLE_REGISTRY[role];
  if (!entry) return { known: false };
  const profile = entry.profile ?? {};
  return {
    cell: entry.cell ?? null, class: entry.class ?? null, permission: entry.permission ?? null,
    independentReview: entry.independentReview === true, builder: entry.builder === true,
    capabilities: entry.capabilities ?? null, allowedActionIds: [...(profile.allowedActionIds ?? [])].sort(),
    responsibility: profile.responsibility ?? null, dependencies: profile.dependencies ?? null
  };
}

/** The composition policy: its version and the per-role ranking policy of the shared selector (tier and metric weights). */
function policyOf(roles) {
  return {
    version: OFFICIAL_COMPOSITION_POLICY_VERSION,
    modelRoleCap: HARD_MODEL_ROLE_CAP,
    // Frozen wording (B3.1a): this text is hashed into the Approval Fingerprint, so it keeps its bytes. Read "unless justified_legacy" as "the only
    // candidate for an exception"; the authorization rule is in approval-authority.js (legacyAuthorizationOf) and a test pins this text.
    selector: 'shared buildAiTeam ranking with the existing weights; superseded generations excluded unless justified_legacy; alternatives admitted by the shared composition check',
    roleRanking: Object.fromEntries(roles.map((role) => [role, { tier: ROLE_REGISTRY[role]?.tier ?? null, metricWeights: ROLE_REGISTRY[role]?.metricWeights ?? null }]))
  };
}

/** The safety constraints the approval is given under. */
function constraintsOf() {
  return {
    independence: { reviewer: 'the Reviewer is seated on a provider other than every Builder provider', builderProviderUnity: true },
    billing: { mode: 'subscriptions only', gate: 'a model the billing policy does not admit is never seated or offered' },
    permissions: { ...APPROVAL_GRANTS },
    limits: { modelRoleCap: HARD_MODEL_ROLE_CAP, effortsCreatePhysicalIdentities: false }
  };
}

const physicalKeyOf = (provider, modelId) => `${provider}::${modelId}`;

const candidateOf = (preset, provider, modelId) => (preset.candidates ?? []).find((row) => row.provider === provider && row.modelId === modelId);

/** The levels one authorized model may run at: its own declared list, else the provider fallback. */
function effortsFor(preset, provider, modelId) {
  const listed = candidateOf(preset, provider, modelId)?.efforts?.listed ?? [];
  return allowedEfforts({ provider, supportedEfforts: listed.length ? listed : null }).levels;
}

/**
 * The limits the provider sources declare for one authorized model (a published alias declares its snapshot's): the effort list and the
 * context window, empty and null when undeclared. Part of the approved scope, so a change of a declared limit changes the Approval
 * Fingerprint; an effort chosen within the authorized levels needs no new approval (D-OD1).
 */
function declaredLimitsFor(preset, provider, modelId) {
  const candidate = candidateOf(preset, provider, modelId);
  return { efforts: [...(candidate?.efforts?.listed ?? [])], contextWindow: candidate?.contextWindow?.value ?? null };
}

// A substitution the composer blocks only because of the rest of the composition (the cap, Builder provider unity, reviewer independence),
// the class restriction (relative to the candidates available at that moment) or a temporary quota state is still a model the role is
// eligible for: the composer enforces those rules again on every read, so a later reshuffle onto it (for example after a quota change)
// stays inside the approved scope. A model blocked by the role's own quality floor or an evidence gap is not authorized for the role.
const CONTEXT_BLOCK_CAUSES = new Set(['model_cap', 'builder_provider_unity', 'reviewer_independence', 'class_restriction', 'quota_exhausted']);

/**
 * The approved scope of the official team as composed now (the preview). The Master advisory is not part of it (it never seats a role).
 * Authorized alternatives of a role: its seated model, every admitted alternative, and every substitution blocked only by the composition
 * context or quota (CONTEXT_BLOCK_CAUSES).
 */
export function approvalScopeOf(preset) {
  const seats = preset?.seats ?? [];
  const roles = seats.map((seat) => seat.role);
  const alternatives = {};
  const efforts = {};
  for (const seat of seats) {
    const authorized = seat.available ? [{ provider: seat.provider, modelId: seat.modelId }, ...(seat.alternatives ?? []),
      ...(seat.blockedSubstitutions ?? []).filter((row) => CONTEXT_BLOCK_CAUSES.has(row.cause))] : [];
    const keys = [...new Set(authorized.map((row) => physicalKeyOf(row.provider, row.modelId)))].sort();
    alternatives[seat.role] = keys;
    efforts[seat.role] = Object.fromEntries(authorized.map((row) => [physicalKeyOf(row.provider, row.modelId), effortsFor(preset, row.provider, row.modelId)])
      .sort(([a], [b]) => a.localeCompare(b)));
  }
  const models = [...new Set(Object.values(alternatives).flat())].sort();
  const providers = [...new Set(models.map((key) => key.split('::')[0]))].sort();
  const declared = Object.fromEntries(models.map((key) => {
    const [provider, ...rest] = key.split('::');
    return [key, declaredLimitsFor(preset, provider, rest.join('::'))];
  }));
  return {
    policy: policyOf(roles), providers, models,
    roles: roles.map((role) => ({ role, responsibilities: responsibilitiesOf(role) })),
    efforts, declared, alternatives, constraints: constraintsOf()
  };
}

/** How a bad value is named in an error: its JSON form when it has one, else its string form. */
function describeValue(value) {
  if (typeof value === 'symbol' || typeof value === 'function') return String(value);
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}

/**
 * Throws unless `limit` is absent (null or undefined: no limit) or a valid limit: an Array or a Set whose elements are strings that are KNOWN provider ids. An empty
 * Array or Set is a valid limit (it authorizes nothing). This is deliberately not validateTeamProviders, which rejects an empty list: a profile may not state an empty
 * list, an injected list may. An invalid limit is never ignored as absent, because that would silently drop a restriction.
 * @param {unknown} limit
 * @param {string} label what the limit is, for the error message
 */
function assertValidLimit(limit, label) {
  if (limit == null) return;
  if (!(limit instanceof Set) && !Array.isArray(limit)) {
    throw new Error(`Invalid ${label} provider limit ${describeValue(limit)}: expected an Array or a Set of provider ids (${KNOWN_TEAM_PROVIDER_IDS.join(', ')}).`);
  }
  for (const id of limit) {
    if (typeof id !== 'string' || !KNOWN_TEAM_PROVIDER_IDS.includes(id)) {
      throw new Error(`Invalid ${label} provider limit ${describeValue([...limit])}: ${describeValue(id)} is not a known provider id (${KNOWN_TEAM_PROVIDER_IDS.join(', ')}).`);
    }
  }
}

/**
 * The providers the official team route may use for a project (03B corrective batches 2 to 4): the INTERSECTION of every limit that is stated, not the
 * precedence of resolveTeamProviders. The limits are `global` (the explicit list of the global profile), `project` (the explicit list of the project profile),
 * `resolved` (an injected list: an override or a snapshot; it can only narrow the others, never replace or widen them) and the official team's own providers
 * (`preset.teamProviders` when the composition states them). A limit that is not stated (null or undefined) adds no restriction; the central policy applies only when no
 * limit at all is stated (authorizedProviderSet). Each side is read through authorizedProviderSet and providerAuthority, the one provider policy; no provider
 * id is named here. The answer is a list that is a limit even when empty: an empty limit or an empty intersection authorizes nothing, and officialTeamRoute
 * reads an empty list as "nothing authorized", never as the central default. A stated limit that is not a valid limit (not an Array or a Set of known provider ids,
 * the preset's not an Array) THROWS: it is never ignored as absent.
 * @param {{resolved?: string[]|Set<string>|null, global?: string[]|Set<string>|null, project?: string[]|Set<string>|null, preset?: {teamProviders?: string[]}|null}} input
 * @returns {string[]}
 */
export function officialRouteProviders({ resolved = null, global = null, project = null, preset = null } = {}) {
  assertValidLimit(resolved, 'injected');
  assertValidLimit(global, 'global profile');
  assertValidLimit(project, 'project profile');
  if (preset?.teamProviders != null && !Array.isArray(preset.teamProviders)) {
    throw new Error(`Invalid official team provider limit ${describeValue(preset.teamProviders)}: expected an Array of provider ids (${KNOWN_TEAM_PROVIDER_IDS.join(', ')}).`);
  }
  assertValidLimit(preset?.teamProviders, 'official team');
  const stated = [resolved, global, project].filter((limit) => limit != null);
  const official = authorizedProviderSet(preset?.teamProviders ?? null);
  const [first = null, ...rest] = stated;
  return [...authorizedProviderSet(first)].filter((provider) => [...rest, official].every((limit) => providerAuthority({ provider, teamProviders: limit }).authorized));
}

/** The explicit teamProviders limit one profile states. A profile file that does not exist (the loader returns null for an ENOENT raised by its read), or a valid profile
 * without teamProviders, states no limit (null). A profile that cannot be read (any read error but ENOENT: EACCES, EPERM, ENOTDIR, EIO, ...), is not valid JSON, is not an
 * object, or states an empty or invalid teamProviders is an ERROR: the error (which names the path) propagates, so the official route authorizes nothing. It is never
 * read as absent. The existing loader does the one read, the parsing and the shape check; there is no separate existence check before it. */
async function explicitProfileLimit(load) {
  const raw = await load();
  if (raw?.teamProviders == null) return null;
  validateTeamProviders(raw.teamProviders);
  return [...new Set(raw.teamProviders)];
}

/**
 * The one resolution of the official route's provider limits, shared by the cache route (routing-input-cache.js officialSelectionRoute) and the service route
 * (service.js routeProjectExecution) so their parity is structural. Both profiles are read live on every resolution: the explicit global limit and the explicit
 * project limit are always intersected, and `injected` (the dependency override, then the routing snapshot on the cache route; [] stays an explicit empty limit)
 * is an ADDITIONAL restriction on top of them: a snapshot or an override captured before a profile narrowed its list cannot keep what the profile revoked, and
 * cannot widen what it states. Only a missing file (ENOENT from the loader's read) or a profile without teamProviders adds no limit; an inaccessible path (any read error but ENOENT), an
 * unreadable, malformed or invalid profile, and an injected or preset limit that is not a valid limit all throw. `readFile` is the one injectable read (default fs.promises.readFile),
 * passed to the shared loader and used by tests to simulate operating-system errors; the two routes do not pass it. Reading directly removes the window between a stat or existsSync and the
 * read; it does not guarantee atomicity against every concurrent filesystem change (a profile replaced or a path swapped after the read).
 * @param {{homeDir: string, workspaceRoot?: string|null, injected?: string[]|Set<string>|null, preset?: object|null, readFile?: (path: string, encoding: string) => Promise<string>}} input
 * @returns {Promise<string[]>}
 */
export async function resolveOfficialRouteProviders({ homeDir, workspaceRoot = null, injected = null, preset = null, readFile: read = undefined }) {
  assertValidLimit(injected, 'injected');
  const options = read ? { readFile: read } : undefined;
  const global = homeDir ? await explicitProfileLimit(() => loadGlobalProfile(homeDir, options)) : null;
  const project = workspaceRoot ? await explicitProfileLimit(() => loadProjectProfile(workspaceRoot, options)) : null;
  return officialRouteProviders({ resolved: injected, global, project, preset });
}

/** The official seat of `role` in a composed preset, for information only (never a launch target), or null. */
export function officialSeatOf(preset, role) {
  const held = preset?.seats?.find((row) => row.role === role) ?? null;
  return held ? { role: held.role, available: held.available === true, tier: held.tier ?? null, provider: held.provider ?? null, modelId: held.modelId ?? null,
    physicalKey: held.available ? held.physicalKey ?? `${held.provider}::${held.modelId}` : null, configurationKey: held.configurationKey ?? null,
    effort: held.configuration?.effort ?? null, ...(held.available ? {} : { reasonCode: held.reasonCode ?? null }) } : null;
}

/** The approval record path (account scope, under the harness home). */
export function officialTeamApprovalPath(homeDir) {
  return harnessHomePaths(homeDir).officialTeamApprovalPath;
}

/**
 * Stage 03A S26: the eligibility policy an approval records, derived from its approved scope (the same definition the shared authority
 * gives). It is stored beside the scope; the Approval Fingerprint keeps identifying the scope, so records written before this field load
 * unchanged and their policy is derived from their scope on read.
 */
export function approvalPolicyOf(scope) {
  return eligibilityPolicyOf({ providers: scope?.providers ?? [], roles: (scope?.roles ?? []).map((row) => row.role), compositionPolicyVersion: scope?.policy?.version ?? null,
    constraints: scope?.constraints ?? null });
}
/** The composition fingerprints of every approved version, oldest first: history, never the authority. Bounded. */
export const COMPOSITION_HISTORY_LIMIT = 20;
function compositionHistoryOf(record) {
  if (!record) return [];
  if (Array.isArray(record.compositionHistory)) return record.compositionHistory;
  return [{ version: record.version, approvedAt: record.approvedAt ?? null, compositionFingerprint: record.compositionFingerprint ?? null }];
}

/** The stored record: `{ state: 'none' }`, `{ state: 'invalid', reason }` or `{ state: 'present', record }`. Never throws. */
export async function readOfficialTeamApproval(homeDir) {
  let text;
  try { text = await readFile(officialTeamApprovalPath(homeDir), 'utf8'); } catch (error) {
    return error?.code === 'ENOENT' ? { state: APPROVAL_STATE.NONE } : { state: APPROVAL_STATE.INVALID, reason: 'unreadable' };
  }
  let record;
  try { record = JSON.parse(text); } catch { return { state: APPROVAL_STATE.INVALID, reason: 'malformed' }; }
  if (record?.schema !== OFFICIAL_TEAM_APPROVAL_SCHEMA || !Number.isSafeInteger(record.version) || record.version < 1
    || !record.scope || typeof record.scope !== 'object' || typeof record.approvalFingerprint !== 'string') return { state: APPROVAL_STATE.INVALID, reason: 'malformed' };
  // The stored fingerprint must identify the stored scope: a record edited after approval is never trusted.
  if (approvalFingerprintOf(record.scope) !== record.approvalFingerprint) return { state: APPROVAL_STATE.INVALID, reason: 'fingerprint_mismatch' };
  // A recorded policy must be the one its approved scope defines: a policy edited after approval is never trusted.
  if (record.policy !== undefined && stableStringify(record.policy) !== stableStringify(approvalPolicyOf(record.scope))) return { state: APPROVAL_STATE.INVALID, reason: 'policy_mismatch' };
  return { state: 'present', record };
}

const listOf = (efforts) => (efforts?.length ? efforts.join(', ') : 'none');
const windowOf = (value) => (value ?? 'undeclared');

/**
 * The `declared_limits_changed` events: an authorized model whose provider sources now declare other limits (effort list or context
 * window) than at approval. Only models the composition still lists as candidates are compared: a model no longer offered declares
 * nothing now, and a seat on it is already checked by the seat rules. A record approved before the `declared` dimension has nothing to
 * compare and raises none.
 */
function declaredLimitEvents(approvedDeclared, preset, alternatives) {
  if (!approvedDeclared || typeof approvedDeclared !== 'object') return [];
  const events = [];
  for (const physicalKey of Object.keys(approvedDeclared).sort()) {
    const [provider, ...rest] = physicalKey.split('::');
    const modelId = rest.join('::');
    if (!candidateOf(preset ?? {}, provider, modelId)) continue;
    const approvedLimits = approvedDeclared[physicalKey] ?? {};
    const current = declaredLimitsFor(preset, provider, modelId);
    const changes = {};
    const details = [];
    if (stableStringify(approvedLimits.efforts ?? []) !== stableStringify(current.efforts)) {
      changes.efforts = { approved: [...(approvedLimits.efforts ?? [])], current: current.efforts };
      details.push(`declared efforts ${listOf(approvedLimits.efforts)} changed to ${listOf(current.efforts)}`);
    }
    if ((approvedLimits.contextWindow ?? null) !== current.contextWindow) {
      changes.contextWindow = { approved: approvedLimits.contextWindow ?? null, current: current.contextWindow };
      details.push(`declared context window ${windowOf(approvedLimits.contextWindow)} changed to ${windowOf(current.contextWindow)}`);
    }
    if (details.length) {
      const roles = new Set(Object.keys(alternatives ?? {}).filter((role) => Array.isArray(alternatives[role]) && alternatives[role].includes(physicalKey)));
      for (const seat of preset?.seats ?? []) {
        if (seat.available && physicalKeyOf(seat.provider, seat.modelId) === physicalKey) roles.add(seat.role);
      }
      events.push({ event: 'declared_limits_changed', physicalKey, roles: [...roles].sort(), changes, detail: `${physicalKey}: ${details.join('; ')}` });
    }
  }
  return events;
}

/**
 * Policy before seats: the per-role admission of a stored approval, the hard gate the composition applies BEFORE it seats anything
 * (buildDefaultTeamBootstrap `candidateAdmission`). A candidate is admitted for a role when the approval lists it among that role's authorized
 * alternatives, or when it is inside the approved policy (policyStanding: an authorized and approved provider, with an evidence tier the role admits).
 * A catalog addition therefore never reaches a seat unless the approved policy covers it for that role. `gapOf` names why a refused candidate is outside it.
 * @param {{scope?: object}|null} record the stored approval record (`readOfficialTeamApproval(...).record`); none admits everything
 * @param {{teamProviders?: string[]|null}} options
 * @returns {((role: string, model: {adapterId: string, modelId: string}, tier?: string|null) => boolean) & {gapOf: Function}}
 */
export function officialApprovalAdmission(record, { teamProviders = null } = {}) {
  const scope = record?.scope ?? {};
  const admit = (role, model, tier = null) => admissionOf(scope, { role, provider: model?.adapterId, modelId: model?.modelId, tier, teamProviders }).admitted;
  // Incumbent stickiness reads these: whether the approval itself lists the model among the role's authorized alternatives.
  admit.listed = (role, model) => admissionOf(scope, { role, provider: model?.adapterId, modelId: model?.modelId, teamProviders }).listed;
  admit.gapOf = (role, model, tier = null) => admissionOf(scope, { role, provider: model?.adapterId, modelId: model?.modelId, tier, teamProviders }).gap ?? 'evidence_insufficient';
  return admit;
}

/**
 * The ONE admission answer of an approval for one candidate in one role, read by the composition gate (officialApprovalAdmission) and by the seat check of
 * evaluateOfficialApproval, so a seat the gate leaves can never raise model_outside_authorized_set: it is admitted when the approval lists it among the
 * role's authorized alternatives, or when it is inside the approved policy (policyStanding: an authorized and approved provider, with the evidence tier
 * the role admits; `tier` is the evidence verdict of the candidate for the role, 'provisional' for a withheld seat).
 */
function admissionOf(scope, { role, provider, modelId, tier = null, teamProviders = null }) {
  const listed = (scope.alternatives?.[role] ?? []).includes(physicalKeyOf(provider, modelId));
  const standing = policyStanding({ approvedProviders: scope.providers ?? [], teamProviders, provider, role, tier });
  return { listed, admitted: listed || standing.inside, gap: standing.gap };
}

/**
 * The approval state against the composition read now (D-OD1). The seated configurations are checked against the approved scope and the
 * declared limits of every authorized model against the approved ones: quota, efforts within the authorized list, a pre-authorized
 * alternative and benchmark updates never make it stale by themselves; a changed declared effort list or context window does.
 */
export function evaluateOfficialApproval(stored, preset) {
  const compositionFingerprint = compositionFingerprintOf(preset);
  if (!stored || stored.state === APPROVAL_STATE.NONE) return { state: APPROVAL_STATE.NONE, compositionFingerprint };
  if (stored.state === APPROVAL_STATE.INVALID) return { state: APPROVAL_STATE.INVALID, reason: stored.reason, compositionFingerprint };
  const { record } = stored;
  const approved = record.scope;
  const current = approvalScopeOf(preset);
  const events = [];
  if (stableStringify(approved.policy) !== stableStringify(current.policy)) {
    events.push({ event: 'composition_policy_changed', detail: `approved under ${approved.policy?.version ?? 'unknown'}, current ${current.policy.version}` });
  }
  if (stableStringify(approved.constraints) !== stableStringify(current.constraints)) {
    events.push({ event: 'safety_constraint_changed', detail: 'the independence, billing, permission or limit constraints differ from the approved ones' });
  }
  const approvedRoles = new Map((approved.roles ?? []).map((row) => [row.role, row.responsibilities]));
  const currentRoles = new Map(current.roles.map((row) => [row.role, row.responsibilities]));
  for (const role of [...new Set([...approvedRoles.keys(), ...currentRoles.keys()])]) {
    if (stableStringify(approvedRoles.get(role) ?? null) !== stableStringify(currentRoles.get(role) ?? null)) {
      events.push({ event: 'role_responsibility_changed', role, detail: !approvedRoles.has(role) ? 'role added' : !currentRoles.has(role) ? 'role removed' : 'responsibilities differ' });
    }
  }
  const providers = new Set(approved.providers ?? []);
  const teamProviders = Array.isArray(preset?.teamProviders) ? preset.teamProviders : null;
  const policySubstitutions = [];
  for (const seat of (preset?.seats ?? []).filter((row) => row.available)) {
    const physicalKey = physicalKeyOf(seat.provider, seat.modelId);
    // The provider question has one answer (approval-authority.js providerAuthority): authorized (the team providers) and approved (this record).
    const provider = providerAuthority({ provider: seat.provider, teamProviders, approvedProviders: providers });
    if (!provider.inside) {
      events.push({ event: 'new_provider', role: seat.role, provider: seat.provider, physicalKey,
        detail: `${seat.provider} is not ${provider.authorized ? 'an approved provider' : 'an authorized team provider'}` });
      continue;
    }
    if (!(approved.alternatives?.[seat.role] ?? []).includes(physicalKey)) {
      // Stage 03A S23 (stage 02 L15 items 1, 2 and 4): the approval covers an eligibility policy, read through the same authority as the project
      // router. A model of an approved provider seated with its own qualifying evidence for the role (tier recommended) at an effort within its
      // own declared levels is inside the policy: a recorded substitution, not a stale approval. Anything else is outside it and still needs
      // reapproval (rule 2), with the gap named.
      const effort = seat.configuration?.effort ?? null;
      const levels = effortsFor(preset, seat.provider, seat.modelId);
      // S4: a tier the role admits (recommended; conditional for the responsibilities whose risk allows it) is the model's own evidence for it.
      // The same admission answer the composition gate used (admissionOf), at the seat's own tier: a withheld seat is provisional whatever its verdict was.
      const admission = admissionOf(approved, { role: seat.role, provider: seat.provider, modelId: seat.modelId, teamProviders,
        tier: seat.tier === 'provisional' ? 'provisional' : seat.evidence?.tier ?? seat.tier });
      const gap = admission.admitted && effort && !levels.includes(effort) ? 'effort_outside_declared_levels' : admission.gap;
      if (!gap) {
        policySubstitutions.push({ role: seat.role, physicalKey, rule: SUBSTITUTION_RULE.INSIDE_POLICY,
          detail: `${physicalKey} is not in the alternatives listed for ${seat.role} at approval, but it is inside the approved policy (an approved provider, its own qualifying evidence for the role, an effort within its own levels)` });
        continue;
      }
      events.push({ event: 'model_outside_authorized_set', role: seat.role, physicalKey, substitutionRule: SUBSTITUTION_RULE.OUTSIDE_POLICY, policyGap: gap,
        detail: `${physicalKey} is not in the authorized set of ${seat.role} (${(approved.alternatives?.[seat.role] ?? []).join(', ') || 'none'}) and is outside the approved policy (${gap})` });
      continue;
    }
    const effort = seat.configuration?.effort ?? null;
    const levels = approved.efforts?.[seat.role]?.[physicalKey] ?? [];
    if (effort && !levels.includes(effort)) {
      events.push({ event: 'effort_outside_authorized_limits', role: seat.role, physicalKey, effort, detail: `${effort} is outside the authorized efforts ${levels.join(', ') || 'none'}` });
    }
  }
  events.push(...declaredLimitEvents(approved.declared, preset, approved.alternatives));
  events.sort((a, b) => STALE_EVENTS.indexOf(a.event) - STALE_EVENTS.indexOf(b.event));
  return {
    state: events.length ? APPROVAL_STATE.STALE : APPROVAL_STATE.VALID, version: record.version, approvedAt: record.approvedAt ?? null,
    approvalFingerprint: record.approvalFingerprint, policyVersion: approved.policy?.version ?? null, presetVersion: record.presetVersion ?? null,
    compositionFingerprint, compositionFingerprintAtApproval: record.compositionFingerprint ?? null,
    compositionChanged: compositionFingerprint !== record.compositionFingerprint, staleEvents: events, grants: { ...APPROVAL_GRANTS },
    ...(policySubstitutions.length ? { policySubstitutions } : {}),
    // A candidate the approved policy does not cover was never seated: it is an unapplied proposal (needs reapproval), not a stale event.
    ...(preset?.proposals?.length ? { proposals: preset.proposals } : {}),
    policy: record.policy ?? approvalPolicyOf(approved), policySource: record.policy ? 'recorded' : 'derived_from_scope',
    compositionHistory: compositionHistoryOf(record)
  };
}

/** Writes the next version of the one approval record, atomically. The caller has already checked the previewed fingerprint. */
export async function writeOfficialTeamApproval(homeDir, { scope, approvalFingerprint, compositionFingerprint, presetVersion, now = Date.now }) {
  if (approvalFingerprintOf(scope) !== approvalFingerprint) throw new Error('The approval fingerprint does not identify the approved scope.');
  const previous = await readOfficialTeamApproval(homeDir);
  const version = previous.state === 'present' ? previous.record.version + 1 : 1;
  const approvedAt = new Date(now()).toISOString();
  // Stage 03A S26: the record names the policy it approves; the composition fingerprint of each version is kept as history.
  const compositionHistory = [...compositionHistoryOf(previous.state === 'present' ? previous.record : null), { version, approvedAt, compositionFingerprint }]
    .slice(-COMPOSITION_HISTORY_LIMIT);
  const record = { schema: OFFICIAL_TEAM_APPROVAL_SCHEMA, version, approvedAt, presetVersion: presetVersion ?? null,
    approvalFingerprint, compositionFingerprint, scope, policy: approvalPolicyOf(scope), compositionHistory, grants: { ...APPROVAL_GRANTS } };
  const path = officialTeamApprovalPath(homeDir);
  await mkdir(dirname(path), { recursive: true });
  await writeAtomicJson(path, record);
  return record;
}

/**
 * The official team as composed now plus its approval state, read-only: the same buildDefaultPreset `kairo team default` runs (persisted
 * evidence only, no process, no network, no write). `deps.officialTeam` (tests only) supplies the service, fixture evidence and user home.
 * Never throws: a composition failure is `{ preset: null, approval: { state, ... }, error }`.
 */
export async function readOfficialTeamState({ homeDir, env = process.env, now, activeHost = null }, deps = {}) {
  const stored = await readOfficialTeamApproval(homeDir);
  try {
    const { buildDefaultPreset } = await import('./default-preset.js');
    const options = deps.officialTeam ?? {};
    const service = options.getService ? await options.getService() : await accountService(homeDir, options.env ?? env, now);
    // Policy before seats: a stored approval filters the candidates before the composition seats them (a catalog addition never invalidates it).
    const preset = await buildDefaultPreset({ service, homeDir, env: options.env ?? env, userHome: options.userHome, activeHost, ...(options.evidence ?? {}),
      ...(stored.state === 'present' ? { approvalRecord: stored.record } : {}) });
    return { preset, approval: evaluateOfficialApproval(stored, preset) };
  } catch (error) {
    const approval = stored.state === APPROVAL_STATE.NONE ? { state: APPROVAL_STATE.NONE }
      : stored.state === APPROVAL_STATE.INVALID ? { state: APPROVAL_STATE.INVALID, reason: stored.reason }
        : { state: 'unverifiable', version: stored.record.version, approvalFingerprint: stored.record.approvalFingerprint, reason: 'the official team could not be composed to check the approval' };
    return { preset: null, approval, error: error?.message ?? String(error) };
  }
}

/** The account-scope service `kairo team default` composes on (no routing host, no cache write). */
async function accountService(homeDir, env, now) {
  const { createConversationService } = await import('./service.js');
  return createConversationService({ homeDir, env, accountScope: true, recoverRuns: async () => {}, writeRoutingInputCache: async () => {}, ...(now ? { now } : {}) });
}

/** The approval state in one line, for text output. */
export function approvalLine(approval) {
  if (!approval) return null;
  if (approval.state === APPROVAL_STATE.NONE) return 'approval: none (preview it with kairo team default approve; approving grants no launch, write or delivery permission)';
  if (approval.state === APPROVAL_STATE.INVALID) return `approval: invalid (${approval.reason}): the stored record is not trusted; approve again with kairo team default approve`;
  if (approval.state === APPROVAL_STATE.VALID) {
    return `approval: valid (version ${approval.version}, ${approval.approvalFingerprint}); composition ${approval.compositionFingerprint}${approval.compositionChanged ? ' (changed inside the approved scope)' : ''}; grants no launch, write or delivery permission`;
  }
  if (approval.state === APPROVAL_STATE.STALE) {
    return `approval: stale (${[...new Set(approval.staleEvents.map((event) => event.event))].join(', ')}): version ${approval.version} no longer covers the composition; preview and approve again with kairo team default approve`;
  }
  return `approval: ${approval.state}${approval.reason ? ` (${approval.reason})` : ''}`;
}
