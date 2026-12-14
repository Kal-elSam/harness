import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { resolveHomeDir, harnessHomePaths, realToolRefusal } from "../paths.js";
import { projectKeyForPath } from "../next/project-key.js";
import { resolveActiveHost } from "../hosts/active-host.js";
import { createProviderSpawnSync } from "../runtime/provider-env.js";
import { effectiveLaunchBilling } from "../intelligence/effective-model.js";

const DONE_WORDS = /\b(done|complete|completed|closed)\b/i;
const DONE_TOKEN = /^(done|complete|completed|closed)$/i;
const OPEN_WORDS = /^\s*(pending|open|todo|in progress|blocked)\b/i;

/** Status of a "- T..." line: the trailing segment after the last " — ", or a bare status token before the first " — "; never the description. */
function tLineDone(line) {
  const parts = line.split(" — ");
  const trailing = parts.length > 1 ? parts[parts.length - 1] : "";
  // An explicit trailing open status wins over any completion word earlier in the line.
  if (OPEN_WORDS.test(trailing)) return false;
  if (DONE_WORDS.test(trailing)) return true;
  const head = parts[0].replace(/^- T\d+\s*(\[[^\]]*\]\s*)*:?/, "");
  return head.split(/[,;]/).some(token => DONE_TOKEN.test(token.trim().replace(/[.()]/g, "")));
}
const LAUNCHABLE = { claude: "claude", codex: "codex" };
const PRINT_ONLY = new Set(["gentle-shell", "pi", "opencode"]);

/** Unfinished tasks under `## Tasks`: "- [ ] ..." boxes and "- T..." lines without a done/closed word. */
export function parseTasks(markdown) {
  const lines = String(markdown ?? "").split("\n");
  const start = lines.findIndex(line => /^##\s+Tasks\b/.test(line));
  if (start < 0) return { tasks: [], next: null };
  const tasks = [];
  for (let i = start + 1; i < lines.length && !/^##\s/.test(lines[i]); i += 1) {
    const line = lines[i];
    const box = line.match(/^- \[( |x|X)\]\s/);
    if (box) tasks.push({ line: line.trim(), done: box[1] !== " " });
    else if (/^- T\d+/.test(line)) tasks.push({ line: line.trim(), done: tLineDone(line) });
  }
  return { tasks, next: tasks.find(task => !task.done)?.line ?? null };
}

/** Branch named on the header's `Branch:` line, or null. */
export function parseBranch(markdown) {
  const header = String(markdown ?? "").split("\n").slice(0, 8).join("\n");
  const match = header.match(/\bBranch:\s*`?([A-Za-z0-9._/-]+)`?/);
  return match ? match[1].replace(/[.,;]+$/, "") : null;
}

// The default engram launch of the session flows. Under test it refuses to reach a real engram binary (paths.js realToolRefusal)
// and returns the refusal the way spawnSync reports a launch error; outside tests it is the plain spawnSync.
export function spawnEngram(args, timeout) {
  const refusal = realToolRefusal("engram");
  if (refusal) return { pid: 0, output: [null, "", ""], stdout: "", stderr: "", status: null, signal: null, error: refusal };
  return spawnSync("engram", args, { encoding: "utf8", timeout });
}

export function defaultDeps() {
  return {
    homeDir: resolveHomeDir(),
    env: process.env,
    now: () => new Date(),
    isTTY: Boolean(process.stdout.isTTY),
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
    git: (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim(),
    spawn: (command, args, opts) => spawnSync(command, args, opts),
    engram: args => spawnEngram(args, 15000),
    fs: { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync, renameSync, unlinkSync }
  };
}

export function tryGit(deps, args, cwd, fallback = null) {
  try { return deps.git(args, cwd); } catch { return fallback; }
}

export function listFeatureDocs(deps, root) {
  const dir = join(root, "odd", "tasks");
  let names;
  try { names = deps.fs.readdirSync(dir).filter(name => name.endsWith(".md")); } catch { return []; }
  return names.map(name => {
    const path = join(dir, name);
    const text = deps.fs.readFileSync(path, "utf8");
    return { name: name.slice(0, -3), path, text, mtime: deps.fs.statSync(path).mtimeMs, ...parseTasks(text), branch: parseBranch(text) };
  }).sort((a, b) => b.mtime - a.mtime);
}

export function pickFeature(docs, { feature, branch }) {
  if (feature) {
    const wanted = feature.replace(/\.md$/, "");
    return docs.find(doc => doc.name === wanted) ?? null;
  }
  return docs.find(doc => branch && doc.branch === branch)
    ?? docs.find(doc => doc.next !== null) ?? null;
}

export function buildResumePrompt({ feature, docPath, nextTask, branch, checkpointPath }) {
  return [
    `Resume the feature "${feature}" in a fresh session.`,
    `Feature document: ${docPath}. Read it until ## Log, then read the Log.`,
    `Next task: ${nextTask}`,
    `Branch: ${branch}. Checkpoint: ${checkpointPath}.`,
    `First run mem_context and mem_search for odd/${feature}, then continue with the next task.`
  ].join("\n");
}

const HANDOFF_SECTIONS = ["Effective state", "Standing decisions", "Evidence", "Blockers", "Next operation", "Pending authorizations"];

/** Carry the last explicit entry for each handoff field from the feature's existing log. */
function checkpointHandoff(text) {
  const entries = new Map();
  let inLog = false, section = null, fence = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    } else if (!fence) {
      if (/^##\s/.test(line)) {
        inLog = /^##\s+Log\s*$/.test(line);
        section = null;
        continue;
      }
      const heading = /^#{3,6}\s+(.+?)\s*$/.exec(line);
      if (heading) {
        section = inLog && line.startsWith("### ") && HANDOFF_SECTIONS.includes(heading[1]) ? heading[1] : null;
        if (section) entries.set(section, []);
        continue;
      }
    }
    if (section) entries.get(section).push(line);
  }
  return HANDOFF_SECTIONS.flatMap(heading => {
    const body = entries.get(heading)?.join("\n").trim();
    return body ? [`### ${heading}`, body, ""] : [];
  });
}

function renderCheckpoint(c, handoff) {
  return [
    `# Checkpoint: ${c.feature}`, "",
    `- Feature document: ${c.docPath}`,
    `- Next task: ${c.nextTask}`,
    `- Branch: ${c.branch}`,
    `- Last commit: ${c.lastCommit}`,
    `- Uncommitted files: ${c.dirty}`,
    `- Saved at: ${c.savedAt}`, "",
    ...(handoff.length ? ["## Handoff notes", "", "This checkpoint records context; it never grants authorization.", "", ...handoff] : [])
  ].join("\n");
}

/** Engram's project: origin remote repository name; else the main checkout directory (a linked worktree resolves to it). */
export function engramProject(deps, root) {
  const url = tryGit(deps, ["remote", "get-url", "origin"], root);
  const name = url ? url.trim().replace(/[/\\]+$/, "").split(/[/:\\]/).pop().replace(/\.git$/, "") : "";
  if (name) return name;
  const common = tryGit(deps, ["rev-parse", "--path-format=absolute", "--git-common-dir"], root);
  return common && basename(common) === ".git" ? basename(dirname(common)) : basename(root);
}

/** Writes the Kairo checkpoint file and makes the best-effort Engram save. Never throws; the caller decides what to report. */
export function writeCheckpoint(deps, root, branch, doc) {
  const nextTask = doc.next ?? "(no unfinished task; all tasks are closed)";
  const lastCommit = tryGit(deps, ["log", "-1", "--format=%h %s"], root, "none");
  const status = tryGit(deps, ["status", "--porcelain"], root, "");
  const dirty = status ? status.split("\n").filter(Boolean).length : 0;
  const checkpointPath = join(harnessHomePaths(deps.homeDir).sessionsDir, projectKeyForPath(root), "checkpoints", `${doc.name}.md`);
  const info = { feature: doc.name, docPath: doc.path, nextTask, branch, lastCommit, dirty, savedAt: deps.now().toISOString() };
  const checkpoint = renderCheckpoint(info, checkpointHandoff(doc.text));
  const result = { ok: true, nextTask, checkpointPath, dirty, engramError: null, error: null };
  try {
    deps.fs.mkdirSync(dirname(checkpointPath), { recursive: true });
    // Temp file plus rename: a reader never sees a half-written checkpoint.
    const temp = `${checkpointPath}.${process.pid}.tmp`;
    deps.fs.writeFileSync(temp, checkpoint);
    deps.fs.renameSync(temp, checkpointPath);
  } catch (error) {
    return { ...result, ok: false, error: error.message };
  }
  try {
    const saved = deps.engram(["save", `Checkpoint ${doc.name}`, checkpoint, "--type", "architecture",
      "--project", engramProject(deps, root), "--topic", `odd/${doc.name}/checkpoint`]);
    if (!saved || saved.error || saved.status !== 0) result.engramError = saved?.error?.message ?? `exit ${saved?.status ?? "unknown"}`;
  } catch (error) {
    result.engramError = error.message;
  }
  return result;
}

/** Runs `kairo continue`. Returns the exit code; never closes or kills the current session. */
export function runContinue(options = {}, overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const cwd = options.cwd ?? process.cwd();
  const root = tryGit(deps, ["rev-parse", "--show-toplevel"], cwd, cwd);
  const branch = tryGit(deps, ["rev-parse", "--abbrev-ref", "HEAD"], root, "unknown");

  const docs = listFeatureDocs(deps, root);
  const doc = pickFeature(docs, { feature: options.feature, branch });
  if (!doc) {
    deps.stderr(`kairo continue: no feature document found in ${join(root, "odd", "tasks")}${options.feature ? ` for "${options.feature}"` : ""}.\n`);
    return 1;
  }

  const written = writeCheckpoint(deps, root, branch, doc);
  if (written.dirty > 0) deps.stderr(`warning: ${written.dirty} uncommitted file(s); the checkpoint records the count, commit or stash before the fresh session.\n`);
  if (!written.ok) {
    deps.stderr(`kairo continue: cannot write the checkpoint at ${written.checkpointPath}: ${written.error}\n`);
    return 1;
  }
  if (written.engramError) deps.stderr(`warning: engram save skipped (${written.engramError}); the Kairo checkpoint file is written.\n`);
  const { nextTask, checkpointPath } = written;

  const prompt = buildResumePrompt({ feature: doc.name, docPath: doc.path, nextTask, branch, checkpointPath });

  let hostId;
  if (options.host) hostId = options.host === "claude-code" ? "claude" : options.host;
  else {
    let active = null;
    try { active = resolveActiveHost({ env: deps.env }).id; } catch { /* ambiguous markers: fall back */ }
    hostId = active === "claude-code" ? "claude" : active ?? "claude";
  }
  const command = LAUNCHABLE[hostId];
  if (!command && !PRINT_ONLY.has(hostId)) {
    deps.stderr(`kairo continue: unsupported host "${hostId}". Use claude, codex or gentle-shell.\n`);
    return 1;
  }

  if (options.print || !deps.isTTY) {
    deps.stdout(`${prompt}\n`);
    return 0;
  }
  if (!command) {
    deps.stdout(`${prompt}\n`);
    deps.stdout(`Start a fresh ${hostId} session and paste the prompt above (the positional prompt is unverified for ${hostId}).\n`);
    return 0;
  }
  // Billing (correction batch L8): the effective model of the session is resolved and validated before the launch, then passed
  // explicitly. Claude: the explicit model, else ANTHROPIC_MODEL or the Claude settings model, through alias remaps. Codex: the
  // explicit model, else the Codex config model, else the account catalog default, listed in the account catalog. An unresolvable
  // or blocked model refuses the launch; another model is never chosen in its place.
  const billing = effectiveLaunchBilling({ provider: hostId, model: typeof options.model === "string" ? options.model : null, inherit: true, env: deps.env, cwd: root });
  if (billing.gate) {
    deps.stderr(`kairo continue: launch refused: ${billing.gate.message}\n`);
    deps.stderr(`Nothing was started. Set an included model explicitly (the Claude settings "model" or ANTHROPIC_MODEL for claude, the Codex config "model" for codex) and run kairo continue again.\n`);
    return 1;
  }
  const modelArgs = billing.model ? ["--model", billing.model] : [];
  // The host session is the user's own interactive session, so its environment cannot be enumerated (editor, git and terminal
  // variables): denylist mode of the canonical policy. Every billing or API-credential variable and every other known secret
  // (GH_TOKEN, NPM_TOKEN, AWS_*, ...) is removed at the point the process is created, and the host keeps running on its
  // subscription login. The caller's environment is never mutated. Two explicit `keep` entries, each with its reason:
  //  - SSH_AUTH_SOCK, SSH_AGENT_PID: the session runs git over ssh for the user.
  //  - CLAUDE_CODE_OAUTH_TOKEN, only when the host is claude: it is a Claude process that may be authenticated by that token
  //    (`claude setup-token`). Chosen over routing it as provider claude/exec because that allowlist would drop the editor, git
  //    and terminal variables of an interactive session; the token stays out of a codex or gentle-shell host.
  const keep = ["SSH_AUTH_SOCK", "SSH_AGENT_PID", ...(hostId === "claude" ? ["CLAUDE_CODE_OAUTH_TOKEN"] : [])];
  const launch = createProviderSpawnSync({ provider: "generic", kind: "exec", spawnImpl: deps.spawn, keep,
    denylistReason: "interactive host session inherits the user's shell environment, which cannot be enumerated; billing variables and secrets are removed" });
  let result;
  try {
    result = launch(command, [...modelArgs, prompt], { stdio: "inherit", cwd: root, env: deps.env });
  } catch (error) {
    if (error?.name !== "ProviderEnvPolicyError") throw error;
    deps.stderr(`kairo continue: ${error.message}\n`);
    return 1;
  }
  if (result?.error) {
    deps.stderr(`kairo continue: cannot start ${command}: ${result.error.message}\n`);
    return 1;
  }
  return result?.status ?? 1;
}
