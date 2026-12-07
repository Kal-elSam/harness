import { ROLE_REGISTRY } from "../intelligence/role-registry.js";
import { FLOOR_CAPABILITIES } from "./project-profile.js";
import { structuralWithheldReason } from "./default-team-bootstrap.js";
import { safeText } from "./operation-core.js";

// MA53: ONE normalized seat representation behind the team table, the cells, the dropped list and the forecast.
//
// Every catalog role is in exactly one state:
//   assigned     required, and the selector qualified a model for it
//   provisional  required, a model is shown but no capability evidence qualifies it: never launchable, never promoted here
//   unavailable  required, and no model is available: the selector's own reason is shown
//   dropped      not required, with the reason
// Pure functions, no I/O, no model call. The selector (buildAiTeam) stays the only place a model is chosen: this module
// reads what it returned (the stored projectTeam and unseatedRoles) and decides only whether a role is NEEDED.

/** The hard cap the selector enforces (HARD_MODEL_ROLE_CAP in model-intelligence.js): persistent seats per real model. */
export const MODEL_ROLE_CAP = 2;

export const SEAT_STATES = Object.freeze(["assigned", "provisional", "unavailable", "dropped"]);

const fold = text => String(text ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// Deterministic keyword rules, English and Spanish, accent-folded. No model call: the same goal always gives the same needs.
const IMPLEMENTATION_WORDS = [
  "implement(?:s|ed|ing)?", "add(?:s|ed|ing)?", "build(?:s|ing)?", "built", "creat(?:e|es|ed|ing)", "fix(?:es|ed|ing)?", "writ(?:e|es|ing)", "wrote",
  "develop(?:s|ed|ing)?", "code", "coding", "refactor(?:s|ed|ing)?",
  "implement(?:a|ar|e|ando|acion)", "agreg(?:a|ar|ue|ando)", "anad(?:e|ir|iendo)", "corrig(?:e|ir|iendo)", "correg(?:ir|ido|ida)", "corrij(?:a|o)", "cre(?:a|ar|e|ando)",
  "escrib(?:e|ir|iendo)", "escrit(?:o|a)", "constru(?:ye|ir|yendo)", "desarroll(?:a|ar|e|ando)", "program(?:a|ar|e|ando)", "arregl(?:a|ar|e|ando)"
];
const TESTING_WORDS = ["tests?", "testing", "tested", "testea\\w*", "pytest", "jest", "vitest", "mocha", "specs?", "tdd", "prueba", "pruebas", "probar", "unittest"];
const wordsOf = words => new RegExp(`\\b(?:${words.join("|")})\\b`, "gu");

/** What the task goal says about the work: whether code gets written and whether tests get created or run. */
export function deriveGoalNeeds(goal) {
  const text = fold(typeof goal === "string" ? goal : "");
  const implementation = [...new Set(text.match(wordsOf(IMPLEMENTATION_WORDS)) ?? [])];
  const testing = [...new Set(text.match(wordsOf(TESTING_WORDS)) ?? [])];
  return { implementation: implementation.length > 0, testing: testing.length > 0, matched: { implementation, testing } };
}

const quoted = words => words.slice(0, 3).map(word => `"${word}"`).join(", ");
const capabilitiesOf = (role, registry) => FLOOR_CAPABILITIES[role] ? [...FLOOR_CAPABILITIES[role]] : [...(registry[role]?.capabilities?.required ?? [])];

/**
 * Adds the roles the task goal needs to the role requirements the selector is asked to staff. A role already required is kept as it
 * is. A goal that asks for neither implementation nor tests (or no goal) changes nothing: the repository signals decide, as before.
 * @returns {{requirements: object[], additions: Array<{role: string, reason: string, conditional: boolean}>}}
 */
export function applyGoalNecessity(requirements, { goal = null, quality = {}, registry = ROLE_REGISTRY } = {}) {
  const needs = deriveGoalNeeds(goal);
  if (!needs.implementation && !needs.testing) return { requirements, additions: [] };
  const wanted = [];
  if (needs.implementation) {
    const words = quoted(needs.matched.implementation);
    wanted.push({ role: "Technical Lead", reason: "Baseline design analysis: the task goal asks for implementation.", conditional: false });
    wanted.push({ role: "Builder", reason: `The task goal asks for implementation (${words}): code will be written.`, conditional: false });
    wanted.push({ role: "Reviewer", reason: "Review applies once code exists: the task goal asks for implementation, so the new code needs independent review.", conditional: true });
    wanted.push({ role: "Quality Lead", reason: "Baseline verification strategy: implementation never approves its own quality.", conditional: false });
  }
  if (needs.testing || (needs.implementation && !quality?.testCommand)) {
    wanted.push({
      role: "Test Repro Runner", conditional: true,
      reason: needs.testing
        ? `The task goal asks for tests (${quoted(needs.matched.testing)}): the runner creates and runs them, even when no tests exist yet.`
        : "The task goal asks for implementation and no test command exists yet: the runner creates and runs tests, even though no tests exist yet."
    });
  }
  const present = new Set(requirements.map(entry => entry.role));
  const additions = wanted.filter(({ role }) => !present.has(role) && registry[role]);
  return {
    requirements: [...requirements, ...additions.map(({ role, reason, conditional }) => ({ role, capabilities: capabilitiesOf(role, registry), reason, source: "goal", ...(conditional ? { conditional } : {}) }))],
    additions
  };
}

/**
 * The need of every catalog role, from the three inputs this change reconciles: the requirements the selector is asked to staff
 * (profile floor, analyst, goal), the repository signal verdicts (SEAT_RULES: an evidence array keeps the role, a string drops it)
 * and the analyst's evidenced needs. A role is required when any of them requires it, otherwise it is dropped with its signal reason.
 * `requirements: null` is the plain signal-only proposal: an evidenced analyst need then also requires the role (as before).
 * @param {{catalog: Array<{role: string, cell: string}>, requirements?: object[]|null, verdicts: Record<string, string[]|string>, analystNeeds?: Map<string, object>}} args
 * @returns {Array<{role: string, cell: string, required: boolean, source: string, conditional: boolean, reasons: string[]}>}
 */
export function buildNecessity({ catalog, requirements = null, verdicts, analystNeeds = new Map() }) {
  return catalog.map(({ role, cell }) => {
    const requirement = requirements?.find(entry => entry.role === role) ?? null;
    const verdict = verdicts[role];
    const keeps = Array.isArray(verdict);
    const need = analystNeeds.get(role) ?? null;
    const required = Boolean(requirement) || keeps || (requirements === null && need !== null);
    if (!required) return { role, cell, required: false, source: "signal", conditional: false, reasons: [String(verdict)] };
    const reasons = keeps ? [...verdict] : [];
    if (requirement?.reason && !reasons.includes(requirement.reason)) reasons.push(requirement.reason);
    if (need) reasons.push(`analyst: ${need.reason ?? "recommended"} (${need.evidence.join(", ")})`);
    if (requirement && !keeps) reasons.push(`repository signals alone would not require it (${verdict}); the team formation requires it`);
    const source = requirement?.source ?? (keeps ? "signal" : need ? "analyst" : "profile");
    return { role, cell, required: true, source, conditional: requirement?.conditional === true, reasons };
  });
}

const DEFAULT_ROLES = () => Object.entries(ROLE_REGISTRY).filter(([, entry]) => entry.catalog === "default" && entry.escalationOnly !== true).map(([role, entry]) => ({ role, cell: entry.cell }));
const TRANSITORY = new Set(["Project Analyst", "Orchestrator"]);

/**
 * The necessity of a STORED strategy that carries no `proposal.necessity` (a draft written before this change): what the team already
 * seats or lists as unseated is required, so is what the stored proposal cells claim, and so is what the stored goal asks for.
 * What the stored proposal dropped stays dropped unless one of those requires it. Without a proposal and a goal nothing else is invented.
 */
export function legacyNecessity(strategy) {
  const proposal = Array.isArray(strategy?.proposal?.cells) ? strategy.proposal : null;
  const team = new Set([...(strategy?.projectTeam ?? []), ...(strategy?.unseatedRoles ?? [])].map(entry => entry.role).filter(role => !TRANSITORY.has(role)));
  const claimed = new Map((proposal?.seats ?? []).map(seat => [seat.role, seat]));
  const dropped = new Map((proposal?.dropped ?? []).map(entry => [entry.role, entry]));
  const needs = deriveGoalNeeds(strategy?.projectGoal);
  const goalRoles = new Map();
  if (needs.implementation) {
    goalRoles.set("Technical Lead", { conditional: false, reason: "Baseline design analysis: the stored task goal asks for implementation." });
    goalRoles.set("Builder", { conditional: false, reason: `The stored task goal asks for implementation (${quoted(needs.matched.implementation)}): code will be written.` });
    goalRoles.set("Reviewer", { conditional: true, reason: "Review applies once code exists: the stored task goal asks for implementation, so the new code needs independent review." });
    goalRoles.set("Quality Lead", { conditional: false, reason: "Baseline verification strategy: implementation never approves its own quality." });
  }
  if (needs.testing || needs.implementation) goalRoles.set("Test Repro Runner", { conditional: true, reason: "The stored task goal asks for tests or code: the runner creates and runs tests, even when no tests exist yet." });
  const floorReason = role => strategy?.analysisInputs?.roleRequirements?.find(entry => entry.role === role)?.reason || null;
  const catalog = DEFAULT_ROLES();
  const known = new Set(catalog.map(entry => entry.role));
  const everything = [...catalog, ...[...team].filter(role => !known.has(role)).map(role => ({ role, cell: ROLE_REGISTRY[role]?.cell ?? null }))];
  const entries = [];
  for (const { role, cell } of everything) {
    const goal = goalRoles.get(role);
    if (team.has(role)) entries.push({ role, cell, required: true, source: "team", conditional: goal?.conditional === true, reasons: [...(claimed.get(role)?.evidence ?? []), ...(floorReason(role) ? [floorReason(role)] : []), ...(goal ? [goal.reason] : [])] });
    else if (claimed.has(role) || goal) entries.push({ role, cell: claimed.get(role)?.cell ?? cell, required: true, source: goal ? "goal" : "signal", conditional: goal?.conditional === true, reasons: [...(claimed.get(role)?.evidence ?? []), ...(goal ? [goal.reason] : [])] });
    else if (dropped.has(role)) entries.push({ role, cell: dropped.get(role).cell ?? cell, required: false, source: "signal", conditional: false, reasons: [dropped.get(role).reason] });
  }
  return entries;
}

const modelOf = ref => ref ? { adapterId: ref.adapterId ?? null, modelId: ref.modelId ?? null, displayName: ref.displayName ?? null } : null;
const modelKeyOf = ref => `${ref.adapterId}::${ref.modelId}`;

/** Provider text and identifiers never reach approval or team show output: identifiers, addresses, paths and links are removed and the length is bounded. */
const REASON_MAX = 200;
const REASON_REDACTIONS = [
  [/\s*\((?=[^)]*\b(?:org|organization|account|acct|user|request|email)\b)[^)]*\)/gi, ''],
  [/https?:\/\/\S+/gi, '[link]'],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[address]'],
  [/\b(?:organization|org|account|acct|user|usr|request|req|session|trace)[\s_-]*(?:id)?\s*[:=#]?\s*[A-Za-z0-9][\w-]{3,}/gi, '[id]'],
  [/\b(?:org|acct|usr|req|user|sess)_[A-Za-z0-9-]{4,}/gi, '[id]'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]']
];
export function sanitizeReason(value) {
  if (typeof value !== 'string') return '';
  let text = value;
  for (const [pattern, replacement] of REASON_REDACTIONS) text = text.replace(pattern, replacement);
  text = safeText(text) ?? '';
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 3)}...` : text;
}

function provisionalCause(entry) {
  const gap = entry.evidenceGap?.capability ? entry.evidenceGap : null;
  // Only the explicit markers withhold a stored seat. A `fallback` decision on a stored seat describes the unavailable leader the usable
  // fallback model replaced, not a missing aptitude, so it is not read here (the default team reads it on the raw selector entry).
  const structural = structuralWithheldReason({ standard: entry.standard, model: entry.model });
  if (structural === "standard_list_without_aptitude") return `standard team list ${entry.standard?.version ?? ""}: the seat is not backed by capability evidence`.replace("  ", " ");
  if (structural === "capability_unscored") return "the model has no capability scores for this role";
  if (gap) return gap.kind === "unmeasured" ? `no evidence source measures ${gap.capability}: the seat is not backed by evidence in it` : `evidence gap in ${gap.capability}: ${sanitizeReason(gap.reason) || "no reason recorded"}`;
  return null;
}

/**
 * The composition: every needed role in one state, from the necessity and the stored team. A role the team seats or lists as
 * unseated is required whatever a stale necessity said. Provisional seats are marked `launchable: false`; nothing here grants a launch.
 * @param {{necessity: object[], strategy: object|null}} args
 * @returns {{seats: object[], transitory: object|null, modelLoad: Record<string, string[]>, violations: object[]}}
 */
export function composeSeats({ necessity, strategy }) {
  const team = new Map((strategy?.projectTeam ?? []).filter(entry => !TRANSITORY.has(entry.role)).map(entry => [entry.role, entry]));
  const unseated = new Map((strategy?.unseatedRoles ?? []).map(entry => [entry.role, entry]));
  const known = new Set(necessity.map(entry => entry.role));
  const entries = [...necessity, ...[...team.keys(), ...unseated.keys()].filter(role => !known.has(role))
    .map(role => ({ role, cell: ROLE_REGISTRY[role]?.cell ?? null, required: true, source: "team", conditional: false, reasons: [] }))];
  const seats = entries.map(entry => {
    const base = { role: entry.role, cell: entry.cell, necessity: { required: entry.required || team.has(entry.role) || unseated.has(entry.role), source: entry.source, conditional: entry.conditional, reasons: entry.reasons } };
    const seat = team.get(entry.role);
    if (!base.necessity.required) return { ...base, state: "dropped", reasons: entry.reasons, model: null, provider: null };
    if (!seat?.model || seat.assignmentState === "blocked") {
      // The selector's own text (a seat reason or the unseated reason) is provider text: it is listed apart so the printer can sanitize it.
      const selectorReason = seat?.reason ?? unseated.get(entry.role)?.reason ?? null;
      const reasons = [selectorReason ?? "Needed, but the team formation did not seat it: no model was evaluated for this role in this draft. Run kairo team analyze to form it."];
      return { ...base, state: "unavailable", reasons, selectorReasons: selectorReason ? [selectorReason] : [], model: null, provider: null, launchable: false };
    }
    const cause = provisionalCause(seat);
    const common = { ...base, model: modelOf(seat.model), provider: seat.model.adapterId ?? null,
      source: seat.standard ? "standard-list" : seat.assignmentSource ?? "recommended", confidence: seat.decisionEvidence?.confidence ?? null };
    return cause ? { ...common, state: "provisional", reasons: [cause, ...(seat.reason ? [seat.reason] : [])], selectorReasons: seat.reason ? [seat.reason] : [], launchable: false } : { ...common, state: "assigned", reasons: [] };
  });
  const modelLoad = {};
  for (const seat of seats) if (seat.model && ["assigned", "provisional"].includes(seat.state)) (modelLoad[modelKeyOf(seat.model)] ??= []).push(seat.role);
  const violations = Object.entries(modelLoad).filter(([, roles]) => roles.length > MODEL_ROLE_CAP).map(([model, roles]) => ({ model, roles, cap: MODEL_ROLE_CAP }));
  const analyst = strategy?.bootstrapAnalyst;
  // The Project Analyst is transitory: it runs the analysis once, holds no persistent seat and is counted apart from the cap.
  const transitory = analyst ? { role: "Project Analyst", transitory: true, model: modelOf(analyst), provider: analyst.adapterId ?? null } : null;
  return { seats, transitory, modelLoad, violations };
}

/** The composition of a stored strategy: its persisted necessity, or the one reconstructed from the team, the proposal and the goal. */
export function seatCompositionOf(strategy) {
  return composeSeats({ necessity: Array.isArray(strategy?.proposal?.necessity) ? strategy.proposal.necessity : legacyNecessity(strategy), strategy });
}

/**
 * The forecast removes dropped roles only. A currently unavailable role can recover in a future quota window,
 * and a stored plan may name roles older than the proposal.
 */
export function forecastView(phasePlan, composition) {
  if (!phasePlan || !composition?.seats?.length) return phasePlan;
  const dropped = new Set(composition.seats.filter(seat => seat.state === "dropped").map(seat => seat.role));
  const keep = team => (team ?? []).filter(entry => !dropped.has(entry.role));
  return { ...phasePlan, idealTeam: keep(phasePlan.idealTeam), phases: (phasePlan.phases ?? []).map(phase => ({ ...phase, team: keep(phase.team) })) };
}

/**
 * The proposal as printed: its dropped list, seats and cells follow the composition, so a role is never listed as a seat and as dropped.
 * Seats the composition marks provisional or unavailable carry that state for the printer. A proposal without cells (a pending-proposal
 * origin record) is returned untouched.
 */
export function reconcileProposal(proposal, composition) {
  if (!proposal || !Array.isArray(proposal.cells) || !composition?.seats?.length) return proposal;
  const bySeat = new Map(composition.seats.map(seat => [seat.role, seat]));
  const live = role => bySeat.get(role)?.state !== "dropped";
  const existing = new Map((proposal.seats ?? []).map(seat => [seat.role, seat]));
  const seats = (proposal.seats ?? []).filter(seat => seat.extends || live(seat.role) || !bySeat.has(seat.role))
    .map(seat => ({ ...seat, ...(bySeat.has(seat.role) && bySeat.get(seat.role).state !== "assigned" ? { state: bySeat.get(seat.role).state, stateReasons: bySeat.get(seat.role).reasons } : {}) }));
  for (const seat of composition.seats) {
    if (seat.state === "dropped" || existing.has(seat.role)) continue;
    seats.push({ role: seat.role, cell: seat.cell, source: seat.necessity.source, specialties: [], evidence: seat.necessity.reasons,
      ...(seat.state !== "assigned" ? { state: seat.state, stateReasons: seat.reasons } : {}) });
  }
  const cells = (proposal.cells ?? []).map(cell => ({ ...cell, seats: cell.seats.filter(role => seats.some(seat => seat.role === role)) }));
  for (const seat of seats) {
    if (seat.extends || cells.some(cell => cell.seats.includes(seat.role))) continue;
    let cell = cells.find(entry => entry.name === seat.cell);
    if (!cell) cells.push(cell = { id: seat.cell, name: seat.cell, source: "default", seats: [], evidence: [] });
    cell.seats = [...cell.seats, seat.role];
    if (cell.source === "default") cell.evidence = [...(cell.evidence ?? []), `${seat.role}: ${seat.evidence?.[0] ?? "mapped work"}`];
  }
  const dropped = composition.seats.filter(seat => seat.state === "dropped").map(seat => ({ role: seat.role, cell: seat.cell, reason: seat.reasons[0] }));
  return { ...proposal, seats, cells: cells.filter(cell => cell.seats.length), dropped };
}
