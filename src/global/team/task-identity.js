import {
  ARCHITECT_SCHEMA, PLAN_STATES, assertTaskId, createArchitectureRequestKey, createTaskId, normalizeArchitectTask, sha256,
} from '../architect/architect-types.js';
import {
  canonicalTaskRoot, prepareTaskDirectory, readCanonicalTaskRecord, resolveHead, resolveProjectRoot, writeAtomicText,
} from '../architect/architect-store.js';
import { writeAtomicJson } from '../runtime/write-atomic-json.js';

// Only objects resolved in this process can carry a trusted status into a trace.
const resolved = new WeakSet();
export const isResolvedTaskIdentity = identity => resolved.has(identity);
export const validExecutionId = id => typeof id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(id) ? id : null;

// Internal callers may bind a real run id (including Architect's run_* ids).
// External execution ids are validated at their CLI/append boundary instead.
export function bindTaskExecution(identity, executionId) {
  if (!isResolvedTaskIdentity(identity)) return null;
  const bound = Object.freeze({ ...identity, executionId });
  resolved.add(bound);
  return bound;
}

export async function resolveTaskIdentity(projectRoot, rawId, deps = {}) {
  let taskIdStatus = 'absent';
  if (rawId !== undefined && rawId !== null) {
    try {
      assertTaskId(rawId);
      taskIdStatus = 'not_found';
    } catch { taskIdStatus = 'invalid'; }
    if (taskIdStatus !== 'invalid') {
      try { taskIdStatus = await (deps.readTaskRecord ?? readCanonicalTaskRecord)(projectRoot, rawId) ? 'linked' : 'not_found'; }
      catch { taskIdStatus = 'unreadable'; }
    }
  }
  // claimedTaskId can only deny credit later (S98 R2). It appears only when the value already passed
  // assertTaskId and the task was not found or unreadable, so arbitrary marker text is never persisted.
  const claimed = ['not_found', 'unreadable'].includes(taskIdStatus) ? { claimedTaskId: rawId } : {};
  const identity = Object.freeze({ taskId: taskIdStatus === 'linked' ? rawId : null, taskIdStatus, ...claimed });
  resolved.add(identity);
  return identity;
}

export function extractTaskMarker(text, marker = 'task') {
  if (marker === 'execution') {
    const lines = typeof text === 'string' ? [...text.matchAll(/^Kairo-Execution-Id:([^\r\n]*)\r?$/gm)] : [];
    const ids = lines.map(match => /^ ([A-Za-z0-9-]+)$/.exec(match[1])?.[1]);
    if (!ids.length || ids.some(id => !validExecutionId(id))) return null;
    return new Set(ids).size === 1 ? ids[0] : null;
  }
  const ids = new Set(typeof text === 'string' ? [...text.matchAll(/^Kairo-Task-Id: ([^\s]+)\r?$/gm)].map(match => match[1]) : []);
  // A deliberately invalid sentinel cannot impersonate an Architect id.
  return ids.size > 1 ? 'invalid:multiple-task-markers' : ids.values().next().value ?? null;
}

// kairo team task open: an operating interface over the canonical Architect store (S97 OD-U-2).
// It writes the same draft state a planning request creates before its plan exists, with the same
// id generation and exclusive directory allocation. No new state, store or automatic creation, and
// registering a task never grants authorship.
export async function openArchitectTask(projectRoot, title, deps = {}) {
  const task = normalizeArchitectTask(title);
  if (!task) throw new Error('Missing --title. Use kairo team task open --title TEXT.');
  const now = deps.now ?? new Date();
  const baseHead = resolveHead(projectRoot);
  // New tasks are registered in the canonical task root so every worktree of the repository resolves them.
  const taskRoot = await canonicalTaskRoot(projectRoot);
  const baseId = createTaskId(task, now);
  let taskId, paths;
  for (let attempt = 0; attempt < 100 && !paths; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${attempt + 1}`;
    taskId = `${baseId.slice(0, 96 - suffix.length)}${suffix}`;
    try { paths = await prepareTaskDirectory(taskRoot, taskId, { createExclusive: true }); }
    catch (error) { if (error?.code !== 'EEXIST') throw error; }
  }
  if (!paths) throw new Error('Unable to allocate a unique architecture task id.');
  const taskMarkdown = `# Task\n\n${task}\n`;
  const createdAt = now.toISOString();
  const status = {
    schema: ARCHITECT_SCHEMA, taskId, state: PLAN_STATES.DRAFT,
    // A request key unique to this id keeps a later planning request from reusing a registered task.
    requestKey: createArchitectureRequestKey({ projectRoot: taskRoot, baseHead, task, sessionId: `kairo-task-open:${taskId}` }),
    provider: 'codex', model: null, sessionId: null, projectRoot: taskRoot, baseHead,
    taskDigest: sha256(task), taskArtifactDigest: sha256(taskMarkdown), planArtifactDigest: null, usage: null,
    createdAt, updatedAt: createdAt, decisionAt: null, decisionHead: null,
    artifacts: { task: `.ai/tasks/${taskId}/task.md`, plan: `.ai/tasks/${taskId}/plan.md` },
  };
  await writeAtomicText(paths.taskPath, taskMarkdown);
  await writeAtomicJson(paths.statusPath, status);
  return { taskId, status, paths };
}

export async function runTaskOpenCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  try {
    const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const { taskId, status } = await openArchitectTask(projectRoot, options.title, deps);
    const result = { taskId, state: status.state, createdAt: status.createdAt, artifacts: status.artifacts };
    log(options.json ? JSON.stringify(result) : `Task registered: ${taskId}. Registering a task grants no authorship or credit.`);
    return result;
  } catch (error) {
    log(options.json ? JSON.stringify({ decision: 'ERROR', message: error.message }) : error.message);
    process.exitCode = 1;
    return null;
  }
}
