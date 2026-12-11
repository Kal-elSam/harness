// Shared assertions for the live core -> hook -> simulated launch tests. Every assertion is about the EFFECTIVE launch: the
// input that reached the host launch (or the denial the host would have shown), not the directive the hook received.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { drive, negotiated, routeArgvs, factsOf } from './drive.js';
export { drive, negotiated, routeArgvs, factsOf };
export { agentEvent, reviewPrompt } from './drive.js';

export const directivesOf = out => out.answers.map(text => { try { return JSON.parse(text); } catch { return null; } });
export const ran = (out, sub) => out.runs.filter(argv => argv[2] === sub);
/** Ids that differ per run (execution ids in wrapper prompts) are normalized so two runs can be compared. */
export const normalized = value => JSON.parse(JSON.stringify(value).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>'));

/** The launch reached the host exactly as the orchestrator wrote it: nothing rewritten, nothing added. */
export function assertLaunchedUnchanged(out, index, event, message = '') {
  const outcome = out.outcomes.filter(o => !o.op)[index];
  assert.equal(outcome?.denied ?? null, null, `${message} the launch was not denied`);
  assert.equal(outcome?.launchedOnHost, 1, `${message} one launch reached the host`);
  assert.deepEqual(out.launches[firstLaunchOf(out, index)], event, `${message} the host launch is the unchanged input`);
}
/** Index into out.launches of the first host launch of the index-th launch event (denied events launch nothing). */
export const firstLaunchOf = (out, index) => out.outcomes.filter(o => !o.op).slice(0, index).reduce((sum, o) => sum + o.launchedOnHost, 0);
/** The host never saw a launch for this event, and a denial text carrying the code reached the orchestrator. */
export function assertDenied(out, index, code, row, message = '') {
  const outcome = out.outcomes.filter(o => !o.op)[index];
  assert.equal(outcome.launchedOnHost, 0, `${message} nothing reached the host launch`);
  assert.match(outcome.denied ?? '', new RegExp(`\\(${code}, ${row}\\)`), `${message} denied as ${code} ${row}: ${outcome.denied}`);
}
/** No ledger row and no accounting were written: the launch earns no credit and creates no evidence. */
export function assertNoAccounting(out, message = '') {
  assert.deepEqual([...ran(out, 'record-launch'), ...ran(out, 'record-outcome')], [], `${message} no ledger rows were written`);
}

/**
 * S10 (R1): the task of a redirected wrapper launch travels as data, never in the wrapper prompt. These are the bytes the hook handed over for the launch (the role and
 * execution id lines, then the task unchanged), read from the private hand-over file the prompt names, or undefined when the prompt names no file.
 */
export const handedTask = launched => {
  const file = /^kairo-task-file: (\/[^\n]+)$/m.exec(launched?.prompt ?? '')?.[1];
  return file === undefined ? undefined : readFileSync(file, 'utf8');
};
