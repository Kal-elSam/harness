import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { harnessHomePaths, resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { canonicalizeProjectPath, projectKeyForPath } from '../next/project-key.js';
import { writeAtomicJson } from '../runtime/write-atomic-json.js';
import { readProjectStrategy } from './project-strategy-store.js';
import { withLedgerTransaction } from './launch-ledger.js';

// Each text is information: the state, that work can start now, and one optional command. None asks for an answer.
// Each also states that the explicit commands run only with the explicit authorization of the user.
const analysis = 'run kairo team analysts, then kairo team analyze --analyst CHOICE --yes; kairo team show lists the proposed team and kairo team approve --yes approves it';
export const asks = {
  not_git: 'This directory is not a Git repository, so Kairo team analysis is not available here. Work can start now. Optional: run git init so Kairo can analyze this project; git init runs only with the explicit authorization of the user.',
  no_team: `This project has no approved Kairo team, so delegation falls back to the session default model. Work can start now. Optional: ${analysis}. The analysis and the team approval run only with the explicit authorization of the user.`,
  suggested: 'This project has a proposed Kairo team that is not approved. Work can start now. Optional: review and approve it with kairo team show, then kairo team approve --yes. The team approval runs only with the explicit authorization of the user.',
  stale: `This project's approved Kairo team is stale. Work can start now. Optional: re-analyze it; ${analysis}. The analysis and the team approval run only with the explicit authorization of the user.`,
  default_team: `An official Kairo default team is available. This team provides model and role recommendations but is not yet approved for governed delegation. You can continue working inline. Governed delegation requires the applicable team admission and execution permissions. Project-specific team analysis is optional. If the user declines analysis, continue without asking again during this session.`,
  default_team_no_git: `An official Kairo default team is available. This team provides model and role recommendations but is not yet approved for governed delegation. You can continue working inline. Governed delegation requires the applicable team admission and execution permissions. Project-specific team analysis is optional and needs a Git repository (git init). Do not initialize Git without consent. If the user declines analysis, continue without asking again during this session.`,
};

export const ONBOARDING_RECORD_SCHEMA = 'kairo.onboarding/v1';

function recordPath(homeDir, projectPath, name = 'onboarding.json') {
  return join(harnessHomePaths(homeDir).sessionsDir, projectKeyForPath(projectPath), name);
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

/**
 * The record keeps every state already shown: `shownStates` maps an ask key (a key of `asks`, so the two default team variants are
 * distinct) to the time it was shown. A legacy record with one `shown: { state, shownAt }` entry reads as that single state, except a
 * legacy `default_team`, which is ambiguous between the two variants and suppresses neither.
 */
async function readRecord(path) {
  try {
    const doc = JSON.parse(await readFile(path, 'utf8'));
    if (!object(doc) || doc.schema !== ONBOARDING_RECORD_SCHEMA) return {};
    const shownStates = {};
    // A legacy default_team entry is ambiguous (the no-Git notice was saved under the same name), so it suppresses neither variant.
    if (object(doc.shown) && typeof doc.shown.state === 'string' && Object.hasOwn(asks, doc.shown.state) && doc.shown.state !== 'default_team'
      && timestamp(doc.shown.shownAt)) {
      shownStates[doc.shown.state] = doc.shown.shownAt;
    }
    if (object(doc.shownStates)) {
      for (const [key, at] of Object.entries(doc.shownStates)) if (Object.hasOwn(asks, key) && timestamp(at)) shownStates[key] = at;
    }
    const declined = object(doc.declined) && timestamp(doc.declined.declinedAt) ? doc.declined : undefined;
    return { shownStates, ...(declined ? { declined } : {}) };
  } catch { return {}; }
}

/**
 * The default team read, reusing `kairo team default` unchanged (account scope, persisted evidence only: no process, no network, no write).
 * That command reports failure through process.exitCode; onboarding must not inherit it, so the code is restored.
 */
async function readDefaultPresetViaTeamDefault(options, deps) {
  const { runTeamCli } = await import('./team-cli.js');
  const exitCode = process.exitCode;
  let output;
  try {
    await runTeamCli({ teamAction: 'default', json: true, cwd: options.cwd }, { ...deps, log: (line) => { output = line; } });
  } finally { process.exitCode = exitCode; }
  return JSON.parse(output);
}

const failureText = (error) => String(error?.message ?? error ?? 'unreadable').replace(/\s+/g, ' ').slice(0, 200);
const seatList = (preset) => (Array.isArray(preset?.recommended) && Array.isArray(preset?.provisional) ? [preset.recommended, preset.provisional] : null);

/** A summary of a readable preset, or `{ ok: false, error }`. Never throws and never reports a team as approved or authorized. */
async function summarizeDefaultTeam(options, deps, git) {
  try {
    const preset = await (deps.readDefaultPreset ?? readDefaultPresetViaTeamDefault)(options, deps);
    const seats = seatList(preset);
    if (!preset || typeof preset !== 'object') return { ok: false, error: 'the default team read returned no result' };
    if (preset.ok !== true) return { ok: false, error: failureText(preset.error ?? preset.errors?.[0]?.message ?? 'the default team read reported an error') };
    if (!seats) return { ok: false, error: 'the default team read returned no seat lists' };
    if (preset.authorization?.granted !== false) return { ok: false, error: 'the default team read did not report authorization as not granted' };
    const [recommended, provisional] = seats;
    if (preset.conditional != null && !Array.isArray(preset.conditional)) return { ok: false, error: 'the default team read returned an invalid conditional seat list' };
    const conditional = preset.conditional ?? [];
    return { ok: true, recommendedSeats: recommended.length, provisionalSeats: provisional.length,
      ...(conditional.length ? { conditionalSeats: conditional.length } : {}),
      launchableSeats: [...recommended, ...conditional, ...provisional].filter((seat) => seat?.launch?.launchable === true).length,
      provisionalOnly: recommended.length === 0 && conditional.length === 0 && provisional.length > 0, authorized: false, git };
  } catch (error) { return { ok: false, error: failureText(error) }; }
}

export async function runTeamOnboardingCli(options, deps = {}) {
  let cwd;
  try {
    cwd = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
  } catch (error) {
    if (!error.message?.startsWith('Architect requires a Git repository:')) throw error;
  }
  const homeDir = deps.homeDir ?? resolveHomeDir();
  const strategy = cwd ? await readProjectStrategy(homeDir, cwd) : null;
  const baseState = !cwd ? 'not_git' : strategy?.status ?? 'no_team';
  // A real strategy status always wins. Only without one is the official default team looked up, once; it is never stored or approved.
  const defaultTeam = ['not_git', 'no_team'].includes(baseState) ? await summarizeDefaultTeam(options, deps, Boolean(cwd)) : null;
  // Only a team with at least one recommended or provisional seat is presented as available; a readable preset with no seat keeps the original state.
  const state = defaultTeam?.ok && defaultTeam.recommendedSeats + (defaultTeam.conditionalSeats ?? 0) + defaultTeam.provisionalSeats >= 1 ? 'default_team' : baseState;
  // The key of the text shown: the two default team variants are distinct states in the record.
  const askKey = state === 'default_team' ? (cwd ? 'default_team' : 'default_team_no_git') : state;
  let ask = asks[askKey] ?? null;
  if (options.decline && options.recordAsk) throw new Error('Use either --record-ask or --decline, not both.');
  if (options.decline || (options.recordAsk && ask)) {
    const project = cwd ?? canonicalizeProjectPath(options.cwd ?? process.cwd());
    const shownPath = recordPath(homeDir, project);
    const declinePath = recordPath(homeDir, project, 'onboarding-decline.json');
    // Decline and record-ask take one shared lock, on a path that is never written, so it depends on neither record's contents: a
    // record-ask never emits advice after a concurrent decline was persisted, and an unreadable shown record never blocks a decline.
    const lockPath = recordPath(homeDir, project, 'onboarding-records');
    const transaction = deps.withLedgerTransaction ?? withLedgerTransaction;
    if (options.decline) {
      try {
        await transaction(lockPath, async (_rows, { fence }) => {
          await fence();
          await (deps.writeAtomicJson ?? writeAtomicJson)(declinePath, {
            schema: ONBOARDING_RECORD_SCHEMA, declined: { declinedAt: new Date().toISOString() },
          });
          return { result: null };
        });
      } catch (error) { throw new Error('Could not persist the onboarding decline.', { cause: error }); }
      ask = null;
    } else {
      try {
        ask = await transaction(lockPath, async (_rows, { fence }) => {
          const record = await readRecord(shownPath);
          const decision = await readRecord(declinePath);
          if (decision.declined || record.declined || Object.hasOwn(record.shownStates ?? {}, askKey)) return { result: null };
          await fence();
          await (deps.writeAtomicJson ?? writeAtomicJson)(shownPath, {
            schema: ONBOARDING_RECORD_SCHEMA, shownStates: { ...record.shownStates, [askKey]: new Date().toISOString() },
          });
          return { result: ask };
        });
      } catch (error) {
        // The record is what keeps the text from repeating: a failed write is reported, never answered as a success.
        throw new Error('Could not persist the onboarding record.', { cause: error });
      }
    }
  }
  const result = { ok: true, state, ask, ...(defaultTeam ? { defaultTeam } : {}) };
  (deps.log ?? console.log)(options.json ? JSON.stringify(result) : result.ask ?? (state === "active" ? "Kairo team is active." : `Kairo team state: ${state}.`));
  return result;
}
