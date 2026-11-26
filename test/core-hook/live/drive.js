// Drives the live runner (real core, real hook, recorded host launch) for one scenario in a matrixWorld's scratch.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { WORKTREE, KAIRO_BIN, coreEnv } from '../helpers.js';
import { assistantMessage, writeTranscript } from '../../helpers/claude-transcript.js';

export const HOOKS = join(WORKTREE, 'integrations', 'claude-code', 'kairo-router', 'hooks');
export const REGISTER = join(HOOKS, 'register.ts');
const LOADER = join(WORKTREE, 'test', 'core-hook-t0', 'hook-loader', 'register-loader.mjs');
const RUNNER = join(WORKTREE, 'test', 'core-hook', 'live', 'runner.mjs');

export const agentEvent = (subagent_type, extra = {}) => ({ tool: 'Agent', subagent_type, description: 'work', prompt: 'Do the work.', ...extra });
export const reviewPrompt = (taskId = 'task-1') => `Review it.\nKairo-Task-Id: ${taskId}\n`;

/** The included model the parent conversation of a world runs unless a scenario names another one (L11). */
export const DEFAULT_PARENT_MODEL = 'claude-sonnet-5-5';
export const SESSION_ID = '00000000-0000-4000-8000-0000000c0de0';

/**
 * The Claude session of a scenario (Slice 1 continuation, L11): every Agent event gets a tool_use id (kept when the test gave one) and the
 * session transcript, under the world's scratch `<home>/.claude/projects`, holds one assistant parent message per event, served by
 * `parentModel`. `parentModel: null` writes no transcript (the hook then has no transcript path); `transcript` replaces the records.
 */
function sessionOf(w, scenario) {
  const events = (scenario.events ?? []).map((event, index) => (event.op || event.tool_use_id ? event : { ...event, tool_use_id: `toolu_t2_${index}` }));
  const sessionId = scenario.sessionId ?? SESSION_ID;
  const parentModel = scenario.parentModel === undefined ? DEFAULT_PARENT_MODEL : scenario.parentModel;
  if (parentModel === null && !scenario.transcript) return { events, sessionId, transcriptPath: undefined };
  const home = (scenario.coreEnv ?? coreEnv(w.dirs)).HOME;
  const records = scenario.transcript ?? events.filter(event => !event.op).map(event => assistantMessage({ sessionId, model: parentModel, toolUseIds: [event.tool_use_id] }));
  return { events, sessionId, transcriptPath: writeTranscript(home, sessionId, records, { project: '-t2-world' }) };
}

/**
 * @param w a matrixWorld
 * @param scenario { events, options, faults, results, kairoBin, registerTs, files, coreEnv, hookEnv, project, parentModel, transcript, sessionId }
 *   project: the launch cwd (default: the world's project; pass a linked worktree to launch from it)
 *   coreEnv: the environment of every kairo child (default: the scratch HOME and HARNESS_HOME); hookEnv: what the hook's env.get sees
 *   (default: the same HOME and HARNESS_HOME). The hook can read real files only under the scratch root.
 *   parentModel: the model the parent messages ran (default DEFAULT_PARENT_MODEL; null: no transcript); transcript: explicit records.
 */
export function drive(w, scenario) {
  const file = join(w.dirs.root, `scenario-${Math.random().toString(36).slice(2)}.json`);
  const session = sessionOf(w, scenario);
  writeFileSync(file, JSON.stringify({ registerTs: pathToFileURL(scenario.registerTs ?? REGISTER).href, project: scenario.project ?? w.dirs.project, kairoBin: scenario.kairoBin ?? KAIRO_BIN,
    coreEnv: scenario.coreEnv ?? coreEnv(w.dirs), hookEnv: scenario.hookEnv, readRoot: w.dirs.root, options: scenario.options ?? { launchProtocol: true }, events: session.events, faults: scenario.faults, results: scenario.results, files: scenario.files,
    sessionId: session.sessionId, transcriptPath: session.transcriptPath }));
  const ran = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', pathToFileURL(LOADER).href, RUNNER], {
    cwd: w.dirs.root, encoding: 'utf8', timeout: 120000, env: { PATH: process.env.PATH, HOME: w.dirs.home, TMPDIR: w.dirs.tmp, T2_SCENARIO: file } });
  if (ran.status !== 0) throw new Error(`runner failed (${ran.status}): ${ran.stderr}\n${ran.stdout.slice(0, 500)}`);
  return JSON.parse(ran.stdout.trim().split('\n').at(-1));
}
export const routeArgvs = out => out.runs.filter(argv => argv[2] === 'route');
export const negotiated = out => routeArgvs(out).filter(argv => argv.includes('--launch-protocol'));
export const factsOf = argv => JSON.parse(argv[argv.indexOf('--launch-facts') + 1]);
