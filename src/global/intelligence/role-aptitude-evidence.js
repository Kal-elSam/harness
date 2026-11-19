// Owned role-aptitude evidence store (E1 + E4 provenance). Separate from
// AA/benchmark CapabilityRegistry. lastAttempt and validatedVerdict are
// distinct heads per (adapterId, modelId, accountKey, role, probeId, probeVersion).
// The in-memory API stays synchronous; persistent callers await flush at their
// async boundary before reporting completion.
import { createHash } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { harnessHomePaths, resolveHomeDir } from "../paths.js";
import { writeAtomicJson } from "../runtime/write-atomic-json.js";
import { sessionLinkProblem } from "../runtime/provider-session.js";

/**
 * @typedef {"pending"|"pass"|"fail"|"error"} RoleAptitudeVerdict
 * @typedef {"synthetic"|"operational"|"unknown"} RoleAptitudeOrigin
 * @typedef {{
 *   adapterId: string,
 *   modelId: string,
 *   accountKey?: string|null,
 *   role: string,
 *   probeId: string,
 *   probeVersion: string,
 *   verdict: RoleAptitudeVerdict,
 *   origin?: RoleAptitudeOrigin,
 *   executionKind?: string|null,
 *   modelContext?: string|null,
 *   startedAt?: string|null,
 *   finishedAt?: string|null,
 *   durationMs?: number|null,
 *   tokens?: number|null,
 *   cost?: number|null,
 *   error?: string|null,
 *   failedChecks?: string[],
 *   artifactRefs?: string[],
 *   validatorId?: string|null,
 *   validatorVersion?: string|null,
 *   identity?: RoleAptitudeIdentity
 * }} RoleAptitudeAttempt
 */

/**
 * Additive identity of a NEW attempt. Rows stored before this field existed simply have no `identity`; reading never
 * synthesizes one and nothing infers equivalence between model ids from it.
 *   requestedModelId    the model id Kairo asked the CLI to run;
 *   servedModelId       the model the provider itself reported, or null (never copied from requestedModelId);
 *   identitySource      "provider_output" | "bridge_receipt" when servedModelId is confirmed, otherwise "none";
 *   identityConfidence  "confirmed" (reliable provider confirmation) | "unconfirmed";
 *   provider, adapterVersion (null when the adapter declares none), probeId, probeVersion;
 *   identityCondition (optional, additive): the identity capability declared for the adapter ({ source|null, version }) and
 *   the digest of the probe contract in force when the attempt ran. Planners compare it with the current condition to tell
 *   whether another probe could bring new identity information; a row without it is never reinterpreted.
 *   sessionRef (optional, additive, private): traceability link to the provider session of the attempt, { adapterId, runId, threadId|null,
 *   threadIdState: captured|conflict|invalid, providerCliVersion|null, providerCliVersionSource: "probe"|null }. It is never evidence of the
 *   served model and never feeds identityConfidence, identityPermitsApproval, state or planner output; rows without it are never reinterpreted.
 * @typedef {{
 *   requestedModelId: string, servedModelId: string|null, identitySource: "provider_output"|"bridge_receipt"|"none",
 *   identityConfidence: "confirmed"|"unconfirmed", provider: string, adapterVersion: string|null, probeId: string, probeVersion: string
 * }} RoleAptitudeIdentity
 */
const CONFIRMING_SOURCES = new Set(["provider_output", "bridge_receipt"]);
const nonEmpty = value => typeof value === "string" && value.trim() !== "";

/**
 * Build the identity of one attempt. `served` is `{ servedModelId, identitySource }` as reported by the adapter; it counts
 * only with a recognised confirming source and a non-empty string id. Anything else leaves servedModelId null.
 */
export function buildAttemptIdentity({ requestedModelId, provider, adapterVersion = null, probeId, probeVersion, served = null, sessionRef = null }) {
  const confirmed = served && typeof served === "object" && nonEmpty(served.servedModelId) && CONFIRMING_SOURCES.has(served.identitySource);
  // An adapter-reported link joins the row only when it is canonical; anything else is dropped so a bad value never loses the attempt.
  const link = sessionRef && typeof sessionRef === "object" && !Array.isArray(sessionRef) ? { ...sessionRef, adapterId: provider } : null;
  return {
    requestedModelId,
    servedModelId: confirmed ? served.servedModelId : null,
    identitySource: confirmed ? served.identitySource : "none",
    identityConfidence: confirmed ? "confirmed" : "unconfirmed",
    provider,
    adapterVersion: nonEmpty(adapterVersion) ? adapterVersion : null,
    probeId,
    probeVersion: String(probeVersion),
    ...(link && sessionRefProblem(link) === null ? { sessionRef: canonicalSessionRef(link) } : {})
  };
}

const RUN_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SESSION_REF_KEYS = ["adapterId", "runId", "threadId", "threadIdState", "providerCliVersion", "providerCliVersionSource"];
const canonicalSessionRef = ref => Object.fromEntries(SESSION_REF_KEYS.map(key => [key, ref[key]]));

/** Why `ref` is not a canonical sessionRef, or null. Strict: exactly the known keys, a bounded run id, the shared link rules. */
function sessionRefProblem(ref) {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return "not an object";
  if (Object.keys(ref).some(key => !SESSION_REF_KEYS.includes(key))) return "unknown key";
  if (!nonEmpty(ref.adapterId) || ref.adapterId.length > 64) return "adapterId";
  if (typeof ref.runId !== "string" || !RUN_ID_SHAPE.test(ref.runId)) return "runId";
  const { adapterId, runId, ...link } = ref;
  return sessionLinkProblem(link);
}

/**
 * Whether a row's identity allows its pass to count as approval: always for a historical row (no `identity`, never
 * reinterpreted), otherwise only a provider-confirmed served model equal to the requested one.
 * @param {RoleAptitudeIdentity|undefined|null} identity
 */
export function identityPermitsApproval(identity) {
  if (!identity) return true;
  return identity.identityConfidence === "confirmed" && identity.servedModelId === identity.requestedModelId;
}

/** Throws unless `identity` is a complete, self-consistent identity object (no coercion, no repair). */
function assertIdentity(identity) {
  const fail = why => { throw new Error(`role-aptitude-evidence: invalid identity (${why})`); };
  if (!identity || typeof identity !== "object" || Array.isArray(identity)) fail("not an object");
  for (const key of ["requestedModelId", "provider", "probeId", "probeVersion"]) if (!nonEmpty(identity[key])) fail(key);
  if (identity.adapterVersion !== null && !nonEmpty(identity.adapterVersion)) fail("adapterVersion");
  if (identity.identityCondition !== undefined) {
    const condition = identity.identityCondition;
    if (!condition || typeof condition !== "object" || Array.isArray(condition)) fail("identityCondition");
    if (condition.source !== null && !nonEmpty(condition.source)) fail("identityCondition.source");
    if (!nonEmpty(condition.version)) fail("identityCondition.version");
    if (condition.contractDigest !== undefined && !nonEmpty(condition.contractDigest)) fail("identityCondition.contractDigest");
  }
  if (identity.sessionRef !== undefined) {
    const problem = sessionRefProblem(identity.sessionRef);
    if (problem) fail(`sessionRef ${problem}`);
  }
  if (identity.identityConfidence === "confirmed") {
    if (!nonEmpty(identity.servedModelId) || !CONFIRMING_SOURCES.has(identity.identitySource)) fail("confirmed without a served model and source");
  } else if (identity.identityConfidence === "unconfirmed") {
    if (identity.servedModelId !== null || identity.identitySource !== "none") fail("unconfirmed with a served model or source");
  } else fail("identityConfidence");
  return identity;
}

const VALIDATED_VERDICTS = new Set(["pass", "fail"]);
const ORIGINS = new Set(["synthetic", "operational", "unknown"]);

function normalizeAccountKey(accountKey) {
  if (accountKey == null || accountKey === "") return "default";
  return String(accountKey);
}

function evidenceKey({ adapterId, modelId, accountKey, role, probeId, probeVersion }) {
  return `${adapterId}::${modelId}::${normalizeAccountKey(accountKey)}::${role}::${probeId}::${probeVersion}`;
}

/** @param {RoleAptitudeAttempt} attempt */
function cloneAttempt(attempt) {
  return {
    adapterId: attempt.adapterId,
    modelId: attempt.modelId,
    accountKey: normalizeAccountKey(attempt.accountKey),
    role: attempt.role,
    probeId: attempt.probeId,
    probeVersion: attempt.probeVersion,
    verdict: attempt.verdict,
    origin: ORIGINS.has(attempt.origin) ? attempt.origin : "unknown",
    executionKind: attempt.executionKind ?? null,
    modelContext: attempt.modelContext ?? null,
    startedAt: attempt.startedAt ?? null,
    finishedAt: attempt.finishedAt ?? null,
    durationMs: attempt.durationMs ?? null,
    tokens: Number.isFinite(attempt.tokens) && attempt.tokens >= 0 ? attempt.tokens : null,
    cost: attempt.cost ?? null,
    error: attempt.error ?? null,
    failedChecks: Array.isArray(attempt.failedChecks) ? attempt.failedChecks.map(failedCheckName).filter(Boolean).slice(0, 10) : [],
    artifactRefs: Array.isArray(attempt.artifactRefs) ? [...attempt.artifactRefs] : [],
    validatorId: attempt.validatorId ?? null,
    validatorVersion: attempt.validatorVersion ?? null,
    ...(attempt.identity == null ? {} : { identity: { ...attempt.identity, ...(attempt.identity.sessionRef ? { sessionRef: { ...attempt.identity.sessionRef } } : {}) } })
  };
}

/** @param {RoleAptitudeAttempt} validated */
function labelForValidated(validated) {
  const source = validated.origin === "operational"
    ? "operativa"
    : validated.origin === "synthetic"
      ? "sintética (no habilita producción)"
      : "origen desconocido";
  if (validated.verdict === "pass") {
    return `Evidencia propia: apto (${validated.probeId} v${validated.probeVersion}, ${source})`;
  }
  return `No superó la prueba ${validated.probeId} (${source})`;
}

/**
 * Whether a validated verdict may admit a real model into owned-evidence
 * competition. Labeling origin operational is not enough — only a
 * real-bridge executionKind enables production. Synthetic/unknown/test-double
 * never enable (unless allowSynthetic for offline harnesses).
 * @param {RoleAptitudeAttempt|null|undefined} attempt
 * @param {{ allowSynthetic?: boolean }} [options]
 */
export function isProductionEnablingEvidence(attempt, options = {}) {
  if (!attempt || attempt.verdict !== "pass") return false;
  if (attempt.origin === "operational" && attempt.executionKind === "real-bridge") return true;
  if (options.allowSynthetic === true && attempt.origin === "synthetic") return true;
  return false;
}

/**
 * In-memory owned-evidence store.
 */
export function createRoleAptitudeEvidenceStore() {
  /** @type {Map<string, {history: RoleAptitudeAttempt[], lastAttempt: RoleAptitudeAttempt|null, validatedVerdict: RoleAptitudeAttempt|null}>} */
  const entries = new Map();

  function entryFor(keyParts) {
    const key = evidenceKey(keyParts);
    let entry = entries.get(key);
    if (!entry) {
      entry = { history: [], lastAttempt: null, validatedVerdict: null };
      entries.set(key, entry);
    }
    return entry;
  }

  function keyPartsFrom(identity, role, probeId, probeVersion, accountKey) {
    return {
      adapterId: identity.adapterId,
      modelId: identity.modelId,
      accountKey: accountKey ?? identity.accountKey,
      role,
      probeId,
      probeVersion
    };
  }

  return {
    /** @param {RoleAptitudeAttempt} attempt */
    recordAttempt(attempt) {
      if (!attempt?.adapterId || !attempt?.modelId || !attempt?.role || !attempt?.probeId || !attempt?.probeVersion) {
        throw new Error("role-aptitude-evidence: attempt missing identity or probe fields");
      }
      if (!["pending", "pass", "fail", "error"].includes(attempt.verdict)) {
        throw new Error(`role-aptitude-evidence: invalid verdict "${attempt.verdict}"`);
      }
      if (attempt.identity != null) assertIdentity(attempt.identity);
      const stored = cloneAttempt(attempt);
      const entry = entryFor(stored);
      entry.history.push(stored);
      entry.lastAttempt = stored;
      if (VALIDATED_VERDICTS.has(stored.verdict)) {
        entry.validatedVerdict = stored;
      }
      return cloneAttempt(stored);
    },

    getLastAttempt(keyParts) {
      const entry = entries.get(evidenceKey(keyParts));
      return entry?.lastAttempt ? cloneAttempt(entry.lastAttempt) : null;
    },

    getValidatedVerdict(keyParts) {
      const entry = entries.get(evidenceKey(keyParts));
      return entry?.validatedVerdict ? cloneAttempt(entry.validatedVerdict) : null;
    },

    /**
     * Validated pass that may enable production competition for this exact
     * account/probe version. Synthetic/unknown never qualify unless explicitly allowed.
     */
    getProductionEnablingPass(keyParts, options = {}) {
      const validated = this.getValidatedVerdict(keyParts);
      return isProductionEnablingEvidence(validated, options) ? validated : null;
    },

    listHistory(keyParts) {
      const entry = entries.get(evidenceKey(keyParts));
      if (!entry) return [];
      return entry.history.map(cloneAttempt);
    },

    projectRoleEvidence(identity, role, probeId, probeVersion, accountKey = null) {
      const keyParts = keyPartsFrom(identity, role, probeId, probeVersion, accountKey);
      const entry = entries.get(evidenceKey(keyParts));
      const validated = entry?.validatedVerdict ? cloneAttempt(entry.validatedVerdict) : null;
      const lastAttempt = entry?.lastAttempt ? cloneAttempt(entry.lastAttempt) : null;

      if (validated) {
        return {
          status: validated.verdict,
          labelEs: labelForValidated(validated),
          validated,
          lastAttempt,
          productionEnabling: isProductionEnablingEvidence(validated)
        };
      }

      if (lastAttempt?.verdict === "error") {
        return {
          status: "error",
          labelEs: "Evaluación interrumpida — sigue pendiente",
          validated: null,
          lastAttempt,
          productionEnabling: false
        };
      }

      return {
        status: "pending",
        labelEs: "Sin evidencia propia aún",
        validated: null,
        lastAttempt,
        productionEnabling: false
      };
    }
  };
}

export { evidenceKey, normalizeAccountKey };

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** sha256 over key-sorted JSON, so equal data hashes equal regardless of property order. */
export function stableDigest(value) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/**
 * Validator reasons may interpolate model-controlled values (written paths,
 * "got" values, thrown messages). Keep only the fixed rule text before them.
 * @param {unknown} reason
 */
export function failedCheckName(reason) {
  return String(reason ?? "")
    .split(/:\s| got |\s\(|\n/)[0]
    .replace(/^(forbidden edit|edited forbidden path) (?!outside editablePaths$).*$/, "$1")
    .trim()
    .slice(0, 120);
}

// Free-form errors, modelContext (authorization id), and artifact references may
// contain provider output or secrets. Only typed result metadata crosses disk.
function persistentAttempt(attempt) {
  const stored = cloneAttempt(attempt);
  const { modelContext, error, artifactRefs, ...metadata } = stored;
  const identifiers = ["adapterId", "modelId", "accountKey", "role", "probeId", "probeVersion"];
  if (identifiers.some(key => typeof metadata[key] !== "string" || !metadata[key]) ||
      !["pending", "pass", "fail", "error"].includes(metadata.verdict)) {
    throw new Error("role-aptitude-evidence: invalid persisted attempt");
  }
  for (const key of ["executionKind", "startedAt", "finishedAt", "validatorId", "validatorVersion"]) {
    if (metadata[key] !== null && typeof metadata[key] !== "string") {
      throw new Error(`role-aptitude-evidence: invalid ${key}`);
    }
  }
  for (const key of ["durationMs", "cost"]) {
    if (metadata[key] !== null && (!Number.isFinite(metadata[key]) || metadata[key] < 0)) {
      throw new Error(`role-aptitude-evidence: invalid ${key}`);
    }
  }
  if (metadata.identity !== undefined) assertIdentity(metadata.identity);
  return metadata;
}

/**
 * Explicit, read-only contract for the persisted evidence file. Never throws and never turns a failure into rows:
 *   { ok: true, attempts }                       validated, normalized rows (no free-form error text);
 *   { ok: false, code: "missing", detail }       no file yet (legitimate: no evidence recorded);
 *   { ok: false, code: "unreadable", detail }    the file could not be read (permissions, directory, I/O);
 *   { ok: false, code: "corrupt", detail }       bytes are not JSON (includes truncated and empty files);
 *   { ok: false, code: "schema_mismatch", detail } JSON of another schema, or a row that fails validation.
 * `detail` is a fixed code or message, never file content. Callers decide policy: the persistent store refuses
 * writes on any non-missing failure and the planner reader maps it to PENDING evidence_unreadable (fail closed).
 * @param {string} path
 * @param {{ readFile?: (path: string, encoding: string) => Promise<string> }} [deps]
 */
export async function readEvidenceFile(path, { readFile: read = readFile } = {}) {
  let bytes;
  try { bytes = await read(path, "utf8"); }
  catch (error) {
    if (error?.code === "ENOENT") return { ok: false, code: "missing", detail: "no evidence file yet" };
    return { ok: false, code: "unreadable", detail: typeof error?.code === "string" ? error.code : "read_failed" };
  }
  let data;
  try { data = JSON.parse(bytes); }
  catch { return { ok: false, code: "corrupt", detail: "evidence file is not valid JSON" }; }
  if (data?.schemaVersion !== 1 || !Array.isArray(data.attempts)) {
    return { ok: false, code: "schema_mismatch", detail: "unsupported evidence schema" };
  }
  try { return { ok: true, attempts: data.attempts.map(persistentAttempt) }; }
  catch (error) { return { ok: false, code: "schema_mismatch", detail: String(error?.message ?? "invalid evidence row").slice(0, 200) }; }
}

const readFailure = result => Object.assign(new Error(`${result.code}: ${result.detail}`), { code: result.code });

/**
 * Same synchronous evidence interface, plus flush(): await it before exit or
 * opening a separate instance. Flush re-reads disk so sequential writers do not
 * discard evidence loaded since construction. Atomic publish is not a lock;
 * independent simultaneous processes must not write this file concurrently.
 */
export async function createPersistentRoleAptitudeEvidenceStore({
  homeDir = resolveHomeDir(), atomicWriteDeps
} = {}) {
  const path = harnessHomePaths(homeDir).roleAptitudeEvidencePath;
  const store = createRoleAptitudeEvidenceStore();
  let readError = null;
  const loaded = await readEvidenceFile(path);
  if (loaded.ok) for (const row of loaded.attempts) store.recordAttempt(row);
  else if (loaded.code !== "missing") readError = readFailure(loaded);
  const readStatus = () => (readError
    ? { ok: false, code: readError.code, detail: readError.message.slice(readError.code.length + 2) }
    : { ok: true, missing: !loaded.ok });
  const refuse = cause => new Error(
    "role-aptitude-evidence: corrupt or unreadable evidence file; writes refused until fixed or moved",
    { cause }
  );
  let pending = [];
  let writing = Promise.resolve();
  return {
    ...store,
    /** Explicit outcome of the load at construction: { ok: true, missing } or { ok: false, code, detail }. */
    readStatus,
    recordAttempt(attempt) {
      if (readError) throw refuse(readError);
      const row = persistentAttempt(attempt);
      const recorded = store.recordAttempt(attempt);
      pending.push(row);
      return recorded;
    },
    flush() {
      const rows = pending;
      pending = [];
      writing = writing.then(async () => {
        if (!rows.length) return;
        const current = await readEvidenceFile(path);
        if (!current.ok && current.code !== "missing") throw refuse(readFailure(current));
        const existing = current.ok ? current.attempts : [];
        await mkdir(dirname(path), { recursive: true });
        await writeAtomicJson(path, { schemaVersion: 1, attempts: [...existing, ...rows] }, atomicWriteDeps);
      });
      return writing;
    }
  };
}
