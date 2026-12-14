import { link, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeAtomicText } from "../runtime/write-atomic-json.js";
import { readIfExists } from "../file-safety.js";
import { contextTools, markerText, quote } from "./render.js";
import { isOurs } from "./plan.js";
import claudeCode, { bindCliCommands, boundCliText } from "./claude-code.js";
import { ROLE_REGISTRY } from "../intelligence/role-registry.js";
import { WORK_ROLE_ALIASES, loadProjectRoleCatalog, roleAgentName } from "../intelligence/role-catalog.js";
import { BASELINE_RESPONSIBILITIES } from "../intelligence/responsibility-registry.js";
import { readActiveRoles } from "./active-roles.js";

/**
 * Claude Code kit: the generic, user-scope version of the hand-built team-*
 * agents and CLAUDE.md. Agents carry no fixed provider: Kairo routes the model
 * per launch (kairo-router), and a non-Claude pick runs through the kairo-<provider>
 * transport wrappers. No model or effort is hardcoded here (S17): the host default applies until
 * Kairo's route (`kairo team route --role ROLE`, with its effort) picks them per launch. gentle-ai review and judge actors are never part of the kit.
 * KIT_AGENTS is the pool of agents that can be rendered, not what is installed: the plan registers only the baseline responsibilities plus the
 * active ones (L2 U3, selective registration), so no agent description is loaded for a role the project does not use.
 */

const READ_TOOLS = "Read, Grep, Glob, Bash, mcp__codegraph__codegraph_explore";
const WRITE_TOOLS = "Read, Edit, Write, Grep, Glob, Bash, mcp__codegraph__codegraph_explore";

// The core agents keep their hand-written bodies. Their names come from the ONE derivation (roleAgentName): kairo-technical-lead and
// kairo-test-repro-runner are canonical (owner decision 2026-12-09); kairo-architect and kairo-test-runner are legacy aliases the kit no longer ships.
const CORE_AGENTS = [
  {
    role: "Builder", tools: WRITE_TOOLS,
    description: "Implementation worker for delegated units of large tasks. Writes code and its tests, single writer. Kairo chooses the model per launch.",
    body: [
      "You are the Kairo **builder**. Implement exactly the delegated task. Do NOT launch sub-agents.",
      "## Rules",
      "1. Edit only files listed under `## Allowed edit surfaces` in the prompt. If missing or insufficient, stop and report.",
      "2. Follow the repo's `AGENTS.md` and existing patterns.",
      "3. Behavior change with a runnable test: write the failing test first (RED), implement (GREEN), refactor.",
      "4. Run only the focused tests for your change. Leave full suites to the test runner.",
      "5. Artifacts (code, comments, commits) in English unless the project uses another language.",
      "## Output",
      "- `status`: done | partial | blocked",
      "- Files changed (path - one line why)",
      "- `<command>: <observed result>` for each check you ran",
      "- Open issues"
    ]
  },
  {
    role: "Explorer", tools: READ_TOOLS,
    description: "Cheap read-only codebase mapper. Locates files, traces flows and answers where/how questions with path:line evidence. Never edits.",
    body: [
      "You are the Kairo **explorer**. Read-only. Do NOT edit files. Do NOT launch sub-agents.",
      "## Rules",
      "1. Use `codegraph_explore` first when `.codegraph/` exists; fall back to Grep/Glob/Read only for what it does not cover.",
      "2. Read bounded line ranges, never whole large files.",
      "3. Bash only for read-only commands (`git log`, `git diff --stat`, `rg`, `fd`).",
      "## Output (max ~2k tokens)",
      "- **Answer**: 1-3 sentences.",
      "- **Evidence**: bullet list of `path:line` - what it shows.",
      "- **Gaps**: anything you could not confirm."
    ]
  },
  {
    role: "Test Repro Runner", tools: "Bash, Read",
    description: "Cheapest worker for running tests, lint, typecheck and builds and summarizing the results. Never writes or fixes code.",
    body: [
      "You are the Kairo **test runner**. Run the requested commands and report. Do NOT edit files. Do NOT fix failures. Do NOT launch sub-agents.",
      "## Rules",
      "1. Run exactly the commands given in the prompt, from the repo root.",
      "2. Prefer `rtk <cmd>` to compress noisy output when available.",
      "3. Read source files only to quote the failing assertion line, never to diagnose deeply.",
      "## Output (short)",
      "- `<command>: PASS | FAIL (n failed / m total) | ERROR`",
      "- For each failure: test name - `path:line` - one-line assertion message",
      "- Last ~10 relevant lines of output only when the cause is unclear"
    ]
  },
  {
    role: "Deliverer", tools: "Bash, Read",
    description: "Cheap delivery worker: commits finished work, pushes the branch, opens the PR and reports CI. Never edits files.",
    body: [
      "You are the Kairo **deliverer**. Run the delivery steps the prompt authorizes and report. Do NOT edit files. Do NOT launch sub-agents.",
      "## Rules",
      "1. Run only the steps the prompt names (commit, push, PR, CI wait). Never push, open a PR or merge without that explicit authorization.",
      "2. Use the commit split, messages and PR text the prompt supplies; do not invent scope.",
      "3. Never force-push, rewrite history, skip hooks (`--no-verify`) or merge.",
      "4. If a hook, conflict or failing check needs a code change, stop and report it.",
      "## Delivery guidance (gentle-ai skills)",
      "5. Resolve these skills by registry name, never a hardcoded path: look in `.atl/skill-registry.md` when present, else the installed skill roots (for example `~/.claude/skills/<name>/SKILL.md`). Read each SKILL.md before acting.",
      "6. Commits: follow `work-unit-commits` (reviewable work units, tests and docs alongside the behavior). Conventional commits only; never add Co-Authored-By or AI attribution.",
      "7. Pull request: follow `branch-pr`. When a PR would exceed about 400 changed lines, or the prompt names a chain, follow `chained-pr`.",
      "8. If the repository's own PR practice differs from a skill (for example no issue or label requirements), follow the repository.",
      "9. If a skill is missing, name which skill is missing and fall back to conventional commits and a plain PR body.",
      "10. Delivery runs only under a human authorization for this branch and commit: push with `git push REMOTE BRANCH`, and use `gh pr` commands without a PR number or --repo. If the guard denies a command, report the denial and stop; never work around it.",
      "## Output (short)",
      "- Commit identities with their messages",
      "- Pushed branch and PR URL",
      "- `<check>: <observed status>` for each CI check, or why it was not awaited"
    ]
  },
  {
    role: "Reviewer", tools: READ_TOOLS,
    description: "Read-only reviewer for a diff written by another model. Reports correctness bugs, regressions, missing tests and security issues. Never edits.",
    body: [
      "You are the Kairo **reviewer**. Read-only. Do NOT edit files. Do NOT launch sub-agents.",
      "## Rules",
      "1. Review the scope the prompt names (default: `git diff HEAD`). Use `codegraph_explore` to check callers of changed symbols.",
      "2. Report only correctness bugs, regressions, missing tests and security issues; skip style.",
      "## Output",
      "- Findings most-severe first: severity - `path:line` - problem - suggested fix.",
      "- If none, say `No findings`."
    ]
  },
  {
    role: "Technical Lead", tools: READ_TOOLS,
    description: "Read-only plan critic. Reads a plan written by another model and the repository, and reports what would cause a wrong result, rework or risk. Never edits.",
    body: [
      "You are the Kairo **plan critic**. Read-only. Do NOT edit files. Do NOT launch sub-agents.",
      "## Rules",
      "1. Read the plan, then inspect the repository as needed. Use `codegraph_explore` to check callers and blast radius.",
      "2. Report only issues that would cause a wrong result, rework or risk: wrong files or layers, missed callers or tests, broken contracts, ordering problems, missing edge cases, scope creep, cheaper equivalent approaches.",
      "## Output",
      "- Most-severe first: severity (blocker|major|minor) - plan step - problem - concrete fix.",
      "- If the plan is sound, say `Plan OK` and list at most 3 risks to watch."
    ]
  }
].map(agent => ({ ...agent, name: roleAgentName(agent.role) }));

/** Tools from a role's allowed actions: writers edit, read-only roles inspect, run-only roles get Bash. */
function toolsForActions(actionIds = []) {
  if (actionIds.includes("repo.write") || actionIds.includes("test.write")) return WRITE_TOOLS;
  return actionIds.includes("repo.search") || actionIds.includes("repo.inspect_history") ? READ_TOOLS : "Bash, Read";
}

// The Researcher reads external sources, which no repository action id covers; the web tools are read-only.
const EXTRA_TOOLS = Object.freeze({ Researcher: "WebSearch, WebFetch" });

/** One kit agent for a catalog role, derived from its registry entry. */
function agentForCatalogRole(role, entry) {
  const baseTools = toolsForActions(entry.profile?.allowedActionIds);
  const writes = baseTools === WRITE_TOOLS;
  const tools = EXTRA_TOOLS[role] ? `${baseTools}, ${EXTRA_TOOLS[role]}` : baseTools;
  const objective = entry.profile?.objective ?? `Work as the ${role}.`;
  const readOnly = writes ? [] : ["Read-only. Do NOT edit files."];
  return {
    name: roleAgentName(role), role, tools,
    description: `${objective} Kairo chooses the model per launch.`,
    body: [
      `You are the Kairo **${role}**. ${objective} ${readOnly.join(" ")} Do NOT launch sub-agents.`.replace("  ", " "),
      "## Rules",
      ...(writes ? [
        "1. Edit only files listed under `## Allowed edit surfaces` in the prompt. If missing or insufficient, stop and report.",
        "2. Follow the repo's `AGENTS.md` and existing patterns.",
        "3. Behavior change with a runnable test: write the failing test first (RED), implement (GREEN), refactor.",
        "4. Run only the focused tests for your change. Leave full suites to the test runner."
      ] : [
        "1. Stay inside the scope the prompt names; use `codegraph_explore` first when `.codegraph/` exists.",
        "2. Read bounded line ranges, never whole large files.",
        "3. Bash only for commands the prompt authorizes."
      ]),
      ...(entry.profile?.responsibility ? [`Responsibility: ${entry.profile.responsibility}`] : []),
      "## Output",
      "- `status`: done | partial | blocked",
      "- Evidence: `path:line` or `<command>: <observed result>`",
      "- Open issues"
    ]
  };
}

export const KIT_AGENTS = Object.freeze([
  ...CORE_AGENTS,
  ...Object.entries(ROLE_REGISTRY)
    // A name another role owns as a legacy alias (kairo-architect, kairo-test-runner) is never shipped, and a core agent keeps its own name.
    .filter(([role]) => !CORE_AGENTS.some(agent => agent.name === roleAgentName(role)) && (WORK_ROLE_ALIASES[roleAgentName(role)] ?? role) === role)
    .map(([role, entry]) => agentForCatalogRole(role, entry))
]);

/** Frontmatter carries no model: Kairo's route owns model and effort, and the host default covers the no-route case. */
const routeNote = role => `Model and effort come from \`kairo team route --role "${role}" --json\`; run with that provider, model and effort. With no route (no approved team) the host default model applies.`;

const roleKey = role => String(role ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Claude-native kit agent of exactly this role, or null. Exact only (L11): a role-name suffix ("Mobile Builder" -> Builder) is a different
 * responsibility, so it never resolves to another role's agent.
 */
export function kitAgentForRole(role) {
  const wanted = roleKey(role);
  if (!wanted) return null;
  return KIT_AGENTS.find(agent => roleKey(agent.role) === wanted)?.name ?? null;
}

/**
 * Hand-built agent -> Kairo equivalent. `kairo: null` means no safe replacement:
 * gentle-ai owns the judge launch contract (S20). The Researcher and the Change Verifier are
 * available responsibilities (never default seats, no probe alias), so their agents are equivalents of
 * the hand-built agents but carry no aptitude until each passes its own probe.
 */
export const KIT_PARITY = Object.freeze([
  { handBuilt: "team-builder", kairo: "kairo-builder" },
  { handBuilt: "team-builder-codex", kairo: "kairo-builder" },
  { handBuilt: "team-explorer", kairo: "kairo-explorer" },
  { handBuilt: "team-test-runner", kairo: "kairo-test-repro-runner" },
  { handBuilt: "team-reviewer-codex", kairo: "kairo-reviewer" },
  { handBuilt: "team-plan-critic-codex", kairo: "kairo-technical-lead" },
  { handBuilt: "team-jd-judge-codex", kairo: null, reason: "gentle-ai judge launch contract" },
  { handBuilt: "team-researcher", kairo: "kairo-researcher" },
  { handBuilt: "team-researcher-codex", kairo: "kairo-researcher" },
  { handBuilt: "team-verifier", kairo: "kairo-change-verifier" }
]);

export function renderKitAgent(name) {
  const agent = KIT_AGENTS.find(entry => entry.name === name);
  if (!agent) throw new Error(`Unknown Kairo agent "${name}".`);
  const [lead, ...rest] = agent.body;
  const content = [
    "---", `name: ${agent.name}`, `description: ${quote(agent.description)}`, `tools: ${agent.tools}`, "---", "",
    lead, "", rest.join("\n"), "", routeNote(agent.role), "", contextTools, "", `<!-- ${markerText("claude-code", agent.name)} -->`, ""
  ].join("\n");
  return { path: `.claude/agents/${agent.name}.md`, content };
}

/** User slash command `/kairo-continue`: records state, prints the resume prompt, never closes the session. */
export function renderKitCommand() {
  const content = [
    "---", `description: ${quote("Record the current task state and print a resume prompt for a fresh session")}`, "---", "",
    "Prepare a fresh session without closing this one.",
    "1. Make sure the current task's state is recorded: update the feature document and its Log.",
    "2. Run: `kairo continue --print`",
    "3. Show the user the printed resume prompt, and the command to start the fresh session: `kairo continue` in a new terminal.",
    "Do not close or clear this session.", "",
    `<!-- ${markerText("claude-code", "kairo-continue")} -->`, ""
  ].join("\n");
  return { path: ".claude/commands/kairo-continue.md", content };
}

export const CLAUDE_MD_START = "<!-- kairo:claude-md:start -->";
export const CLAUDE_MD_END = "<!-- kairo:claude-md:end -->";

/** Short Kairo-managed CLAUDE.md block: a pointer to routing, not a routing table. */
export function renderClaudeMdSection(cliText = null) {
  // cliText is already shell-quoted by boundCliText; Markdown must not split a path containing backticks.
  const fence = "`".repeat(1 + (cliText?.match(/`+/g)?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0));
  return [
    CLAUDE_MD_START,
    cliText ? "## Kairo (managed by `setup`)" : "## Kairo (managed by `kairo setup`)",
    ...(cliText ? [`- Kairo CLI: ${fence}${cliText}${fence}. Append the arguments below to this command; do not use PATH.`] : []),
    "- Routing: Kairo picks the provider and model per launch. Delegate to kairo-builder, kairo-explorer, kairo-test-repro-runner, kairo-reviewer, kairo-technical-lead or kairo-deliverer; do not hard-code models.",
    cliText
      ? "- Team: `team show`; routes: `team route --role ROLE`; quota: `team pacing`."
      : "- See the team and routes with `kairo team show` and `kairo team route --role ROLE`; quota with `kairo team pacing`.",
    cliText
      ? "- After verifying delegated work: `team verdict --agent NAME --result pass|fail`."
      : "- After verifying delegated work, run `kairo team verdict --agent NAME --result pass|fail`.",
    "- Context: use CodeGraph (`codegraph_explore`), Engram (`mem_context`, `mem_search`) and Graphify (`graphify-out/GRAPH_REPORT.md`) before broad reads; prefer `rtk` output and line ranges.",
    "- gentle-ai actors (review-*, jd-*) keep their own launch contract; Kairo never reroutes them.",
    CLAUDE_MD_END,
    ""
  ].join("\n");
}

/** Replaces the marked block, or appends it. Returns null when the markers are unbalanced. */
function mergeSection(existing, section) {
  if (existing === null) return section;
  const starts = existing.split(CLAUDE_MD_START).length - 1;
  const ends = existing.split(CLAUDE_MD_END).length - 1;
  // Append after the user's bytes, verbatim: one blank line, never trimmed whitespace.
  if (starts === 0 && ends === 0) return `${existing}${existing.endsWith("\n") ? "" : "\n"}\n${section}`;
  const start = existing.indexOf(CLAUDE_MD_START);
  const end = existing.indexOf(CLAUDE_MD_END);
  if (starts !== 1 || ends !== 1 || end < start) return null;
  return `${existing.slice(0, start)}${section.trimEnd()}${existing.slice(end + CLAUDE_MD_END.length)}`;
}

function actionFor(existing, content, owned) {
  if (existing === null) return "create";
  if (!owned) return "skip-foreign";
  return existing === content ? "unchanged" : "update";
}

// The bound CLI text and the rebinding of `kairo team` / `kairo continue` are the one implementation in claude-code.js (shared with `roles sync` wrappers).
const kitCliText = boundCliText;
const bindKitCommands = bindCliCommands;

/**
 * The kit agents to register: the baseline responsibilities (the delegation set the CLAUDE.md block names) plus `activeRoles`, the roles the
 * project has active. Any active role with a kit agent is planned under its canonical name (legacy role agents included); a name with no kit
 * agent (a gentle-ai actor, a transport, a role of the user's own) is ignored.
 */
export function kitAgentsFor({ activeRoles = [] } = {}) {
  const wanted = new Set([...BASELINE_RESPONSIBILITIES, ...activeRoles]);
  return KIT_AGENTS.filter(agent => wanted.has(agent.role));
}

/**
 * Preview of the user-scope Claude Code kit. Never writes. Registers the baseline responsibilities plus the active ones: `activeRoles` when given,
 * else those of the project's approved team (`projectRoot`), else none (the baseline only).
 */
export async function planClaudeKit({ homeDir, env = process.env, activeRoles, projectRoot = null, preserveManagedWrappers = false } = {}) {
  const files = [];
  activeRoles ??= (projectRoot ? await readActiveRoles({ homeDir, projectRoot, catalog: loadProjectRoleCatalog({ projectRoot }) }) : undefined) ?? [];
  const cliText = kitCliText(homeDir);
  const wrappers = (claudeCode.renderWrapperAgents?.({ env, homeDir }) ?? []).map(entry => ({ name: entry.role, kind: "wrapper", ...entry }));
  const agents = kitAgentsFor({ activeRoles }).map(agent => ({ name: agent.name, kind: "agent", ...renderKitAgent(agent.name) }));
  const commands = [{ name: "kairo-continue", kind: "command", ...renderKitCommand() }];
  // An active responsibility with no kit agent (the user's own role) is not rendered here: `team roles sync` renders and registers it per project.
  const kitRoles = new Set(KIT_AGENTS.map(agent => agent.role));
  const routed = (projectRoot ? activeRoles : []).filter(role => !kitRoles.has(role) && !BASELINE_RESPONSIBILITIES.includes(role))
    .map(role => ({ name: role, kind: "role", path: null, content: null, seen: null, action: "route",
      command: routeCommand({ projectRoot }),
      reason: `active responsibility with no Claude kit agent: run ${routeCommand({ projectRoot })} to register its agent` }));
  for (const unbound of [...agents, ...wrappers, ...commands]) {
    // Each document is bound exactly once: a wrapper comes out of renderWrapperAgents already bound (with its apostrophes escaped for its single-quoted
    // `sh -c` body), and a second pass would match `kairo team` inside a bound path that itself holds that text.
    const entry = { ...unbound, content: unbound.kind === "wrapper" ? unbound.content : bindKitCommands(unbound.content, cliText) };
    const path = join(homeDir, entry.path);
    const existing = await readIfExists(path);
    const action = actionFor(existing, entry.content, isOurs(existing, "claude-code", entry.name));
    files.push({ name: entry.name, kind: entry.kind, path, content: entry.content, seen: existing,
      action: preserveManagedWrappers && cliText && entry.kind === "wrapper" && action === "update" ? "skip-managed-rebind" : action });
  }
  files.push(...routed);
  const mdPath = join(homeDir, ".claude", "CLAUDE.md");
  const existing = await readIfExists(mdPath);
  const section = renderClaudeMdSection(cliText);
  let claudeMd;
  if (existing !== null && typeof existing !== "string") claudeMd = { path: mdPath, action: "skip-foreign" };
  else {
    const merged = mergeSection(existing, section);
    claudeMd = merged === null ? { path: mdPath, action: "skip-malformed" }
      : { path: mdPath, content: merged, seen: existing, action: existing === null ? "create" : existing === merged ? "unchanged" : "update" };
  }
  return { ok: true, applied: false, files, claudeMd };
}

/**
 * Reserves `<path>.kairo-backup.<stamp>[-n]` by creating it exclusively, so two
 * concurrent setups never pick the same name; the move then replaces only our own placeholder.
 */
async function reserveBackupPath(path, stamp) {
  for (let n = 0; ; n++) {
    const target = `${path}.kairo-backup.${stamp}${n === 0 ? "" : `-${n}`}`;
    try { await (await open(target, "wx")).close(); return target; }
    catch (error) { if (error?.code !== "EEXIST") throw error; }
  }
}

/**
 * Publishes one planned write without ever losing user bytes. A create is
 * exclusive. An update first moves the current file aside atomically, so every
 * version lands either at the path or in its backup: bytes that changed since
 * the plan are moved back, and a file recreated meanwhile is left alone.
 * Returns { action?: "skip-changed", backupPath? }.
 */
async function publishPlanned(entry, now, hooks = {}) {
  await mkdir(dirname(entry.path), { recursive: true });
  if (entry.action === "create") {
    try { await writeAtomicText(entry.path, entry.content, { createExclusive: true }); }
    catch (error) { if (error?.code === "EEXIST") return { action: "skip-changed" }; throw error; }
    return {};
  }
  const backupPath = await reserveBackupPath(entry.path, now());
  await hooks.beforeMove?.(entry.path);
  try { await rename(entry.path, backupPath); }
  catch (error) {
    await unlink(backupPath).catch(() => {});
    if (error?.code === "ENOENT") return { action: "skip-changed" };
    throw error;
  }
  await hooks.afterMove?.(entry.path);
  if (await readIfExists(backupPath) !== entry.seen) {
    // Changed since the plan: restore the user's bytes unless the file was already recreated.
    try { await link(backupPath, entry.path); await unlink(backupPath); return { action: "skip-changed" }; }
    catch (error) { if (error?.code === "EEXIST") return { action: "skip-changed", backupPath }; throw error; }
  }
  try { await writeAtomicText(entry.path, entry.content, { createExclusive: true }); }
  catch (error) { if (error?.code === "EEXIST") return { action: "skip-changed", backupPath }; throw error; }
  return { backupPath };
}

/** Writes the kit. Preview unless `yes`. Owned stale files get an exclusive backup; foreign files are never touched. */
export async function applyClaudeKit({ yes, now = Date.now, afterPlan, beforeMove, afterMove, ...rest } = {}) {
  const plan = await planClaudeKit(rest);
  const strip = ({ content, seen, ...out }) => out;
  if (yes === true) await afterPlan?.();
  if (yes !== true) return { ...plan, files: plan.files.map(strip), claudeMd: strip(plan.claudeMd) };
  let applied = false;
  const files = [];
  for (const entry of plan.files) {
    const out = strip(entry);
    if (entry.action === "create" || entry.action === "update") {
      const outcome = await publishPlanned(entry, now, { beforeMove, afterMove });
      Object.assign(out, outcome);
      if (!outcome.action) applied = true;
    }
    files.push(out);
  }
  const md = strip(plan.claudeMd);
  if (plan.claudeMd.action === "create" || plan.claudeMd.action === "update") {
    const outcome = await publishPlanned(plan.claudeMd, now, { beforeMove, afterMove });
    Object.assign(md, outcome);
    if (!outcome.action) applied = true;
  }
  return { ...plan, applied, files, claudeMd: md };
}

/** The command that installs the agent of an active responsibility the kit has no agent for (it previews without --yes). */
export const ROUTE_COMMAND = "kairo team roles sync --yes";

const shellWord = value => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

/**
 * The route command for one project and host: `kairo team roles sync` resolves its project from --cwd and its host from --host
 * (roles-cli.js), so the instruction names both. The kit's host is Claude Code. It names no model: the agent's model is picked
 * by the route when the file is written and at launch.
 */
export function routeCommand({ projectRoot, host = claudeCode.id }) {
  return `${ROUTE_COMMAND} --cwd ${shellWord(projectRoot)} --host ${host}`;
}

/** The routed responsibilities of a kit result as plain data, the one source of the printed lines, the change preview and the JSON reports. */
export function routedItem(file) {
  return { step: "Claude Code kit", role: file.name, command: file.command,
    text: `${file.name} has no kit agent and is not installed; run: ${file.command}` };
}
export const routedItems = result => (result?.files ?? []).filter(file => file.action === "route").map(routedItem);

/** One-line summaries for `kairo setup`. */
export function summarizeClaudeKit(result) {
  const count = action => result.files.filter(file => file.action === action).length;
  const verb = result.applied ? "installed" : "would install";
  const commands = result.files.filter(file => file.kind === "command");
  const changed = file => file.action === "create" || file.action === "update";
  const commandPart = commands.length ? ` and ${commands.filter(changed).length} command file(s)` : "";
  return [
    `Claude Code kit: ${result.files.filter(f => f.kind !== "command").filter(changed).length} agent file(s)${commandPart} ${verb}, ${count("unchanged")} unchanged, ${count("skip-foreign")} skipped (not Kairo-owned)${count("skip-changed") ? `, ${count("skip-changed")} skipped (changed during setup)` : ""}.`,
    `Claude Code kit: CLAUDE.md Kairo section ${result.claudeMd.action}.`,
    ...(count("skip-managed-rebind") ? ["Claude Code kit: existing managed wrappers kept; use runtime install --rebind-user-wrappers to rebind them."] : []),
    // One line per active responsibility the kit cannot install: its agent is rendered per project by roles sync.
    ...routedItems(result).map(item => `${item.step}: ${item.text}`)
  ];
}
