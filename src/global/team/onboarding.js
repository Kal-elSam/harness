import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { readProjectStrategy } from './project-strategy-store.js';

const analysis = 'On yes, run kairo team analysts, let the user pick an analyst, then run kairo team analyze --analyst CHOICE --yes. Show the proposed team with kairo team show and ask for approval before running kairo team approve --yes.';
const decline = 'On no, continue and do not ask again this session.';
export const asks = {
  not_git: `Kairo team analysis needs a Git repository. Before any other work, ask the user one question whether to run git init so Kairo can analyze this project. Do not initialize Git without consent. ${decline}`,
  no_team: `This project has no approved Kairo team, so delegation falls back to the session default model. Before any other work, ask the user one question whether to analyze the project now. ${analysis} ${decline}`,
  suggested: `This project has a proposed Kairo team that is not approved. Before any other work, ask the user one question whether to review and approve it. On yes, run kairo team show, show the proposed team and ask for approval before running kairo team approve --yes. ${decline}`,
  stale: `This project's approved Kairo team is stale. Before any other work, ask the user one question whether to re-analyze it now. ${analysis} ${decline}`,
  default_team: `An official Kairo default team is available. This team provides model and role recommendations but is not yet approved for governed delegation. You can continue working inline. Governed delegation requires the applicable team admission and execution permissions. Project-specific team analysis is optional. If the user declines analysis, continue without asking again during this session.`,
  default_team_no_git: `An official Kairo default team is available. This team provides model and role recommendations but is not yet approved for governed delegation. You can continue working inline. Governed delegation requires the applicable team admission and execution permissions. Project-specific team analysis is optional and needs a Git repository (git init). Do not initialize Git without consent. If the user declines analysis, continue without asking again during this session.`,
};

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

/** Read-only onboarding advice; consent and analysis remain in the conversation. */
export async function runTeamOnboardingCli(options, deps = {}) {
  let cwd;
  try {
    cwd = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
  } catch (error) {
    if (!error.message?.startsWith('Architect requires a Git repository:')) throw error;
  }
  const strategy = cwd ? await readProjectStrategy(deps.homeDir ?? resolveHomeDir(), cwd) : null;
  const baseState = !cwd ? 'not_git' : strategy?.status ?? 'no_team';
  // A real strategy status always wins. Only without one is the official default team looked up, once; it is never stored or approved.
  const defaultTeam = ['not_git', 'no_team'].includes(baseState) ? await summarizeDefaultTeam(options, deps, Boolean(cwd)) : null;
  // Only a team with at least one recommended or provisional seat is presented as available; a readable preset with no seat keeps the original state.
  const state = defaultTeam?.ok && defaultTeam.recommendedSeats + defaultTeam.provisionalSeats >= 1 ? 'default_team' : baseState;
  const ask = state === 'default_team' ? asks[cwd ? 'default_team' : 'default_team_no_git'] : asks[state] ?? null;
  const result = { ok: true, state, ask, ...(defaultTeam ? { defaultTeam } : {}) };
  (deps.log ?? console.log)(options.json ? JSON.stringify(result) : result.ask ?? 'Kairo team is active.');
  return result;
}
