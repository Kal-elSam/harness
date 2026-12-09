// Per-project activation of task admission (S98). Two independent conditions are
// both required: a hook declares the capability (--admission-contract 1, which
// authorizes nothing) and a human activated this project through the file below.
// The file lives beside the launch ledger under the harness home, outside the
// repository, and its location comes only from the resolved project root: never
// from a prompt, an Agent input or an environment variable.
import { mkdir, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchLedgerPath } from './launch-ledger.js';
import { ADMISSION_CONTRACT_FILE, resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { readProjectStrategy } from './project-strategy-store.js';
import { loadProjectRoleCatalog } from '../intelligence/role-catalog.js';
import { normalizeRoleDocument } from '../intelligence/role-registry.js';
import { resolveTeamProviders } from '../profile.js';
import { writeAtomicJson } from '../runtime/write-atomic-json.js';

export const ADMISSION_CONTRACT_SCHEMA = 'kairo.admission-contract/v1';
const CORE_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export const admissionContractPath = (homeDir, projectRoot) =>
  join(dirname(launchLedgerPath(homeDir, projectRoot)), ADMISSION_CONTRACT_FILE);

// Activation record (core-hook protocol, V2.2 "Effective activation"): written beside the v1 fields by the core after the
// coordinated activation gate. Additive: the v1 reader never surfaces it, so legacy outputs stay byte-identical.
const FIELD_ACTIVATION = 'activation';
export const KNOWN_CONSUMERS = Object.freeze(['hook', 'team-exec', 'service-route']);

function parseActivation(file) {
  const record = file?.[FIELD_ACTIVATION];
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const versions = Array.isArray(record.protocolVersions) ? record.protocolVersions.filter(v => typeof v === 'string') : [];
  const consumers = Array.isArray(record.consumers) ? record.consumers.filter(c => typeof c === 'string') : [];
  // `isolatedHome` (03A, only activate-isolated writes it) is optional: a record without it reads exactly as before. A present value is kept
  // as written, so the isolation guard (isolated-scope.js) can refuse one that is not an absolute path string.
  return { protocolVersions: versions, consumers, activatedAt: typeof record.activatedAt === 'string' ? record.activatedAt : null,
    ...(Object.hasOwn(record, 'isolatedHome') ? { isolatedHome: record.isolatedHome } : {}) };
}

/** The contract read plus the activation record, from ONE file read. Never throws. */
export async function readAdmissionContractWithActivation(homeDir, projectRoot) {
  let text;
  try { text = await readFile(admissionContractPath(homeDir, projectRoot), 'utf8'); }
  catch (error) { return { contract: error?.code === 'ENOENT' ? { state: 'inactive', reason: 'absent' } : { state: 'invalid', reason: 'unreadable' }, activation: null }; }
  let file;
  try { file = JSON.parse(text); } catch { return { contract: { state: 'invalid', reason: 'corrupt' }, activation: null }; }
  if (!file || typeof file !== 'object' || Array.isArray(file)) return { contract: { state: 'invalid', reason: 'corrupt' }, activation: null };
  if (file.schema !== ADMISSION_CONTRACT_SCHEMA) return { contract: { state: 'invalid', reason: 'unknown_schema' }, activation: null };
  if (file.contract !== 1) return { contract: { state: 'invalid', reason: 'unknown_contract' }, activation: null };
  if (typeof file.enabled !== 'boolean') return { contract: { state: 'invalid', reason: 'corrupt' }, activation: null };
  if (file.enabled !== true) return { contract: { state: 'inactive', reason: 'disabled' }, activation: null };
  const field = value => typeof value === 'string' ? value : null;
  return { contract: { state: 'active', reason: 'enabled', activatedAt: field(file.activatedAt), coreCommit: field(file.coreCommit), pluginVersion: field(file.pluginVersion) },
    activation: parseActivation(file) };
}

/** Consumers named by the protocol that the activation record does not (yet) list. */
export const pendingConsumers = activation => KNOWN_CONSUMERS.filter(name => !activation?.consumers?.includes(name));

/**
 * The coordinated activation gate (V2.2 "Coordinated activation"). `reports` maps each relevant consumer to the protocol versions it
 * reports. The gate passes only when EVERY known consumer reports kairo.launch-directive/v1; anything less is the inactive state, and the
 * pending consumers are named. Pure: it grants nothing by itself (only the writer below, on an enabled contract, records the result).
 */
export function evaluateActivationGate(reports, protocol = 'kairo.launch-directive/v1') {
  const pending = KNOWN_CONSUMERS.filter(name => !(Array.isArray(reports?.[name]) && reports[name].includes(protocol)));
  return { pass: pending.length === 0, pending };
}

/**
 * Write or clear the activation record, from ONE read of the canonical contract file. Only an enabled, valid contract can carry a
 * record; the gate result decides whether it is written (passes) or removed (does not pass), and every other field is kept as it was.
 * team-exec and service-route report what this core build supports (both honor a negotiated directive); the hook's report is the caller's
 * input and a missing or unsupported one leaves the contract configured but not effective. Never touches `enabled`.
 */
export async function setActivationRecord(homeDir, projectRoot, { hookProtocols = [], now = () => new Date(), authority = false, isolatedHome } = {}) {
  const { contract } = await readAdmissionContractWithActivation(homeDir, projectRoot);
  if (contract.state !== 'active') return { applied: false, effective: false, reason: `contract_${contract.reason}`, pendingConsumers: [...KNOWN_CONSUMERS] };
  const { SUPPORTED_PROTOCOLS } = await import('./launch-decision.js');
  const path = admissionContractPath(homeDir, projectRoot);
  const file = JSON.parse(await readFile(path, 'utf8'));
  const gate = evaluateActivationGate({ hook: hookProtocols, 'team-exec': [...SUPPORTED_PROTOCOLS], 'service-route': [...SUPPORTED_PROTOCOLS] });
  const { [FIELD_ACTIVATION]: previous, ...rest } = file;
  // `authority` (only `activate-isolated`, after its scope check) also lists the launch authority protocol, the entry the launch gate reads
  // (launch-gate.js readLaunchAuthorityActive). Every other caller records the supported directive protocols only, as before.
  // `isolatedHome` (only activate-isolated, the canonical isolated home) is stored beside them: from then on a launch of this project must
  // find this home marked isolated (isolated-scope.js isolatedHostScope reads the claim from this file).
  // A caller that passes no `isolatedHome` (an ordinary `admission activate`) keeps the one the previous record names: the isolation an
  // activation requires is only ever dropped by `admission disable`, never by re-activating.
  const keptHome = isolatedHome !== undefined ? isolatedHome
    : previous && typeof previous === 'object' && Object.hasOwn(previous, 'isolatedHome') ? previous.isolatedHome : undefined;
  const protocolVersions = authority ? [...SUPPORTED_PROTOCOLS, await launchAuthorityProtocol()] : [...SUPPORTED_PROTOCOLS];
  const next = gate.pass
    ? { ...rest, [FIELD_ACTIVATION]: { protocolVersions, consumers: [...KNOWN_CONSUMERS], activatedAt: now().toISOString(), ...(keptHome !== undefined ? { isolatedHome: keptHome } : {}) } }
    : rest;
  const changed = gate.pass ? !previous || JSON.stringify(previous.protocolVersions) !== JSON.stringify(next[FIELD_ACTIVATION].protocolVersions) || JSON.stringify(previous.consumers) !== JSON.stringify(next[FIELD_ACTIVATION].consumers) || previous.isolatedHome !== next[FIELD_ACTIVATION].isolatedHome : previous !== undefined;
  if (changed) await writeAtomicJson(path, next);
  return { applied: changed, effective: gate.pass, pendingConsumers: gate.pending, ...(gate.pass ? {} : { reason: 'consumers_pending' }), path };
}

/** The launch authority protocol, from its owner (launch-gate.js); a dynamic import keeps this module's static graph unchanged. */
async function launchAuthorityProtocol() {
  return (await import('./launch-gate.js')).LAUNCH_AUTHORITY_PROTOCOL;
}

/** Never throws. Absent and valid-disabled are distinct inactive reasons; anything unparseable is invalid. */
export async function readAdmissionContract(homeDir, projectRoot) {
  return (await readAdmissionContractWithActivation(homeDir, projectRoot)).contract;
}

/** The contract is active on a route only when the file is enabled and the caller declared the capability. */
export async function resolveAdmissionState(homeDir, projectRoot, { declared = false } = {}) {
  const read = await readAdmissionContract(homeDir, projectRoot);
  if (read.state === 'active' && declared !== true) return { state: 'inactive', reason: 'capability_not_declared' };
  return read;
}

/**
 * The only source of the router's admissionActive input (S101). Callers pass `declared: true` only where the project file
 * alone authorizes (core-owned paths: exec, service routes, read-only team routes); the hook's route passes its own
 * capability declaration. Never a model, prompt or option value, and never throws.
 */
export async function resolveAdmissionActive(homeDir, projectRoot, { declared = false } = {}) {
  return (await resolveAdmissionState(homeDir, projectRoot, { declared })).state === 'active';
}

/**
 * Effective activation (S121): a valid enabled contract plus a valid activation record that lists the launch protocol and the hook, read
 * through the one contract reader. The consumers' mandatory negotiation and the V1 to V6 veto removal both derive from this and from nothing else.
 * Never throws.
 */
export async function readEffectiveActivation(homeDir, projectRoot) {
  const { contract, activation } = await readAdmissionContractWithActivation(homeDir, projectRoot);
  return contract.state === 'active' && Boolean(activation?.protocolVersions?.includes('kairo.launch-directive/v1') && activation.consumers?.includes('hook'));
}

/**
 * MA2 (F6): true when a consumer must negotiate the launch protocol: an effective activation (readEffectiveActivation) or a CORRUPT contract
 * (a corrupt file is never inactive: the core answers it with its own envelope and the shared gate applies X3/X6/X7). A project with no file,
 * a disabled one or an enabled one without an effective record stays on the legacy path. Never throws.
 */
export async function readNegotiationRequired(homeDir, projectRoot) {
  const { contract, activation } = await readAdmissionContractWithActivation(homeDir, projectRoot);
  return contract.state === 'invalid' || (contract.state === 'active' && Boolean(activation?.protocolVersions?.includes('kairo.launch-directive/v1') && activation.consumers?.includes('hook')));
}

/**
 * The source of every V1 to V6 veto removal (S121, replaces S101's raw "enabled" for vetoes): the contract must be active for the caller AND
 * the activation must be effective. An enabled file without a valid record keeps the legacy vetoes. Task admission is a separate reader and
 * stays as it was. Never throws.
 */
export async function resolveVetoRemoval(homeDir, projectRoot, { declared = false } = {}) {
  return (await resolveAdmissionState(homeDir, projectRoot, { declared })).state === 'active' && await readEffectiveActivation(homeDir, projectRoot);
}

/** The CLI passes the flag value as text; only the exact value 1 declares the capability. */
export const declaresAdmission = value => value === 1 || value === '1';

function coreCommit() {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: CORE_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown'; }
  catch { return 'unknown'; }
}

async function pluginVersion() {
  try { return JSON.parse(await readFile(join(CORE_ROOT, 'integrations', 'claude-code', 'kairo-router', '.claude-plugin', 'plugin.json'), 'utf8')).version ?? 'unknown'; }
  catch { return 'unknown'; }
}

/**
 * The approved team when its Builder roles sit on more than one provider and two providers are configured: the one team
 * shape only an active contract can route (S101). Read-only and never throws; any read failure means "not known to be split".
 */
async function splitBuilderTeam(homeDir, projectRoot, deps) {
  try {
    const strategy = normalizeRoleDocument(await (deps.readProjectStrategy ?? readProjectStrategy)(homeDir, projectRoot));
    if (strategy?.status !== 'active' || !Array.isArray(strategy.projectTeam)) return null;
    const teamProviders = deps.teamProviders ?? await resolveTeamProviders({ homeDir, workspaceRoot: projectRoot });
    if (new Set(teamProviders).size !== 2) return null;
    const { registry } = loadProjectRoleCatalog({ projectRoot });
    const builders = strategy.projectTeam.filter(row => registry[row.role]?.builder && row.model?.adapterId);
    const providers = [...new Set(builders.map(row => row.model.adapterId))].sort();
    return providers.length > 1 ? { roles: builders.map(row => row.role), providers } : null;
  } catch { return null; }
}

/**
 * Known-reviewer snapshot (S114, S116): refreshed as part of the enable and disable operation itself, never through a later
 * query. It never throws, so a snapshot problem cannot undo the contract change; the caller reports the outcome instead.
 * `invalidated` is true only when the entry now matches the contract (written, unchanged, or nothing was ever written).
 */
async function refreshSnapshot(homeDir, projectRoot, trigger, options = {}) {
  let outcome;
  try { outcome = await (await import('./reviewer-snapshot.js')).refreshReviewerSnapshot(homeDir, projectRoot, { trigger, ...options }); }
  catch (error) { outcome = { action: 'failed', trigger, error: error?.message ?? String(error) }; }
  const { action, reason, error } = outcome;
  return { action, ...(reason ? { reason } : {}), ...(error ? { error } : {}), invalidated: ['written', 'unchanged', 'skipped'].includes(action) };
}

/**
 * S116: a failed snapshot update is never a plain success and never extends the previous validity. The contract change stays applied
 * (disable is the rollback), the failure is structured in the result and on stderr, and the exit status is 1. The previous entry
 * keeps only its own expiry (at most 24 hours from when the core wrote it) and can only restrict a known Reviewer; running the same
 * command again retries the update.
 */
// The result of a successful operation stays exactly what it was before T3; the block appears only when the update failed.
const snapshotField = snapshot => snapshot.invalidated ? {} : { snapshot };
function reportSnapshot(snapshot, action, error) {
  if (snapshot.invalidated) return;
  error(`Admission contract ${action === 'enable' ? 'enabled' : 'disabled'}, but the reviewer snapshot was not updated (${snapshot.action}${snapshot.reason ? `: ${snapshot.reason}` : ''}${snapshot.error ? `: ${snapshot.error}` : ''}). `
    + 'The previous entry keeps only its own expiry (at most 24 hours) and can only restrict a known Reviewer; it is not extended. '
    + `Run kairo team admission ${action}${action === 'enable' ? ' --yes' : ''} again to retry.`);
  process.exitCode = 1;
}

/** Both streams must be a terminal. Injectable so tests need no pseudo-terminal. */
const bothAreTerminals = () => process.stdin.isTTY === true && process.stdout.isTTY === true;

/** The record `admission enable` writes; `activate-isolated` writes the same one. */
async function enableRecord(deps) {
  return { schema: ADMISSION_CONTRACT_SCHEMA, contract: 1, enabled: true, activatedAt: (deps.now ?? (() => new Date()))().toISOString(),
    coreCommit: deps.coreCommit ?? coreCommit(), pluginVersion: deps.pluginVersion ?? await pluginVersion() };
}

const ISOLATED_REFUSAL = 'activate-isolated only activates an isolated Kairo home; nothing was written. It is not a bypass: it never activates the real home or another configuration.';

/**
 * kairo team admission activate-isolated --hook-protocol kairo.launch-directive/v1 [--yes] [--json] [--cwd PATH] (03A launch 1, A1).
 * Activates admission AND the launch authority for this project, only in an isolated Kairo home, through the existing mechanisms: the scope
 * rule (isolated-scope.js) runs first and refuses an unset, relative, missing, real, real-harness, inside-the-real-home, foreign or shared
 * HARNESS_HOME (and a caller home that is not the scope's home); then the same enable record as `admission enable` (preview without --yes,
 * --yes only in an interactive terminal), the same coordinated activation gate (setActivationRecord, with the launch authority protocol
 * listed), the same reviewer snapshot refresh, and the isolated-home marker. It verifies through the gate's own readers
 * (readEffectiveActivation, readLaunchAuthorityActive) and exits 1 when either is not active. Disable is still `admission disable`.
 */
async function activateIsolated(options, deps, { log, error }) {
  const show = (result, text) => { log(options.json ? JSON.stringify(result) : text); return result; };
  const { IsolatedScopeError, assertHarnessTreeSafe, isolatedHarnessScope, writeIsolatedHomeMarker } = await import('./isolated-scope.js');
  const scope = isolatedHarnessScope({ env: deps.env ?? process.env, ...(deps.scopeOptions ?? {}) });
  if (!scope.ok) throw new Error(`Refusing to activate (${scope.code}): ${scope.reason}. ${ISOLATED_REFUSAL}`);
  // No symlink and no hard link anywhere under the isolated .harness: every write below (contract, ledger, marker) stays inside the home.
  try { assertHarnessTreeSafe(scope); } catch (failure) {
    if (failure instanceof IsolatedScopeError) throw new Error(`Refusing to activate (${failure.code}): ${failure.reason}. ${ISOLATED_REFUSAL}`);
    throw failure;
  }
  if (deps.homeDir !== undefined && deps.homeDir !== scope.home) {
    let canonicalHome = null;
    try { canonicalHome = realpathSync(deps.homeDir); } catch { canonicalHome = null; }
    if (canonicalHome !== scope.home) throw new Error(`Refusing to activate: the Kairo home ${deps.homeDir} is not the isolated home ${scope.home}. ${ISOLATED_REFUSAL}`);
  }
  const hookProtocols = String(options.hookProtocol ?? '').split(',').map(v => v.trim()).filter(Boolean);
  if (!hookProtocols.includes('kairo.launch-directive/v1')) throw new Error(`Refusing to activate: activate-isolated needs --hook-protocol kairo.launch-directive/v1 (the hook consumer's report; the coordinated gate needs every consumer). ${ISOLATED_REFUSAL}`);
  const homeDir = scope.home;
  const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
  const path = admissionContractPath(homeDir, projectRoot);
  const record = await enableRecord(deps);
  const { SUPPORTED_PROTOCOLS } = await import('./launch-decision.js');
  const activation = { protocolVersions: [...SUPPORTED_PROTOCOLS, await launchAuthorityProtocol()], consumers: [...KNOWN_CONSUMERS] };
  const markerPath = join(scope.harnessDir, 'isolated-home.json');
  if (options.yes !== true) {
    return show({ action: 'activate-isolated', applied: false, home: homeDir, path, record, activation, marker: markerPath },
      `Preview only. This would activate admission and the launch authority for this project in the isolated home ${homeDir} (and nowhere else).\nRun kairo team admission activate-isolated --hook-protocol kairo.launch-directive/v1 --yes to apply.`);
  }
  if (!(deps.isInteractive ?? bothAreTerminals)()) {
    throw new Error('Refusing to activate here: applying needs --yes and an interactive terminal on stdin and stdout (the same rule as admission enable). This check prevents accidents; it is not a barrier against processes under the same user. Nothing was written.');
  }
  await mkdir(dirname(path), { recursive: true });
  await writeAtomicJson(path, record);
  const result = await setActivationRecord(homeDir, projectRoot, { hookProtocols, now: deps.now, authority: true, isolatedHome: scope.home });
  const snapshot = await refreshSnapshot(homeDir, projectRoot, 'activate', deps.snapshotOptions);
  reportSnapshot(snapshot, 'activate', error);
  writeIsolatedHomeMarker(scope, { now: deps.now });
  const { readLaunchAuthorityActive } = await import('./launch-gate.js');
  const admissionEffective = await readEffectiveActivation(homeDir, projectRoot);
  const authorityActive = await readLaunchAuthorityActive(homeDir, projectRoot);
  if (!admissionEffective || !authorityActive) {
    error(`Not effective: admission ${admissionEffective ? 'effective' : 'not effective'}, launch authority ${authorityActive ? 'active' : 'not active'}${result.pendingConsumers?.length ? ` (pending consumers: ${result.pendingConsumers.join(', ')})` : ''}. Run kairo team admission disable to roll back.`);
    process.exitCode = 1;
  }
  return show({ action: 'activate-isolated', applied: true, home: homeDir, path, record, activation: { protocolVersions: activation.protocolVersions, consumers: activation.consumers },
    admissionEffective, authorityActive, marker: markerPath, ...snapshotField(snapshot) },
  admissionEffective && authorityActive ? `Admission and the launch authority are active for this project in the isolated home ${homeDir}.` : 'Isolated activation is not effective.');
}

/**
 * kairo team admission enable|disable|status. Enable previews without --yes and applies only with --yes in an interactive
 * terminal (S100): that check prevents accidents and is not a barrier against processes under the same user. Disable is the
 * rollback and never needs a terminal.
 */
export async function runAdmissionCli(options, deps = {}) {
  const log = deps.log ?? console.log, error = deps.error ?? console.error;
  const action = options.admissionAction;
  try {
    if (!['enable', 'disable', 'status', 'activate', 'activate-isolated'].includes(action)) throw new Error('Use kairo team admission enable [--yes], disable, activate [--hook-protocol V], activate-isolated --hook-protocol V [--yes] or status [--json] [--cwd PATH].');
    // The isolated activation validates its scope before resolving any home or project, so a refusal reads and writes nothing.
    if (action === 'activate-isolated') return await activateIsolated(options, deps, { log, error });
    const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const homeDir = deps.homeDir ?? resolveHomeDir();
    const path = admissionContractPath(homeDir, projectRoot);
    const current = await readAdmissionContract(homeDir, projectRoot);
    const show = (result, text) => { log(options.json ? JSON.stringify(result) : text); return result; };
    if (current.state === 'invalid') error(`Admission contract configuration is invalid (${current.reason}); admission stays inactive and earns no credit through this route.`);
    if (action === 'status') {
      if (current.state === 'invalid') process.exitCode = 1;
      return show({ action, ...current, path }, `Admission contract: ${current.state} (${current.reason}).`);
    }
    if (action === 'activate') {
      // The coordinated gate, then the record. It is never an authority by itself: it needs the enabled file, and a gate that does not pass
      // clears any earlier record. Exit 1 whenever the contract did not become effective, so automation notices.
      const hookProtocols = String(options.hookProtocol ?? '').split(',').map(v => v.trim()).filter(Boolean);
      const result = await setActivationRecord(homeDir, projectRoot, { hookProtocols, now: deps.now });
      const snapshot = result.reason?.startsWith('contract_') ? { invalidated: true } : await refreshSnapshot(homeDir, projectRoot, 'activate', deps.snapshotOptions);
      reportSnapshot(snapshot, action, error);
      if (!result.effective) {
        error(result.reason?.startsWith('contract_')
          ? `Cannot activate: the admission contract is not enabled (${result.reason.slice('contract_'.length)}). Run kairo team admission enable --yes first.`
          : `Not effective: consumers reporting no kairo.launch-directive/v1 support: ${result.pendingConsumers.join(', ')}. The contract stays configured and every path stays legacy.`);
        process.exitCode = 1;
      }
      return show({ action, ...result, ...snapshotField(snapshot) }, result.effective ? 'Admission activation recorded: the launch directive protocol is effective for this project.' : 'Admission activation is not effective.');
    }
    if (action === 'enable') {
      const record = await enableRecord(deps);
      if (options.yes !== true) {
        return show({ action, applied: false, previous: current, record, path },
          `Preview only. This would activate task admission for this project (currently ${current.state}, ${current.reason}).\nRun kairo team admission enable --yes to apply.`);
      }
      if (!(deps.isInteractive ?? bothAreTerminals)()) {
        throw new Error('Refusing to enable admission here: applying needs --yes and an interactive terminal on stdin and stdout. Run kairo team admission enable --yes in your own terminal. This check prevents accidents; it is not a barrier against processes under the same user.');
      }
      await mkdir(dirname(path), { recursive: true });
      await writeAtomicJson(path, record);
      const snapshot = await refreshSnapshot(homeDir, projectRoot, 'enable', deps.snapshotOptions);
      reportSnapshot(snapshot, action, error);
      return show({ action, applied: true, state: 'active', record, path, ...snapshotField(snapshot) }, `Admission contract enabled for this project (core ${record.coreCommit}, plugin ${record.pluginVersion}).`);
    }
    // Disable restores today's routes and never touches the approved team; when that team is split across providers it says
    // what the rollback changes for it (S101), without writing, deleting or rebuilding anything.
    const split = await splitBuilderTeam(homeDir, projectRoot, deps);
    if (split) error(`Warning: this project's approved team is split across providers (Builder roles ${split.roles.join(', ')} use ${split.providers.join(', ')}). `
      + 'The team is still registered and has not been modified, but with admission inactive its Builder routes are blocked under the earlier rules '
      + '(All Builders must use one provider so review can use the other). Run kairo team rebuild and approve a team with one Builder provider to restore routing.');
    const splitField = split ? { splitTeam: split } : {};
    if (current.reason === 'absent') {
      // A contract file that disappeared leaves any existing entry effective until it expires: invalidate it here too (S116).
      const snapshot = await refreshSnapshot(homeDir, projectRoot, 'disable', deps.snapshotOptions);
      reportSnapshot(snapshot, action, error);
      return show({ action, applied: false, state: 'inactive', reason: 'absent', path, ...snapshotField(snapshot), ...splitField }, 'Admission contract is already inactive (no file).');
    }
    const previous = current.state === 'active' ? { coreCommit: current.coreCommit, pluginVersion: current.pluginVersion } : {};
    const record = { schema: ADMISSION_CONTRACT_SCHEMA, contract: 1, enabled: false, disabledAt: (deps.now ?? (() => new Date()))().toISOString(), ...previous };
    await mkdir(dirname(path), { recursive: true });
    await writeAtomicJson(path, record);
    const snapshot = await refreshSnapshot(homeDir, projectRoot, 'disable', deps.snapshotOptions);
    reportSnapshot(snapshot, action, error);
    return show({ action, applied: true, state: 'inactive', reason: 'disabled', path, ...snapshotField(snapshot), ...splitField }, 'Admission contract disabled for this project.');
  } catch (failure) {
    error(failure.message);
    process.exitCode = 1;
    return null;
  }
}
