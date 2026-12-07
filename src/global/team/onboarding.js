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

async function readRecord(path) {
  try {
    const doc = JSON.parse(await readFile(path, 'utf8'));
    if (!object(doc) || doc.schema !== ONBOARDING_RECORD_SCHEMA) return {};
    const shown = object(doc.shown) && typeof doc.shown.state === 'string' && Object.hasOwn(asks, doc.shown.state)
      && timestamp(doc.shown.shownAt) ? doc.shown : undefined;
    const declined = object(doc.declined) && timestamp(doc.declined.declinedAt) ? doc.declined : undefined;
    return { ...(shown ? { shown } : {}), ...(declined ? { declined } : {}) };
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
    return { ok: true, recommendedSeats: recommended.length, provisionalSeats: provisional.length,
      launchableSeats: [...recommended, ...provisional].filter((seat) => seat?.launch?.launchable === true).length,
      provisionalOnly: recommended.length === 0 && provisional.length > 0, authorized: false, git };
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
  const state = defaultTeam?.ok && defaultTeam.recommendedSeats + defaultTeam.provisionalSeats >= 1 ? 'default_team' : baseState;
  let ask = state === 'default_team' ? asks[cwd ? 'default_team' : 'default_team_no_git'] : asks[state] ?? null;
  if (options.decline && options.recordAsk) throw new Error('Use either --record-ask or --decline, not both.');
  if (options.decline || (options.recordAsk && ask)) {
    const project = cwd ?? canonicalizeProjectPath(options.cwd ?? process.cwd());
    const shownPath = recordPath(homeDir, project);
    const declinePath = recordPath(homeDir, project, 'onboarding-decline.json');
    try {
      if (options.decline) {
        await (deps.withLedgerTransaction ?? withLedgerTransaction)(declinePath, async (_rows, { fence }) => {
          await fence();
          await (deps.writeAtomicJson ?? writeAtomicJson)(declinePath, {
            schema: ONBOARDING_RECORD_SCHEMA, declined: { declinedAt: new Date().toISOString() },
          });
          return { result: null };
        });
        ask = null;
      } else {
        ask = await (deps.withLedgerTransaction ?? withLedgerTransaction)(shownPath, async (_rows, { fence }) => {
          const record = await readRecord(shownPath);
          const decision = await readRecord(declinePath);
          if (decision.declined || record.declined || record.shown?.state === state) return { result: null };
          await fence();
          await (deps.writeAtomicJson ?? writeAtomicJson)(shownPath, {
            ...record, shown: { state, shownAt: new Date().toISOString() }, schema: ONBOARDING_RECORD_SCHEMA,
          });
          return { result: ask };
        });
      }
    } catch (error) {
      if (options.decline) throw new Error('Could not persist the onboarding decline.', { cause: error });
      // A failed informational record must not prevent work from starting.
    }
  }
  const result = { ok: true, state, ask, ...(defaultTeam ? { defaultTeam } : {}) };
  (deps.log ?? console.log)(options.json ? JSON.stringify(result) : result.ask ?? (state === "active" ? "Kairo team is active." : `Kairo team state: ${state}.`));
  return result;
}
