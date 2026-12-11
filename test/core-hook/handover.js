// L40 (S11): a governed launch reaches `team exec` the way the hook sends it. The core decides the attempt once (decideAttempt, the same gate the hook uses), the
// hand-over is written (stashTask), and exec runs the attempt by its digest alone: the pair, role and sandbox come from the attempt record, never from the caller.
// A refusal of the core decision is written to the caller's stderr with the text exec would have written, and nothing is spawned. The expectations of the tests that
// use this helper are unchanged; only the route into exec changed, because exec refuses a governed launch that no attempt names (launch_attempt_required).
import { randomUUID } from 'node:crypto';
import { decideAttempt, runTeamExecCli, stashTask } from '../../src/global/team/team-exec.js';
import { resolveProjectRoot } from '../../src/global/architect/architect-store.js';
import { extractTaskMarker } from '../../src/global/team/task-identity.js';

const executionIdOf = task => /^Kairo-Execution-Id: ([^\r\n]+?)\r?$/m.exec(task)?.[1]?.trim() ?? null;

/** Runs exec for `options` through its hand-over. `deps.stdin` is read once; the task must carry its Kairo-Execution-Id line. */
export async function handedExec(options, deps) {
  const chunks = [];
  for await (const chunk of deps.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  // One hand-over per execution id: each call takes a fresh id, written into the bytes it hands over and then runs.
  const bytes0 = Buffer.concat(chunks);
  const text0 = bytes0.toString('utf8'), fresh = `Kairo-Execution-Id: ${randomUUID()}`;
  // A task without an id line gets one, as the hook writes it; a task with one keeps its position and takes a fresh id.
  // A caller's explicit task id travels the way the hook sends it, as the task marker line of the bytes (the attempt carries the task, the launch reads it from the task).
  const marked = options.taskId !== undefined && !/^Kairo-Task-Id: /m.test(text0) ? `Kairo-Task-Id: ${options.taskId}\n${text0}` : text0;
  const bytes = Buffer.from(/^Kairo-Execution-Id: [^\r\n]+/m.test(marked) ? marked.replace(/^Kairo-Execution-Id: [^\r\n]+/m, fresh) : `${fresh}\n${marked}`, 'utf8');
  const task = bytes.toString('utf8');
  const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
  let attempt;
  try {
    // The role comes from --role or the task's own kairo-role line, as task-stash reads it; exec still checks both against each other.
    attempt = await decideAttempt({ homeDir: deps.homeDir, projectRoot, role: options.role ?? /^kairo-role: ([^\r\n]+?)\r?$/m.exec(task)?.[1]?.trim() ?? undefined, provider: options.provider, model: options.model, effort: options.effort,
      taskId: options.taskId ?? extractTaskMarker(task), executionId: executionIdOf(task), sandbox: options.sandbox, deps: { gateDeps: deps } });
  } catch (error) {
    (deps.stderr ?? process.stderr).write(`${error.message}\n`);
    return 1;
  }
  const { sha256 } = stashTask({ homeDir: deps.homeDir, bytes, attempt, projectRoot });
  const { provider: _provider, model: _model, effort: _effort, taskId: _taskId, ...rest } = options;
  return runTeamExecCli({ ...rest, taskSha256: sha256 }, { ...deps, stdin: [bytes] });
}
