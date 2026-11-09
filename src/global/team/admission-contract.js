// Per-project activation of task admission (S98). Two independent conditions are
// both required: a hook declares the capability (--admission-contract 1, which
// authorizes nothing) and a human activated this project through the file below.
// The file lives beside the launch ledger under the harness home, outside the
// repository, and its location comes only from the resolved project root: never
// from a prompt, an Agent input or an environment variable.
import { mkdir, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchLedgerPath } from './launch-ledger.js';
import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { readProjectStrategy } from './project-strategy-store.js';
import { loadProjectRoleCatalog } from '../intelligence/role-catalog.js';
import { normalizeRoleDocument } from '../intelligence/role-registry.js';
import { resolveTeamProviders } from '../profile.js';
import { writeAtomicJson } from '../runtime/write-atomic-json.js';

export const ADMISSION_CONTRACT_SCHEMA = 'kairo.admission-contract/v1';
const CORE_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export const admissionContractPath = (homeDir, projectRoot) =>
  join(dirname(launchLedgerPath(homeDir, projectRoot)), 'admission-contract.json');

// Activation record (core-hook protocol, V2.2 "Effective activation"): written beside the v1 fields by the core after the
// coordinated activation gate. Additive: the v1 reader never surfaces it, so legacy outputs stay byte-identical.
const FIELD_ACTIVATION = 'activation';
const KNOWN_CONSUMERS = Object.freeze(['hook', 'team-exec', 'service-route']);

function parseActivation(file) {
  const record = file?.[FIELD_ACTIVATION];
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const versions = Array.isArray(record.protocolVersions) ? record.protocolVersions.filter(v => typeof v === 'string') : [];
  const consumers = Array.isArray(record.consumers) ? record.consumers.filter(c => typeof c === 'string') : [];
  return { protocolVersions: versions, consumers, activatedAt: typeof record.activatedAt === 'string' ? record.activatedAt : null };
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

/**
 * kairo team admission enable|disable|status. Enable previews without --yes and applies only with --yes in an interactive
 * terminal (S100): that check prevents accidents and is not a barrier against processes under the same user. Disable is the
 * rollback and never needs a terminal.
 */
export async function runAdmissionCli(options, deps = {}) {
  const log = deps.log ?? console.log, error = deps.error ?? console.error;
  const action = options.admissionAction;
  try {
    if (!['enable', 'disable', 'status'].includes(action)) throw new Error('Use kairo team admission enable [--yes], disable or status [--json] [--cwd PATH].');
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
    if (action === 'enable') {
      const record = { schema: ADMISSION_CONTRACT_SCHEMA, contract: 1, enabled: true, activatedAt: (deps.now ?? (() => new Date()))().toISOString(),
        coreCommit: deps.coreCommit ?? coreCommit(), pluginVersion: deps.pluginVersion ?? await pluginVersion() };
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
