// Delivery authorization (L2 U5, MA55). A human authorizes a bounded set of delivery operations for one project, remote, branch and commit,
// until an expiry. The guard (write-guard.js guardDecision, reached by every host through `kairo team guard`) allows a delivery operation only
// for the Deliverer role and only while a valid record matches the repository state at the moment of the call.
//
// The record lives beside the admission contract, under the Kairo home and outside the repository, at a location that comes only from the
// resolved project root: never from a prompt, a tool input or an environment variable. It is created only by `kairo team delivery authorize
// --yes` from an interactive terminal (the `team admission enable` pattern: preview without --yes, --yes needs a terminal on stdin and stdout).
// That check prevents accidents; like the admission one, it is not a barrier against a process of the same user that writes the file itself.
// What protects the file from a delegated agent is the guard (it denies every write tool, redirect or command that names the store, for every
// role), and what protects the decision is the validation on read below: an unreadable, foreign-owned, group- or world-writable, symlinked,
// malformed or wrongly keyed record authorizes nothing.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { resolveHomeDir } from '../paths.js';
import { projectKeyForPath } from '../next/project-key.js';
import { writeAtomicJson } from '../runtime/write-atomic-json.js';
import { launchLedgerPath } from './launch-ledger.js';
import { AUTHORIZABLE_OPERATIONS, DELIVERY_AUTHORIZATION_FILE, UNAUTHORIZABLE_OPERATIONS } from './delivery-commands.js';

export { DELIVERY_AUTHORIZATION_FILE };

export const DELIVERY_AUTHORIZATION_SCHEMA = 'kairo.delivery-authorization/v1';
export const MAX_AUTHORIZATION_MS = 24 * 3600000;
export const DEFAULT_AUTHORIZATION_MS = 30 * 60000;
const CLOCK_SKEW_MS = 60000;

export const deliveryAuthorizationPath = (homeDir, projectRoot) => join(dirname(launchLedgerPath(homeDir, projectRoot)), DELIVERY_AUTHORIZATION_FILE);

const bothAreTerminals = () => process.stdin.isTTY === true && process.stdout.isTTY === true;
const decision = (allow, reason, extra = {}) => ({ allow, reason, ...extra });
const text = value => typeof value === 'string' && value.trim() !== '';

/** The git facts the guard compares, read from the repository of `projectRoot` only (a minimal environment: no GIT_DIR, no config injection). */
export function repositoryState(projectRoot, git = defaultGit) {
  const run = args => { try { return String(git(args, projectRoot)).trim(); } catch { return null; } };
  const branch = run(['symbolic-ref', '--short', '-q', 'HEAD']) || null;
  const sha = run(['rev-parse', '--verify', 'HEAD']) || null;
  const names = (run(['remote']) ?? '').split('\n').map(item => item.trim()).filter(Boolean);
  const remotes = names.map(name => ({ name, url: run(['remote', 'get-url', name]), pushUrl: run(['remote', 'get-url', '--push', name]) }));
  return { branch, sha, remotes };
}
function defaultGit(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1' } });
}

function validRecord(record, key) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const dateOk = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
  if (!text(record.id) || record.projectKey !== key || !text(record.projectRoot) || !text(record.branch) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(record.sha ?? '')) return false;
  if (!record.remote || !text(record.remote.name) || !text(record.remote.url) || !text(record.remote.pushUrl)) return false;
  if (!Array.isArray(record.operations) || record.operations.length === 0 || !record.operations.every(item => AUTHORIZABLE_OPERATIONS.includes(item))) return false;
  if (!dateOk(record.createdAt) || !dateOk(record.expiresAt)) return false;
  const span = Date.parse(record.expiresAt) - Date.parse(record.createdAt);
  return span > 0 && span <= MAX_AUTHORIZATION_MS;
}

/**
 * Read the store. `{ state: 'absent' | 'valid' | 'invalid', records, reason }`. Never throws. The file must be a regular file (not a link) owned
 * by the current user and not writable by group or others; it must parse, carry the schema, and every record must be well formed and keyed to
 * this project. Anything else is `invalid` and authorizes nothing.
 */
export function readDeliveryAuthorizations(homeDir, projectRoot) {
  const path = deliveryAuthorizationPath(homeDir, projectRoot);
  const key = projectKeyForPath(projectRoot);
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    return error?.code === 'ENOENT' ? { state: 'absent', records: [], path } : { state: 'invalid', records: [], reason: 'unreadable', path };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return { state: 'invalid', records: [], reason: 'not a regular file', path };
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return { state: 'invalid', records: [], reason: 'not owned by the current user', path };
  if ((stat.mode & 0o022) !== 0) return { state: 'invalid', records: [], reason: 'writable by group or others', path };
  let file;
  try { file = JSON.parse(readFileSync(path, 'utf8')); } catch { return { state: 'invalid', records: [], reason: 'corrupt', path }; }
  if (!file || file.schema !== DELIVERY_AUTHORIZATION_SCHEMA || !Array.isArray(file.authorizations)) return { state: 'invalid', records: [], reason: 'unknown schema', path };
  if (!file.authorizations.every(record => validRecord(record, key))) return { state: 'invalid', records: [], reason: 'malformed record', path };
  return { state: 'valid', records: file.authorizations, path };
}

// The remote and branch one operation acts on, from the command and the repository state. { error } when the command does not bind them.
function bind(op, state) {
  if (op.redirected || op.cwdChanged) return { error: 'the command redirects git or gh to another repository or directory (-C, -c, --git-dir, --work-tree, --repo, cd)' };
  if (op.unsupported?.length) return { error: `unsupported push option ${op.unsupported.join(', ')}` };
  if (op.operation.startsWith('push')) {
    if (!op.remote) return { error: 'name the remote explicitly: git push REMOTE BRANCH' };
    if (op.refspecs.length !== 1) return { error: 'name exactly one branch: git push REMOTE BRANCH' };
    const named = state.remotes.find(remote => remote.name === op.remote);
    const url = named ? named.pushUrl : op.remote;
    const strip = ref => ref.replace(/^refs\/heads\//, '');
    const raw = op.refspecs[0].replace(/^\+/, '');
    let source = strip(raw), target = strip(raw);
    if (raw.includes(':')) [source, target] = raw.split(':').map(strip);
    else if (source === 'HEAD') target = state.branch;
    if (source === 'HEAD') source = state.branch;
    // A deletion (:branch) has no source; every other push sends the checked-out branch.
    if (source !== '' && source !== state.branch) return { error: 'the pushed branch is not the checked-out branch' };
    return { url, urlKind: 'pushUrl', branch: target };
  }
  // gh resolves its repository from the git remotes: it is bound only when the repository has exactly one remote.
  const urls = new Set(state.remotes.map(remote => remote.url));
  if (state.remotes.length !== 1 || urls.size !== 1) return { error: 'gh acts on a repository resolved from the remotes; the repository must have exactly one remote' };
  if (op.selector) return { error: 'name no pull request: a pull request selected by number, URL or branch is not bound to the authorized branch' };
  if (op.head !== undefined && op.head !== state.branch) return { error: 'the pull request head is not the checked-out branch' };
  if (op.target !== undefined && op.target !== state.branch && op.target !== state.sha) return { error: 'the release target is not the checked-out branch or commit' };
  return { url: state.remotes[0].url, urlKind: 'url', branch: state.branch };
}

/**
 * Decide whether the delivery operations of one command are authorized now. `classified` is classifyDelivery output. Pure apart from the reads
 * of the store and of the repository (injectable: `deps.git`, `deps.resolveRoot`, `deps.now`). Every doubt denies.
 */
export async function verifyDeliveryAuthorization({ classified, homeDir, cwd }, deps = {}) {
  if (classified.opaque.length) return decision(false, `Delivery cannot be established from this command (${classified.opaque[0]}); it is denied.`);
  for (const op of classified.operations) {
    if (UNAUTHORIZABLE_OPERATIONS.includes(op.operation)) return decision(false, `Delivery operation ${op.operation} cannot be authorized; use git push, gh pr or gh release.`);
  }
  let projectRoot;
  try { projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(cwd); } catch { return decision(false, 'Delivery needs a Git project: the working directory is not inside one.'); }
  let home;
  try { home = homeDir ?? resolveHomeDir(); } catch { return decision(false, 'Delivery authorization unavailable: the Kairo home cannot be resolved.'); }
  const store = readDeliveryAuthorizations(home, projectRoot);
  if (store.state === 'invalid') return decision(false, `Delivery authorization store is invalid (${store.reason}); no delivery is authorized.`);
  if (store.state === 'absent' || !store.records.length) return decision(false, 'Delivery is not authorized: no authorization exists for this project. A human creates one with kairo team delivery authorize in an interactive terminal.');
  const state = repositoryState(projectRoot, deps.git);
  if (!state.branch || !state.sha) return decision(false, 'Delivery is not authorized: the repository has no checked-out branch (detached HEAD) or no commit.');
  const now = (deps.now ?? (() => new Date()))().getTime();
  const key = projectKeyForPath(projectRoot);
  let physicalRoot = projectRoot;
  try { physicalRoot = realpathSync(projectRoot); } catch { /* keep the resolved root */ }
  const bound = [];
  for (const op of classified.operations) {
    const result = bind(op, state);
    if (result.error) return decision(false, `Delivery is not authorized: ${result.error}.`);
    bound.push({ op: op.operation, ...result });
  }
  // Fail closed: this function authorizes delivery operations. A command with none to bind (nothing established) is never authorized here; a caller that
  // found no delivery answers 'No delivery operation' itself (write-guard.js) without reaching this point.
  if (!bound.length) return decision(false, 'Delivery is not authorized: the command names no delivery operation that a record can bind.');
  const failures = [];
  for (const record of store.records) {
    const reasons = [];
    if (record.projectKey !== key || record.projectRoot !== physicalRoot) reasons.push('another project');
    if (record.branch !== state.branch || bound.some(item => item.branch !== record.branch)) reasons.push('another branch');
    if (record.sha !== state.sha) reasons.push('another commit (the branch moved since the authorization)');
    if (bound.some(item => item.url !== record.remote[item.urlKind])) reasons.push('another remote');
    const missing = bound.filter(item => !record.operations.includes(item.op)).map(item => item.op);
    if (missing.length) reasons.push(`operation not listed (${[...new Set(missing)].join(', ')})`);
    if (Date.parse(record.expiresAt) <= now) reasons.push('expired');
    if (Date.parse(record.createdAt) > now + CLOCK_SKEW_MS) reasons.push('created in the future');
    if (!reasons.length) return decision(true, 'Delivery authorized', { authorization: record.id });
    failures.push(reasons);
  }
  failures.sort((a, b) => a.length - b.length);
  return decision(false, `Delivery is not authorized: the authorization record does not match (${failures[0].join('; ')}).`);
}

const parseDuration = value => {
  const match = /^(\d+)(m|h)$/.exec(String(value ?? '').trim());
  if (!match) return null;
  return Number(match[1]) * (match[2] === 'h' ? 3600000 : 60000);
};

/**
 * kairo team delivery authorize --operations A,B [--expires-in 30m|2h] [--remote NAME] [--branch NAME] [--yes] [--json] [--cwd PATH],
 * kairo team delivery revoke [--branch NAME] [--json] [--cwd PATH] and kairo team delivery status [--json] [--cwd PATH].
 * Authorize previews without --yes and applies only with --yes in an interactive terminal on stdin and stdout.
 */
export async function runDeliveryCli(options, deps = {}) {
  const log = deps.log ?? console.log, error = deps.error ?? console.error;
  const action = options.deliveryAction;
  try {
    if (!['authorize', 'revoke', 'status'].includes(action)) throw new Error('Use kairo team delivery authorize --operations OPS [--expires-in 30m] [--remote NAME] [--yes], revoke [--branch NAME] or status [--json] [--cwd PATH].');
    const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const homeDir = deps.homeDir ?? resolveHomeDir();
    const path = deliveryAuthorizationPath(homeDir, projectRoot);
    const now = (deps.now ?? (() => new Date()))();
    const show = (result, line) => { log(options.json ? JSON.stringify(result) : line); return result; };
    const store = readDeliveryAuthorizations(homeDir, projectRoot);
    if (action === 'status') {
      if (store.state === 'invalid') process.exitCode = 1;
      const records = store.records.map(record => ({ ...record, expired: Date.parse(record.expiresAt) <= now.getTime() }));
      return show({ action, state: store.state, reason: store.reason ?? null, records, path },
        store.state === 'invalid' ? `Delivery authorization store is invalid (${store.reason}).` : records.length ? records.map(record => `${record.expired ? 'expired' : 'valid'} ${record.branch}@${record.sha.slice(0, 12)} ${record.remote.name} [${record.operations.join(', ')}] until ${record.expiresAt}`).join('\n') : 'No delivery authorization.');
    }
    if (action === 'revoke') {
      if (store.state === 'absent') return show({ action, removed: 0, path }, 'Delivery authorization revoked (0 records).');
      const keep = options.branch && store.state === 'valid' ? store.records.filter(record => record.branch !== options.branch) : [];
      const removed = store.records.length - keep.length;
      await writeAtomicJson(path, { schema: DELIVERY_AUTHORIZATION_SCHEMA, authorizations: keep }, { mode: 0o600 });
      return show({ action, removed, path }, `Delivery authorization revoked (${removed} record${removed === 1 ? '' : 's'}).`);
    }
    const operations = String(options.operations ?? '').split(',').map(item => item.trim()).filter(Boolean);
    if (!operations.length) throw new Error(`Name the operations to authorize: --operations ${AUTHORIZABLE_OPERATIONS.slice(0, 3).join(',')} (one or more of ${AUTHORIZABLE_OPERATIONS.join(', ')}).`);
    const unknown = operations.filter(item => !AUTHORIZABLE_OPERATIONS.includes(item));
    if (unknown.length) throw new Error(`Unknown delivery operation ${unknown.join(', ')}. Choose from ${AUTHORIZABLE_OPERATIONS.join(', ')}.`);
    const duration = options.expiresIn === undefined ? DEFAULT_AUTHORIZATION_MS : parseDuration(options.expiresIn);
    if (!duration || duration > MAX_AUTHORIZATION_MS) throw new Error('Use --expires-in with minutes or hours (for example 30m or 2h), at most 24h.');
    const state = repositoryState(projectRoot, deps.git);
    if (!state.branch || !state.sha) throw new Error('Cannot authorize delivery: the repository has no checked-out branch (detached HEAD) or no commit.');
    if (options.branch && options.branch !== state.branch) throw new Error(`Cannot authorize delivery: --branch ${options.branch} is not the checked-out branch ${state.branch}.`);
    const remote = options.remote ? state.remotes.find(item => item.name === options.remote) : state.remotes.length === 1 ? state.remotes[0] : state.remotes.find(item => item.name === 'origin');
    if (!remote || !remote.url || !remote.pushUrl) throw new Error(options.remote ? `Cannot authorize delivery: the repository has no remote ${options.remote}.` : 'Cannot authorize delivery: name the remote with --remote NAME (the repository has no single or origin remote).');
    let physicalRoot = projectRoot;
    try { physicalRoot = realpathSync(projectRoot); } catch { /* keep */ }
    const record = { id: (deps.newId ?? (() => `${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 10)}`))(), projectKey: projectKeyForPath(projectRoot), projectRoot: physicalRoot,
      remote: { name: remote.name, url: remote.url, pushUrl: remote.pushUrl }, branch: state.branch, sha: state.sha, operations: [...new Set(operations)],
      createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + duration).toISOString() };
    const summary = `${record.operations.join(', ')} on ${record.branch}@${record.sha.slice(0, 12)} to ${record.remote.name} (${record.remote.pushUrl}) until ${record.expiresAt}`;
    if (options.yes !== true) {
      return show({ action, applied: false, record, path }, `Preview only. This would authorize the Deliverer to run: ${summary}.\nRun kairo team delivery authorize --yes in your own terminal to apply.`);
    }
    if (!(deps.isInteractive ?? bothAreTerminals)()) {
      throw new Error('Refusing to authorize delivery here: applying needs --yes and an interactive terminal on stdin and stdout. Run kairo team delivery authorize --yes in your own terminal. This check prevents accidents; it is not a barrier against processes under the same user.');
    }
    const kept = store.state === 'valid' ? store.records.filter(item => Date.parse(item.expiresAt) > now.getTime() && !(item.branch === record.branch && item.remote.name === record.remote.name)) : [];
    await mkdir(dirname(path), { recursive: true });
    await writeAtomicJson(path, { schema: DELIVERY_AUTHORIZATION_SCHEMA, authorizations: [...kept, record] }, { mode: 0o600 });
    return show({ action, applied: true, record, path }, `Delivery authorized: ${summary}.`);
  } catch (caught) {
    error(caught.message);
    process.exitCode = 1;
  }
}
