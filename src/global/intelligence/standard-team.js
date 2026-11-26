import { readFileSync } from "node:fs";
import { ROLE_REGISTRY } from "./role-registry.js";
import { catalogRowBillingGate } from "./billing-policy.js";

/**
 * S6: the standard team. A role-keyed, versioned and dated set of ordered model preference lists, maintained by
 * the Kairo maintainers and shipped inside the package (standard-team.json, rebuilt at each release by
 * scripts/build-standard-team.mjs). It carries Kairo's own selection only: no scores, no benchmark names, no
 * third-party data. The selector consults it only for a role that evidence cannot seat.
 */
export const STANDARD_TEAM_SCHEMA_VERSION = 1;
export const STANDARD_TEAM_FILE = new URL("./standard-team.json", import.meta.url);

/**
 * Every standard-eligible role of the registry can be listed; the orchestrator is the host session and is not a team role.
 * Roles whose catalog is "available" (unseated responsibilities a composer may add on demand) are excluded: the standard team
 * gives no default model to a role that is not a default seat.
 */
export const standardTeamRoleIds = () => Object.keys(ROLE_REGISTRY).filter(role => ROLE_REGISTRY[role].catalog !== "available");

/**
 * Validates a parsed standard team document. Unknown role ids, malformed entries, duplicate candidates and an
 * unsupported schema version are reported, never silently accepted.
 * @param {unknown} document
 * @param {{ roles?: string[] }} [options] role ids the document may name (defaults to the role registry)
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateStandardTeam(document, { roles = standardTeamRoleIds() } = {}) {
  const errors = [];
  if (!document || typeof document !== "object" || Array.isArray(document)) return { valid: false, errors: ["the standard team must be an object"] };
  if (document.schemaVersion !== STANDARD_TEAM_SCHEMA_VERSION) {
    errors.push(`unsupported schemaVersion ${JSON.stringify(document.schemaVersion)}; expected ${STANDARD_TEAM_SCHEMA_VERSION}`);
  }
  for (const field of ["version", "generatedAt", "source"]) {
    if (typeof document[field] !== "string" || !document[field].trim()) errors.push(`${field} must be a non-empty string`);
  }
  if (typeof document.generatedAt === "string" && Number.isNaN(Date.parse(document.generatedAt))) errors.push("generatedAt must be a date");
  if (!document.roles || typeof document.roles !== "object" || Array.isArray(document.roles)) {
    errors.push("roles must be an object keyed by role id");
    return { valid: false, errors };
  }
  const known = new Set(roles);
  for (const [role, list] of Object.entries(document.roles)) {
    if (!known.has(role)) { errors.push(`unknown role id ${JSON.stringify(role)}`); continue; }
    if (!Array.isArray(list)) { errors.push(`${role}: the preference list must be an array`); continue; }
    const seen = new Set();
    list.forEach((entry, index) => {
      const valid = entry && typeof entry === "object" && !Array.isArray(entry)
        && typeof entry.adapterId === "string" && entry.adapterId && typeof entry.modelId === "string" && entry.modelId;
      if (!valid) { errors.push(`${role}[${index}]: an entry needs a non-empty adapterId and modelId`); return; }
      const key = `${entry.adapterId}::${entry.modelId}`;
      if (seen.has(key)) errors.push(`${role}[${index}]: duplicate candidate ${key}`);
      seen.add(key);
    });
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Returns the validated document or throws an error whose `code` is `standard_team_invalid` and whose message lists
 * every problem. Used for injected lists and for the shipped file alike.
 */
export function normalizeStandardTeam(document, options) {
  const { valid, errors } = validateStandardTeam(document, options);
  if (!valid) throw Object.assign(new Error(`Invalid standard team: ${errors.join("; ")}`), { code: "standard_team_invalid", errors });
  return document;
}

/** Reads and validates a standard team file. Synchronous; `read` and `path` are injectable for tests. */
export function loadStandardTeam({ path = STANDARD_TEAM_FILE, read = readFileSync, roles } = {}) {
  let document;
  try { document = JSON.parse(read(path, "utf8")); }
  catch (error) { throw Object.assign(new Error(`Invalid standard team: the file cannot be read as JSON (${error.message})`), { code: "standard_team_invalid", errors: [error.message] }); }
  return normalizeStandardTeam(document, { roles });
}

let shipped = null;
/** The standard team shipped with this package, read once per process and cached. */
export function shippedStandardTeam() {
  shipped ??= loadStandardTeam();
  return shipped;
}

/** An explicit `standardTeam` option wins; `null` switches the standard team off; absent means the shipped list. */
export function resolveStandardTeamOption(option) {
  if (option === null) return null;
  return normalizeStandardTeam(option ?? shippedStandardTeam());
}

const keyOf = model => `${model.adapterId}::${model.modelId}`;

/**
 * The ordered candidates of a role that exist in the selection's model list. List order is preserved; a listed model the
 * selection does not hold is skipped for the next one. Pure.
 * @param {object|null} list a validated standard team
 * @param {string} role
 * @param {Array<{adapterId: string, modelId: string}>} models
 * @param {{generationExcluded?: Set<string>|null}} [gates] `generationExcluded`: the `adapterId::modelId` keys the generation policy
 *   (slice 10) excludes from ordinary selection; such a model is never a standard candidate. Absent: no generation gate (as before).
 * @returns {Array<object>} models of the selection, in list order
 */
export function standardCandidates(list, role, models, { generationExcluded = null } = {}) {
  const entries = list?.roles?.[role];
  if (!Array.isArray(entries) || !entries.length) return [];
  const available = new Map();
  for (const model of models ?? []) if (!available.has(keyOf(model))) available.set(keyOf(model), model);
  // Billing (slice 1) and generation (slice 10) at read time: a listed model billing does not admit, or a superseded model the generation
  // policy excludes, is skipped; the shipped list itself is unchanged (its rows are rebuilt only at a release build).
  return entries.map(entry => available.get(keyOf(entry)))
    .filter(model => model && !catalogRowBillingGate(model) && !generationExcluded?.has(keyOf(model)));
}

/** True when the list names this role at all, whether or not the selection holds any of its models. */
export const standardListCoversRole = (list, role) => (list?.roles?.[role]?.length ?? 0) > 0;

/** The marker stored on a standard seat: the list version it came from, fixed at formation. */
export const standardSeatMarker = list => ({ version: list.version, generatedAt: list.generatedAt });

/** Why evidence could not seat a role the standard team then seated; one clause each, named by the cause the assignment knows. */
export const STANDARD_FALLBACK_CAUSES = Object.freeze({
  noEvidence: "no model with usable evidence clears this role's floor",
  independence: "no evidence model on a provider other than the Builder's clears this role's floor",
  unavailable: "the evidence model for this role is on a provider that is not available or accessible",
  modelCap: "no evidence candidate fits under the model cap"
});

export const standardSeatReason = (role, modelId, marker, cause = STANDARD_FALLBACK_CAUSES.noEvidence) =>
  `Standard team list ${marker.version} (${marker.generatedAt}) seats ${modelId} for ${role}: ${cause}. Provisional and not backed by evidence.`;

export const noStandardCandidateReason = role => `No accessible standard candidate exists for ${role}.`;
