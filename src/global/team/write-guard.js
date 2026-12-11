import fs from 'node:fs';
import os from 'node:os';
import { posix } from 'node:path';
import { ROLE_REGISTRY } from '../intelligence/role-registry.js';
import { resolveScratchRoot } from './scratch-root.js';
import { shellTokens } from './shell-words.js';
import { DELIVERY_AUTHORIZATION_FILE, UNAUTHORIZABLE_OPERATIONS, classifyControlPlane, classifyDelivery, commandFileTargets, namesNoDelivery } from './delivery-commands.js';

const osTempDirectories = [os.tmpdir()];
try {
  osTempDirectories.push(fs.realpathSync(os.tmpdir()));
} catch {}
const osTempPrefixes = [...new Set(osTempDirectories)].map(directory => `${posix.normalize(directory).replace(/\/+$/, '')}/`);
// Legacy lexical rule. It still applies to every role except scratch-only (read-only and docs-only roles keep their previous
// behavior); scratch-only roles use scratchOnlyRule below.
const isScratchPath = path => path === '/dev/null' || path.startsWith('/tmp/') || path.startsWith('/private/tmp/') ||
  osTempPrefixes.some(prefix => path.startsWith(prefix));

/**
 * Write-target rules for scratch-only roles. The only allowed root is the private scratch root of the execution the guard serves
 * (scratch-root.js: `<home>/.harness/scratch/<executionId>`, mode 0700, owned by the current user, created by `kairo team exec` at launch).
 * The root is resolved from the trusted context (the execution identity the guard reads from its own environment and the Kairo home), never
 * from the tool call. The shared OS temp directory is not an authorization root and is not a fallback: with no identity, or a root that is
 * missing, not 0700, not owned by the current user or a symlink, there is no root at all and the only writable target is /dev/null. The root
 * itself is never a target, so `rm -rf`, `mkdir` or `touch` on the whole root is refused.
 *
 * Relative targets are denied outright. No host call carries a verified working directory (the Codex transport does not forward the
 * tool's workdir), so the guard cannot know where a relative path lands, and `cd` forms are covered by the same rule.
 *
 * Absolute paths are resolved physically, component by component, and `..` applies to the already-resolved parent. A tail that does
 * not exist yet is allowed only beneath an in-root resolved ancestor; `..` after a missing component is refused. Containment is by path
 * segments, never by string prefix. Paths the shell would expand (globs, braces, `$`, backticks, backslashes) are refused.
 *
 * Three rules, chosen by the operation that writes:
 * - referent: the place a write lands after every link is followed. Redirects, tee, cp, touch, mkdir, truncate and the Write tool use it.
 * - entry: the directory entry itself. The parent is resolved, the final name is not followed, so `rm` or `rmdir` of an in-root link that
 *   points outside removes only the link, and of an outside entry is refused by its parent. A trailing slash makes the command follow the
 *   link, so it uses referent. Used by rm, rmdir and the source of mv.
 * - destination: an entry that a command creates or replaces (the destination of mv, ln and install). Both entry and referent must be in
 *   root, because mv and ln replace the entry or enter the directory a link names.
 *
 * Option-supplied destinations (-t, --target-directory) are refused for scratch-only roles by tokensWriteFiles, since their value is
 * not checked as an operand.
 *
 * Limit: this is a pre-check on one tool call, not a sandbox, and a pre-check cannot stop a later substitution. A path component replaced by
 * a symlink after the check, or a hard link planted inside the root, changes where the eventual write lands, and an allow decision is not
 * proof that the write stays inside the root. The private 0700 per-execution directory narrows who can do that to processes of the same
 * uid; it does not remove the race.
 */
function scratchOnlyRule(context) {
  const resolved = resolveScratchRoot({ homeDir: context?.homeDir, executionId: context?.executionId });
  const root = resolved.root ?? null;
  const physical = target => {
    let resolved = '/';
    let missing = false;
    let links = 0;
    const pending = target.split('/').filter(part => part && part !== '.').reverse();
    while (pending.length) {
      const part = pending.pop();
      if (part === '..') {
        if (missing) return null;
        resolved = posix.dirname(resolved);
        continue;
      }
      const next = posix.join(resolved, part);
      if (missing) { resolved = next; continue; }
      let stat;
      try { stat = fs.lstatSync(next); } catch (error) {
        if (error?.code !== 'ENOENT') return null;
        missing = true;
        resolved = next;
        continue;
      }
      if (stat.isSymbolicLink()) {
        if (++links > 40) return null;
        let link;
        try { link = fs.readlinkSync(next); } catch { return null; }
        if (posix.isAbsolute(link)) resolved = '/';
        pending.push(...link.split('/').filter(piece => piece && piece !== '.').reverse());
        continue;
      }
      resolved = next;
    }
    return resolved;
  };
  const insideRoot = resolved => {
    if (resolved === null) return false;
    const relative = posix.relative(root, resolved);
    return relative !== '' && relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative);
  };
  const plainAbsolute = path => typeof path === 'string' && path.startsWith('/') && !/[$`\\*?[\]{}\0]/.test(path);
  const referent = path => path === '/dev/null' || root !== null && plainAbsolute(path) && insideRoot(physical(path));
  const entry = path => {
    if (root === null || !plainAbsolute(path)) return false;
    if (path.endsWith('/')) return referent(path);
    const cut = path.lastIndexOf('/');
    const name = path.slice(cut + 1);
    if (name === '.' || name === '..') return false;
    const parent = physical(path.slice(0, cut) || '/');
    return parent !== null && insideRoot(posix.join(parent, name));
  };
  return { referent, entry, destination: path => entry(path) && referent(path), root, unavailable: root === null ? resolved.reason : null };
}

// Why a scratch-only write was refused, for the agent: where it may write, or why it may write nowhere.
const scratchNote = rule => rule.root !== null
  ? `scratch-only roles may write only inside their private scratch root ${rule.root}`
  : `${rule.unavailable}, so scratch-only roles may write only to /dev/null`;

export function bashWritesFiles(command, strictScratch) {
  return tokensWriteFiles(shellTokens(command), strictScratch);
}

// Keep quoted operators inside words; only unquoted operators are shell syntax.
// Heredoc bodies are data: shellTokens drops them (and their terminator) so their text is never scanned as shell syntax.
// `strictScratch` (scratch-only roles) replaces the legacy lexical scratch rule for every write target this function checks.
function tokensWriteFiles(tokens, strictScratch) {
  const word = (token) => token.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, single, double) => single ?? double)
  const legacy = (path) => {
    if (!path.startsWith('/') || /[$`\\]/.test(path)) return false
    const parts = []
    for (const part of path.split('/')) {
      if (part === '..') parts.pop()
      else if (part && part !== '.') parts.push(part)
    }
    const normalized = '/' + parts.join('/')
    return isScratchPath(normalized)
  }
  const scratch = strictScratch ? strictScratch.referent : legacy
  const scratchEntry = strictScratch ? strictScratch.entry : legacy
  const scratchDestination = strictScratch ? strictScratch.destination : legacy
  for (let i = 0; i < tokens.length; i++) {
    if (/^(?:&?>>?|<>)$/.test(tokens[i])) {
      // File descriptor duplication (2>&1) is not a path write.
      if (tokens[i + 1] === '&' && /^(?:\d+|-)$/.test(tokens[i + 2] ?? '')) continue
      if (!scratch(word(tokens[i + 1] ?? ''))) return true
    }
  }
  const segments = [[]]
  for (const token of tokens) {
    if (/^[|;&()\n]$/.test(token)) segments.push([])
    else segments[segments.length - 1].push(token)
  }
  for (const segment of segments) {
    const words = segment.map(word)
    // Also recognizes executable paths and common wrappers such as env or sudo.
    for (let i = 0; i < words.length; i++) {
      const executable = words[i].split('/').pop()
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || ['env', 'sudo', 'command', 'rtk', 'proxy'].includes(executable ?? '')) continue
      const args = words.slice(i + 1)
      if (executable === 'sed' && args.some(arg => /^-(?:[^-]*i|-[Ii]n-place)/.test(arg))) return true
      if (executable === 'perl' && args.some(arg => /^-[^-]*i/.test(arg))) return true
      if (/^(?:python3?|node)$/.test(executable ?? '') && segment.slice(i + 1).some(arg => /^<<-?$/.test(arg))) return true
      const flagC = args.findIndex(arg => /^-[A-Za-z]*c$/.test(arg))
      if (/^(?:sh|bash|zsh)$/.test(executable ?? '') && flagC >= 0 && args[flagC + 1] !== undefined && bashWritesFiles(args[flagC + 1], strictScratch)) return true
      const exe = executable ?? ''
      // Scratch-only roles refuse option-supplied destinations (-t, --target-directory): their value is not checked as an operand.
      if (strictScratch && /^(?:cp|mv|ln|install)$/.test(exe) && args.some(arg => /^--t/.test(arg) || /^-[^-]*t/.test(arg))) return true
      if (/^(?:cp|mv|touch|rm|rmdir|mkdir|install|ln|truncate)$/.test(exe)) {
        // Operands: rm, rmdir and the source of mv act on the entry; the last operand is the destination of cp, mv, ln and install.
        const sourceRule = ['rm', 'rmdir', 'mv'].includes(exe) ? scratchEntry : scratch
        const destinationRule = ['mv', 'ln', 'install'].includes(exe) ? scratchDestination : sourceRule
        const operands = args.filter(arg => !arg.startsWith('-') && !/^[<>]/.test(arg))
        if (operands.some((arg, index) => !(index === operands.length - 1 ? destinationRule : sourceRule)(arg))) return true
      }
      if (executable === 'tee' && args.some(arg => !arg.startsWith('-') && !/^[<>]/.test(arg) && !scratch(arg))) return true
      break
    }
  }
  return false
}

const word = token => token.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, single, double) => single ?? double);
const base = token => token.split('/').pop();
const scratch = path => typeof path === 'string' && path.startsWith('/') && !/[$`\\]/.test(path) &&
  isScratchPath(posix.normalize(path));
const documentation = path => typeof path === 'string' && !posix.isAbsolute(path) &&
  !path.split('/').includes('..') && !/[$`\\]/.test(path) &&
  (/^docs\/.+/.test(path) || /^(?:README|CHANGELOG|CONTRIBUTING|LICENSE)(?:\.[a-z]+)?$/i.test(path));
const safeEnvNames = new Set(['CI', 'NODE_ENV', 'FORCE_COLOR', 'NO_COLOR', 'TZ', 'LANG', 'LC_ALL', 'TERM']);
const decision = (allow, reason) => ({ allow, reason });

// Exact server/tool pairs verified from exposed MCP schemas and Graphify's installed
// serve.py. Engram mutations affect memory, not repository files. Never trust an
// entire server namespace; unconfirmed tools (including Obsidian) need escalation.
const READ_ONLY_MCP_TOOLS = {
  codegraph: new Set(['codegraph_explore']),
  context7: new Set(['resolve_library_id', 'query_docs']),
  graphify: new Set(['query_graph', 'get_node', 'get_neighbors', 'get_community', 'god_nodes', 'graph_stats', 'shortest_path']),
  engram: new Set([
    'mem_capture_passive', 'mem_compare', 'mem_consolidate', 'mem_context',
    'mem_current_project', 'mem_doctor', 'mem_get_observation', 'mem_judge',
    'mem_judge_many', 'mem_list_projects', 'mem_pin', 'mem_review',
    'mem_save', 'mem_save_prompt', 'mem_search', 'mem_search_prompts',
    'mem_session_end', 'mem_session_finalize', 'mem_session_start', 'mem_session_summary',
    'mem_suggest_topic_key', 'mem_unpin', 'mem_update',
  ]),
};

function commandParts(command) {
  const parts = [[]];
  for (const token of shellTokens(command)) {
    if (/^[|;&()\n]$/.test(token)) parts.push([]);
    else parts.at(-1).push(token);
  }
  return parts.filter(part => part.length).map(tokens => {
    const words = tokens.map(word);
    const envNames = [];
    while (words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) || ['env', 'sudo', 'command', 'rtk', 'proxy'].includes(base(words[0])))) {
      const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(words.shift());
      if (assignment) envNames.push(assignment[1]);
    }
    return { words, tokens, envNames };
  });
}

function inspectCommand(command, permission, depth = 0, strictScratch) {
  if (depth > 8) return decision(false, 'Shell nesting exceeds guard limit');
  // Dynamic execution cannot be proven safe by this lexical guard.
  if (shellTokens(command).some(token => /[$`]/.test(token))) return decision(false, 'Dynamic shell execution requires escalation');
  for (const { words, tokens, envNames } of commandParts(command)) {
    // Environment can configure git, pagers, loaders and PATH; only scoped writers may set it.
    if (permission !== 'scoped-write' && envNames.some(name => !safeEnvNames.has(name))) return decision(false, 'Environment assignments require escalation');
    if (!words.length) continue;
    const executable = base(words[0]);
    const args = words.slice(1);
    if (['sh', 'bash', 'zsh'].includes(executable)) {
      const index = args.findIndex(arg => /^-[A-Za-z]*c$/.test(arg));
      if (index < 0 || !args[index + 1]) return decision(false, 'Shell script requires escalation');
      const nested = inspectCommand(args[index + 1], permission, depth + 1, strictScratch);
      if (!nested.allow) return nested;
      continue;
    }
    if (executable === 'node' && args[0] === '--test') {
      if (args.some(arg => /^(?:--(?:import|require|loader|experimental-loader|eval|print|input-type)|-[rep])(?:=|$)/.test(arg))) return decision(false, 'node code-loading options require escalation');
      continue;
    }
    if (executable === 'git' && args.some(arg => arg === '-c' || arg.startsWith('--config-env') || arg === '--git-dir' || arg.startsWith('--git-dir='))) return decision(false, 'Git configuration overrides require escalation');
    // Global flags may precede git/gh subcommands; never treat flag values as verbs.
    let rest = [...args];
    while ((executable === 'git' || executable === 'gh') && rest[0]?.startsWith('-')) {
      const flag = rest.shift();
      if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--repo', '-R', '--hostname'].includes(flag)) rest.shift();
      else if (!['--no-pager', '--no-optional-locks', '--paginate'].includes(flag) && !/^--(?:git-dir|work-tree|repo|hostname)=/.test(flag)) return decision(false, 'Unsupported command option');
    }
    const [verb, action] = rest;
    const delivery = executable === 'git' && verb === 'push' || executable === 'gh' &&
      (verb === 'pr' && ['create', 'edit', 'merge', 'ready', 'comment'].includes(action) || verb === 'release' && action === 'create');
    if (delivery) {
      if (permission !== 'authorized-delivery') return decision(false, 'Delivery requires authorized-delivery permission');
      continue;
    }
    if (executable === 'git') {
      if (!['status', 'diff', 'log', 'show', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'rev-list', 'describe', 'grep', 'commit'].includes(verb)) return decision(false, 'Git mutation is not an allowed coordination command');
      // A commit writes the repository named by the working directory (or -C), which scratch-only roles cannot name.
      if (strictScratch && verb === 'commit') return decision(false, 'git commit writes a repository outside scratch-only permission');
      // Commit is explicitly allowed, but not aliases, external diffs or output writes.
      if (args.some(arg => /^(?:--output|--ext-diff|--no-index)(?:=|$)/.test(arg))) return decision(false, 'Git write/external option is not allowed');
      if (verb === 'grep' && args.some(arg => /^-[^-]*O|^--open-files-in-pager(?:=|$)/.test(arg))) return decision(false, 'git grep pager execution is not allowed');
      continue;
    }
    if (executable === 'gh') {
      if (!['pr', 'issue', 'release', 'repo', 'run', 'workflow'].includes(verb) || !['view', 'list', 'status', 'diff', 'checks'].includes(action)) return decision(false, 'Only read-only gh commands are allowed');
      continue;
    }
    if (executable === 'kairo' || executable === 'npm' && ['test', 'run'].includes(verb) && (verb === 'test' || /^(?:test|lint|typecheck|check)(?::|$)/.test(action ?? '')) || executable === 'claude' && verb === 'plugin' && action === 'test') continue;
    const writes = tokensWriteFiles(tokens, strictScratch);
    if (writes) {
      if (permission === 'scoped-write') continue;
      // Only simple redirections have statically unambiguous output paths.
      const targets = [];
      const tokens = shellTokens(command);
      for (let i = 0; i < tokens.length; i++) if (/^(?:&?>>?|<>)$/.test(tokens[i]) && tokens[i + 1] !== '&') targets.push(word(tokens[i + 1] ?? ''));
      const pathRule = permission === 'docs-only' ? documentation : strictScratch ? strictScratch.referent : scratch;
      if (targets.length && ['echo', 'printf', 'cat'].includes(executable) && targets.every(pathRule)) continue;
      return decision(false, `Command writes outside ${permission} permission`);
    }
    if (['cat', 'ls', 'pwd', 'echo', 'printf', 'grep', 'rg', 'head', 'tail', 'wc', 'find', 'stat', 'file', 'which', 'true', 'false', 'test', 'sort', 'uniq', 'cut', 'diff', 'sed', 'tee', 'cp', 'mv', 'touch', 'rm', 'rmdir', 'mkdir', 'install', 'ln', 'truncate'].includes(executable)) {
      if (executable === 'find' && args.some(arg => /^-(?:exec|execdir|ok|okdir|delete|fprint|fls)/.test(arg))) return decision(false, 'find side effects are not read-only');
      if (executable === 'sort' && args.some(arg => /^-(?!-)[A-Za-z]*o|^--(?:output|compress-program)/.test(arg))) return decision(false, 'sort output writes require escalation');
      if (executable === 'rg' && args.some(arg => /^--(?:pre|pre-glob|hostname-bin)(?:=|$)/.test(arg))) return decision(false, 'rg preprocessor execution is not allowed');
      if (executable === 'uniq') {
        // The second positional of uniq is an output file; -f/-s/-w take a separate value.
        const positionals = args.filter((arg, index) => !arg.startsWith('-') && !/^-[fsw]$/.test(args[index - 1] ?? ''));
        if (positionals.length > 1) return decision(false, 'uniq output file requires escalation');
      }
      if (executable === 'sed') {
        // Only the script can run side effects (w, e); file operands are data.
        const script = args.find(arg => !arg.startsWith('-'));
        if (args.some(arg => /^-[^-]*[ef]|^--(?:expression|file)/.test(arg)) || /[we]/.test(script ?? '')) return decision(false, 'sed program side effects require escalation');
      }
      continue;
    }
    if (permission === 'scoped-write') continue;
    return decision(false, 'Command effects are unknown; escalate to the authorized worker');
  }
  return decision(true, 'Command permitted by role permission');
}

export const DELIVERY_STORE_DENIAL = 'The delivery authorization store changes only through kairo team delivery authorize, run by a human in an interactive terminal.';
// The store name up to its first words, so a glob such as `delivery-auth*` is caught as well as the whole name.
const STORE_NAME_PREFIX = 'delivery-auth';
const storeNamed = path => {
  if (typeof path !== 'string') return false;
  if (posix.basename(path) === DELIVERY_AUTHORIZATION_FILE) return true;
  try { return posix.basename(fs.realpathSync(path)) === DELIVERY_AUTHORIZATION_FILE; } catch { return false; }
};
/**
 * True when a tool call names the delivery authorization store for writing (a write tool target, a redirect, or any Bash text that mentions the
 * file or runs `team delivery authorize`). Applies to every role. A text match is a preventive recognizer, not a sandbox nor a security
 * boundary: the forms it recognizes are denied, and code that builds the path at run time is a residual forgery path (docs/cli-reference.md).
 */
export function touchesDeliveryStore(input) {
  if (!input || typeof input !== 'object') return false;
  if (Array.isArray(input.paths) && input.paths.some(storeNamed)) return true;
  if (typeof input.command !== 'string') return false;
  const flat = input.command.replace(/['"\\]/g, '').replace(/\s+/g, ' ');
  return flat.includes(STORE_NAME_PREFIX) || /\bteam delivery authorize\b/.test(flat);
}

/**
 * Pure host-independent preflight. Paths are actual tool targets, not authority claims.
 * `context` is the trusted side channel, never part of the tool call: `{ homeDir, executionId }`, the Kairo home and the execution identity
 * the guard process got from its host. Only scratch-only roles read it (to resolve their private scratch root); without it they can write
 * nowhere but /dev/null.
 */
export function checkToolCall(input, context) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return decision(false, 'Tool call must be an object');
  const { host, role, tool, command, paths = [] } = input;
  if (typeof host !== 'string' || !host.trim() || typeof tool !== 'string' || !tool.trim() || !Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !path.trim())) return decision(false, 'Invalid host, tool or paths');
  const permission = role === undefined || ['Master Orchestrator', 'orchestrator'].includes(role) ? 'read-only' : ROLE_REGISTRY[role]?.permission;
  if (!permission) return decision(false, 'Unknown role permission');
  if (touchesDeliveryStore(input)) return decision(false, DELIVERY_STORE_DENIAL);
  // Only scratch-only roles get the strict per-execution root rule; every other permission keeps its previous behavior.
  const strictScratch = permission === 'scratch-only' ? scratchOnlyRule(context) : undefined;
  if (tool === 'write_stdin') {
    if (permission === 'scoped-write') return decision(true, 'Interactive stdin permitted by scoped-write permission');
    const poll = input.stdin === undefined || input.stdin === '';
    return decision(poll, poll ? 'Empty stdin poll' : 'Interactive stdin requires scoped-write permission');
  }
  // Delegation/session bookkeeping is not a repository write.
  if (['spawn_agent', 'wait_agent', 'close_agent', 'update_plan',
    'send_message', 'followup_task', 'interrupt_agent', 'list_agents',
    'task', 'todowrite', 'todoread'].includes(tool)) return decision(true, 'Host coordination tool');
  if (['web_search', 'webfetch', 'WebFetch', 'WebSearch'].includes(tool)) return decision(true, 'Read-only web tool');
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp) {
    if (Object.hasOwn(READ_ONLY_MCP_TOOLS, mcp[1]) && READ_ONLY_MCP_TOOLS[mcp[1]].has(mcp[2])) return decision(true, 'Allowlisted knowledge tool');
    if (permission === 'scoped-write') return decision(true, 'MCP tool permitted by scoped-write permission');
    return decision(false, 'Unknown tool effects; escalate');
  }
  if (/^(?:bash|shell|exec_command|execute|terminal)$/i.test(tool)) {
    if (typeof command !== 'string' || !command.trim()) return decision(false, 'Shell command is required');
    // Delivery is recognized wherever the git or gh word sits (env prefixes, wrappers, nested shells), not only as the first word of a part: a
    // scoped-write role must not reach `env -i git push`. A command that cannot be read as delivery or not, or that names an operation no record can
    // grant, is denied for every role.
    const delivery = classifyDelivery(command);
    if (!namesNoDelivery(delivery)) {
      if (delivery.opaque.length) return decision(false, `Delivery cannot be established from this command (${delivery.opaque[0]}); it is denied`);
      const unauthorizable = delivery.operations.find(op => UNAUTHORIZABLE_OPERATIONS.includes(op.operation));
      if (unauthorizable) return decision(false, `Delivery operation ${unauthorizable.operation} is not allowed for any role; use git push, gh pr or gh release`);
      if (permission !== 'authorized-delivery') return decision(false, 'Delivery requires authorized-delivery permission');
    }
    // Check redirections before command allowlists (including git and tests).
    const refused = reason => decision(false, strictScratch ? `${reason} (${scratchNote(strictScratch)})` : reason);
    if (bashWritesFiles(command, strictScratch) && !['scoped-write', 'docs-only'].includes(permission)) return refused('Command writes outside role permission');
    const inspected = inspectCommand(command, permission, 0, strictScratch);
    return !inspected.allow && strictScratch && /^Command writes outside/.test(inspected.reason) ? refused(inspected.reason) : inspected;
  }
  if (/^(?:read|read_file|view_image|glob|grep|search|list|list_directory)$/i.test(tool)) return decision(true, 'Read-only tool');
  if (/^(?:write|edit|multiedit|write_file|edit_file|apply_patch|notebookedit)$/i.test(tool)) {
    if (!paths.length) return decision(false, 'Write targets are required');
    const allow = permission === 'scoped-write' || permission === 'docs-only' && paths.every(documentation) || permission === 'scratch-only' && paths.every(strictScratch.referent);
    return decision(allow, allow ? 'Write targets permitted by role permission' : `Write denied for ${permission} role${strictScratch ? ` (${scratchNote(strictScratch)})` : ''}`);
  }
  return decision(false, 'Unknown tool effects; escalate');
}

// Stage 02 Unit 6: the native agent launch tools of the hosts whose guard runs `kairo team guard`, with the provider a native agent of that
// host runs. Claude Code's Agent tool is decided by `kairo team check-agent`, which can carry a launch grant; it is not a guard tool.
const NATIVE_LAUNCH_TOOLS = Object.freeze({ codex: { tool: 'spawn_agent', provider: 'codex' }, opencode: { tool: 'task', provider: 'opencode-go' } });

/** The native agent launch a tool call makes ({ host, provider, agent }), or null. `agent` is the requested agent name, when given. Pure. */
export function nativeLaunchOf(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const tool = typeof input.tool === 'string' ? input.tool.replace(/^(?:functions\.|tools\.)/, '') : '';
  const entry = Object.hasOwn(NATIVE_LAUNCH_TOOLS, input.host) ? NATIVE_LAUNCH_TOOLS[input.host] : null;
  if (!entry || entry.tool !== tool) return null;
  return { host: input.host, provider: entry.provider, agent: typeof input.agent === 'string' && input.agent.trim() ? input.agent.trim() : undefined };
}

/**
 * The `kairo team guard` decision: checkToolCall, then, for a native agent launch it admits, the launch gate's native verdict for the
 * project the guard runs in (nativeLaunchVerdictSync, the rule the Codex guard hook applies), so every direction answers from one launch
 * authority. Only a native launch loads the gate and reads the project's admission activation; every other call stays a pure decision.
 * A gate that cannot be loaded refuses the native launch (fail closed), exactly like the Codex guard hook.
 * `executionId` is the execution identity of the guard process itself (the caller reads it from its own environment); it selects the private
 * scratch root of a scratch-only role (scratch-root.js) and is never taken from `input`.
 */
export async function guardDecision(input, { homeDir, cwd, executionId, loadGate = () => import('./launch-gate.js'), loadRole = async () => (await import('../hosts/codex-guard-hook.js')).guardRole,
  loadAuthorization = () => import('./delivery-authorization.js'), now } = {}) {
  let call = input;
  if (input && typeof input === 'object' && !Array.isArray(input) && input.delegated === true) {
    // A delegated agent (Claude Code subagent): the role comes from the host-supplied agent type, resolved here with the same rule the Codex
    // and OpenCode hooks use, never from a role field of the call. No usable agent type leaves the call without a role, which nothing may deliver as.
    const agent = typeof input.callerAgent === 'string' ? input.callerAgent.trim() : '';
    let role;
    try { role = agent ? (await loadRole())(agent) : undefined; } catch { role = undefined; }
    call = { ...input, role: role ?? UNESTABLISHED_ROLE };
  }
  // L2 U2: the control-plane class by caller surface (callerSurface). A call that touches the delivery authorization store is denied for every caller by the delivery class below,
  // with its own reason (unchanged), so the class need not answer it.
  const surface = callerSurface(call, executionId);
  if (surface !== 'other' && !touchesDeliveryStore(call)) {
    const refused = controlPlaneDecision(call, surface, { homeDir, cwd });
    if (refused) return refused;
  }
  const delivery = call && typeof call === 'object' && /^(?:bash|shell|exec_command|execute|terminal)$/i.test(call.tool ?? '') && typeof call.command === 'string' ? classifyDelivery(call.command) : null;
  if (call && typeof call === 'object' && call.scope === 'delivery') return deliveryOnlyDecision(call, delivery, { homeDir, cwd, loadAuthorization, now });
  // `executionId` is the identity of the caller's own process (cli.js reads it from the guard's environment), never a field of `input`.
  if (call?.role === UNESTABLISHED_ROLE && delivery && !namesNoDelivery(delivery)) return decision(false, 'Delivery denied: the role of the delegated agent cannot be established');
  const checked = checkToolCall(call, { homeDir, executionId });
  if (checked.allow && delivery && !namesNoDelivery(delivery)) {
    const gate = await deliveryGate(call, delivery, { homeDir, cwd, loadAuthorization, now });
    if (!gate.allow) return gate;
  }
  const launch = checked.allow ? nativeLaunchOf(call) : null;
  if (!launch) return checked;
  let verdict;
  try {
    const [{ nativeLaunchVerdictSync }, guardRole] = await Promise.all([loadGate(), loadRole()]);
    verdict = nativeLaunchVerdictSync({ host: launch.host, provider: launch.provider, role: launch.agent ? guardRole(launch.agent) : undefined, homeDir, cwd });
  } catch {
    return decision(false, `Native ${launch.host} agent launch refused: the Kairo launch gate could not be loaded, so the launch authority cannot be checked.`);
  }
  return verdict.allowed ? checked : decision(false, verdict.reason);
}

// The role of a delegated call whose agent type the host did not supply (or the registry does not know): it has no permission at all.
const UNESTABLISHED_ROLE = '(unestablished delegated role)';

/**
 * The delivery gate of one call whose role may deliver: the role must hold the authorized-delivery permission, and a record must authorize
 * every operation of the command now (delivery-authorization.js). A gate that cannot be loaded denies.
 */
async function deliveryGate(call, delivery, { homeDir, cwd, loadAuthorization, now }) {
  const permission = call.role === undefined || ['Master Orchestrator', 'orchestrator'].includes(call.role) ? 'read-only' : ROLE_REGISTRY[call.role]?.permission;
  if (permission !== 'authorized-delivery') return decision(false, call.role === UNESTABLISHED_ROLE
    ? 'Delivery denied: the role of the delegated agent cannot be established'
    : 'Delivery requires authorized-delivery permission');
  try {
    const { verifyDeliveryAuthorization } = await loadAuthorization();
    return await verifyDeliveryAuthorization({ classified: delivery, homeDir, cwd }, now ? { now } : {});
  } catch {
    return decision(false, 'Delivery authorization could not be checked, so delivery is denied.');
  }
}

/**
 * The delivery-only decision (`scope: "delivery"`): what a host that keeps its own tool policy asks of the guard. Only delivery matters here:
 * a call that names no delivery operation and does not touch the authorization store is allowed (the host decides everything else), a
 * delivery operation is allowed only for the Deliverer under a matching record, and the orchestrator never delivers.
 */
async function deliveryOnlyDecision(call, delivery, deps) {
  if (touchesDeliveryStore(call)) return decision(false, DELIVERY_STORE_DENIAL);
  if (!delivery || namesNoDelivery(delivery)) return decision(true, 'No delivery operation');
  if (delivery.opaque.length) return decision(false, `Delivery cannot be established from this command (${delivery.opaque[0]}); it is denied`);
  if (call.role === undefined || ['Master Orchestrator', 'orchestrator'].includes(call.role)) return decision(false, 'The orchestrator does not deliver. Delegate push, PR and release work to the Deliverer role with the Agent tool.');
  return deliveryGate(call, delivery, deps);
}

// ---- L2 U2: control plane --------------------------------------------------------------------------------------------------------------------------------
// One authority, no new permission system. Who is asking comes from trusted context only (callerSurface): a delegated Claude Code agent (the hook sets `delegated` from the
// agent id of the host event and the type from the host's agent list), an OpenCode child session or Codex named subagent (the host gives the role) and the execution identity
// the guard reads from its own environment are IDENTIFIED DESCENDANTS. Claude Code calls that are not delegated and every Codex call are AMBIGUOUS: the top-level session and
// the own hook of a `team exec` child look the same there, so no ambiguous surface holds main-session authority.
//   - Ambiguous surfaces: the launch class is denied for every caller (hand-over, `team exec`, admission changes, grants, runtime and global commands, host agent CLIs, anything
//     that cannot be read as a command). Operational records (`team verdict`, `decisions add` ...) stay available there; they grant no launch authority.
//   - Identified descendants: every privileged operation is denied, a descendant never launches a child (Agent, Task, spawn_agent, task), and the file tools (Read, Write, Edit ...)
//     never touch the control plane (the Kairo home except its scratch and worktree areas, the host plugin and hook registrations) or its secrets (authority.key, the delivery
//     store): they are decided by exact path. A Bash command is only recognized: the forms it recognizes as writing that plane or reading those secrets are denied (preventive).
//   - The one governed transport: a bridge agent running `team exec --task-sha256 D` for a hand-over the router hook bound in its own session state. The core never trusts a
//     digest by itself: it needs the fact the hook sends only after that check (`handoverBound`).
// Administration, recovery and rollback run from an external terminal (the CLI directly), never through a guarded tool call. The Bash text recognizer is a preventive protection, not
// a sandbox and not a security boundary, and it makes no promise of universal coverage: code that builds a command or a path at run time, a script file, a construct it does not
// model and any process of the same user outside the host tool boundary are outside what it reads (a documented limitation, L23 stays open). The deterministic guarantees are the
// requester authority, the admission contract, the hand-over digest and the file tools by exact path.

const homeRoots = homeDir => {
  const homes = new Set();
  if (typeof homeDir === 'string' && homeDir) homes.add(homeDir);
  try { const own = os.homedir(); if (own) homes.add(own); } catch { /* no user home */ }
  return [...homes];
};
const inside = (root, path) => { const relative = posix.relative(root, path); return relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative); };
/** The place a path lands after every symbolic link of its existing part is followed; `..` is applied lexically to the resolved part. null when it cannot be resolved. */
function physicalPath(target) {
  let resolved = '/', missing = false, links = 0;
  const pending = target.split('/').filter(part => part && part !== '.').reverse();
  while (pending.length) {
    const part = pending.pop();
    if (part === '..') { resolved = posix.dirname(resolved); continue; }
    const next = posix.join(resolved, part);
    if (missing) { resolved = next; continue; }
    let stat;
    try { stat = fs.lstatSync(next); } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null;
      missing = true; resolved = next; continue;
    }
    if (stat.isSymbolicLink()) {
      if (++links > 40) return null;
      let link;
      try { link = fs.readlinkSync(next); } catch { return null; }
      if (posix.isAbsolute(link)) resolved = '/';
      pending.push(...link.split('/').filter(piece => piece && piece !== '.').reverse());
      continue;
    }
    resolved = next;
  }
  return resolved;
}

const SECRET_NAMES = ['authority.key', DELIVERY_AUTHORIZATION_FILE];
// Text that names a protected place when a path word cannot be resolved (an expansion or a glob remains in it). `.harness/scratch/` and `.harness/worktrees/` are the
// operational areas of the Kairo home an agent legitimately writes.
const PROTECTED_MARKERS = ['.harness/', '/.harness', 'authority.key', 'delivery-auth', '.claude/plugins', '.claude/settings.json', '.codex/hooks.json', 'admission-contract'];
const OPERATIONAL_MARKERS = ['.harness/scratch/', '.harness/worktrees/'];
const globRegex = glob => {
  let source = '';
  for (let n = 0; n < glob.length; n++) {
    const c = glob[n];
    if (c === '*') source += '.*'; else if (c === '?') source += '.'; else if (c === '[') { const end = glob.indexOf(']', n + 1); if (end < 0) source += '\\['; else { source += glob.slice(n, end + 1); n = end; } } else source += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
};

/** The places a governed caller may not write or read, resolved the way the runtime resolves its home (the guard's own `homeDir`, and the user home). */
function controlPlaneContext({ homeDir, cwd }) {
  const homes = homeRoots(homeDir);
  const resolved = path => physicalPath(path);
  const kairo = homes.map(home => {
    const root = resolved(`${home}/.harness`);
    return root === null ? null : { path: root, spare: ['scratch', 'worktrees'].map(name => resolved(`${root}/${name}`)).filter(Boolean) };
  }).filter(Boolean);
  const hostConfig = homes.flatMap(home => ['.claude/plugins', '.claude/settings.json', '.codex/hooks.json'].map(rel => resolved(`${home}/${rel}`))).filter(Boolean);
  const prefixes = [];
  if (typeof homeDir === 'string' && homeDir) prefixes.push(['${HARNESS_HOME}', homeDir], ['$HARNESS_HOME', homeDir]);
  let user = null;
  try { user = os.homedir(); } catch { user = null; }
  if (user) prefixes.push(['${HOME}', user], ['$HOME', user], ['~', user]);
  return { kairo, hostConfig, prefixes, cwd: typeof cwd === 'string' && cwd.startsWith('/') ? cwd : null };
}
/** Where a file word lands: { path } when it can be resolved, { unresolved: text } when an expansion, a glob or an unknown working directory remains. */
function placeOf(entry, ctx) {
  let text = entry.word;
  for (const [prefix, value] of ctx.prefixes) {
    if (text === prefix || text.startsWith(`${prefix}/`)) { text = value + text.slice(prefix.length); break; }
  }
  // An expansion counts only when the tokenizer saw it outside single quotes (`dynamic`); a word that came from a tool call has none.
  if ((entry.dynamic && /[$`]/.test(text)) || (entry.glob && /[*?[{]/.test(text))) return { unresolved: text };
  if (!text.startsWith('/')) {
    if (!entry.cwd) return { unresolved: text };
    text = `${entry.cwd}/${text}`;
  }
  const path = physicalPath(text);
  return path === null ? { unresolved: text } : { path };
}
const markerIn = (text, markers) => markers.some(marker => text.includes(marker));
/** True when a governed caller may not write this file word. */
function writesControlPlane(entry, ctx) {
  const place = placeOf(entry, ctx);
  if (place.path) {
    const path = place.path;
    if (ctx.hostConfig.some(protectedPath => inside(protectedPath, path) || (entry.tree && inside(path, protectedPath)))) return true;
    for (const root of ctx.kairo) {
      if (inside(root.path, path) && !root.spare.some(spare => inside(spare, path))) return true;
      // A recursive write or removal above the Kairo home can reach the protected tree.
      if ((entry.tree || ['rm', 'rmdir', 'mv'].includes(entry.command)) && inside(path, root.path)) return true;
    }
    return false;
  }
  const text = place.unresolved;
  const unknownHome = !entry.cwd && /^\.harness(?:\/|$)/.test(text);
  return (markerIn(text, PROTECTED_MARKERS) || unknownHome) && !(markerIn(text, OPERATIONAL_MARKERS) && !text.includes('..'));
}
// Whether the glob segments `pattern` (a segment may hold a brace list; `**` spans any number of segments) can match the names `names` of a path below the literal prefix.
const segmentMatches = (pattern, name) => {
  const brace = /\{([^{}]*)\}/.exec(pattern);
  return brace ? brace[1].split(',').some(alt => segmentMatches(pattern.slice(0, brace.index) + alt + pattern.slice(brace.index + brace[0].length), name)) : globRegex(pattern).test(name);
};
const reaches = (pattern, names) => !names.length || (pattern.length > 0 && (pattern[0] === '**' ? reaches(pattern.slice(1), names) || reaches(pattern, names.slice(1)) : segmentMatches(pattern[0], names[0]) && reaches(pattern.slice(1), names.slice(1))));
/**
 * True when the directory of a word cannot be shown to lie outside the Kairo home: it holds an expansion, is relative with no known working directory, or is inside a Kairo root.
 * With a glob in the directory the literal prefix before the first glob segment is resolved, and the directory may reach the Kairo home when that prefix is inside a Kairo root or is
 * an ancestor of one whose remaining segments the glob segments can match (`~/.h*`, `~/{.harness,x}/*`, `/Users/*` + `/.harness`); `src/*` + `/*` under a project cannot.
 */
function dirMayBeKairo(text, cwd, ctx) {
  const slash = text.lastIndexOf('/');
  const dir = slash < 0 ? '' : text.slice(0, slash) || '/';
  const parts = dir.split('/'), at = parts.findIndex(part => /[*?[{]/.test(part));
  const literal = (at < 0 ? dir : parts.slice(0, at).join('/')) || (dir.startsWith('/') ? '/' : '');
  if (/[$`]/.test(dir) || (!literal.startsWith('/') && !cwd)) return true;
  const path = physicalPath(literal.startsWith('/') ? literal : literal ? `${cwd}/${literal}` : cwd);
  return path === null || ctx.kairo.some(root => (inside(root.path, path) && !root.spare.some(spare => inside(spare, path)))
    || (at >= 0 && path !== root.path && inside(path, root.path) && reaches(parts.slice(at), posix.relative(path, root.path).split('/'))));
}
/** True when a governed caller may not read this file word: a secret of the control plane, or a directory walk that would reach one. */
function readsSecret(entry, ctx) {
  const place = placeOf(entry, ctx);
  if (place.path) {
    const path = place.path;
    // A secret name is a secret only inside the Kairo home: a project file that shares the name (a signing key, a certificate-authority key) is not.
    if (SECRET_NAMES.includes(posix.basename(path)) && ctx.kairo.some(root => inside(root.path, path))) return true;
    return entry.tree === true && ctx.kairo.some(root => inside(path, root.path));
  }
  const text = place.unresolved;
  if ((SECRET_NAMES.some(name => text.includes(name)) || text.includes('delivery-auth')) && dirMayBeKairo(text, entry.cwd, ctx)) return true;
  // An expansion or command substitution that remains from the Kairo home onward can build a secret name (`~/.harness/auth$(echo ority).key`): fail closed.
  const marks = [text.indexOf('.harness'), ...ctx.kairo.map(root => text.indexOf(root.path))].filter(index => index >= 0);
  if (entry.dynamic && marks.length > 0 && /[$`]/.test(text.slice(Math.min(...marks)))) return true;
  // A recursive read of a relative `.harness` while the working directory is unknown walks the Kairo home.
  if (entry.tree === true && !entry.cwd && /^\.harness(?:\/|$)/.test(text)) return true;
  // A basename the shell builds at run time (an expansion, a command substitution or a brace list) or a glob can assemble a secret name, so it is denied unless its directory is shown
  // to lie outside the Kairo home (`$K/auth$(echo ority).key`, `cd ~/.harness && cat auth$(echo ority).key`, `~/.harness/*.key`). Quoted text is never dynamic and a word from a
  // tool call has no expansion, so `awk '/error/ {print $2}' app.log` and a route file named `users.$id.tsx` are not touched here.
  const name = text.slice(text.lastIndexOf('/') + 1);
  const globbed = entry.glob === true && /[*?[{]/.test(name);
  if (!(entry.dynamicBase === true || globbed) || !dirMayBeKairo(text, entry.cwd, ctx)) return false;
  if (entry.dynamicBase === true || name.includes('{')) return true;
  const pattern = globRegex(name);
  return SECRET_NAMES.some(secret => pattern.test(secret));
}

// Bridge agents that may run `team exec --task-sha256 D`. kairo-codex is the governed bridge; kairo-claude only for the contained P12 transport (`handoverContained`, which the hook
// sends only for a hand-over of a contained route). The other bridges are disabled here, at the execution authority; their adapters stay.
const BRIDGE_AGENT = /^kairo-codex$/;
const CONTAINED_BRIDGE_AGENT = /^kairo-claude$/;
const CHILD_LAUNCH_TOOLS = Object.freeze({ 'claude-code': /^(?:Agent|Task)$/ });
const ORCHESTRATOR_ROLES = ['Master Orchestrator', 'orchestrator'];
// Privileged-class operations that only record a fact or change team state and never launch: allowed on an ambiguous surface, denied for a descendant.
const OPERATIONAL_OPERATIONS = new Set(['team verdict', 'team record-launch', 'team record-outcome', 'team record-trace', 'team approve', 'team reject', 'team apply', 'team assign', 'team rebuild',
  'team use', 'team default', 'team roles init', 'decisions add', 'intelligence aptitude-run']);
const denyWith = (code, why) => ({ allow: false, code, reason: `${why} (${code}).` });

/**
 * Who the caller is, from trusted context only: 'descendant' (identified), 'ambiguous' (Claude Code not delegated, Codex) or 'other' (OpenCode primary session, a human terminal with
 * no host: unchanged). Never read from a prompt, a role spelling or a file the caller can write.
 */
export function callerSurface(call, executionId) {
  if (!call || typeof call !== 'object' || Array.isArray(call)) return 'other';
  if (call.delegated === true || (typeof executionId === 'string' && executionId !== '')) return 'descendant';
  if ((call.host === 'codex' || call.host === 'opencode') && typeof call.role === 'string' && call.role.trim() && !ORCHESTRATOR_ROLES.includes(call.role)) return 'descendant';
  return call.host === 'claude-code' || call.host === 'codex' ? 'ambiguous' : 'other';
}

/** The transport exception: a bridge agent's `team exec --task-sha256 D` for one hand-over the hook bound (single use, its own agent type, its session). */
function bridgeMayExec(operation, call) {
  if (operation.operation !== 'team exec' || call.host !== 'claude-code' || call.delegated !== true || call.handoverBound !== true) return false;
  const agent = typeof call.callerAgent === 'string' ? call.callerAgent.trim() : '';
  const digests = operation.digests ?? [];
  if (digests.length !== 1 || digests[0] === null) return false;
  return BRIDGE_AGENT.test(agent) || (CONTAINED_BRIDGE_AGENT.test(agent) && call.handoverContained === true);
}

const WRITE_TOOL = /^(?:write|edit|multiedit|write_file|edit_file|apply_patch|notebookedit)$/i;
const READ_TOOL = /^(?:read|read_file|view_image|grep|search)$/i;

/** The decision of the control-plane class for a caller of the given surface. null means "no objection" (the ordinary decision follows); an object is final. */
function controlPlaneDecision(call, surface, { homeDir, cwd }) {
  const descendant = surface === 'descendant';
  const tool = typeof call.tool === 'string' ? call.tool.replace(/^(?:functions\.|tools\.)/, '') : '';
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (descendant && mcp && /^kairo_(?:execute_plan|cancel_execution)$/.test(mcp[2])) {
    return denyWith('privileged_operation_denied', `Privileged operation denied: ${mcp[2]} launches or cancels a run, which a delegated agent never does itself`);
  }
  if (/^(?:bash|shell|exec_command|execute|terminal)$/i.test(tool) && typeof call.command === 'string') {
    const classified = classifyControlPlane(call.command);
    if (classified.opaque.length) return denyWith('privileged_operation_denied', `Privileged operation cannot be established from this command (${classified.opaque[0]}); it is denied on an agent surface`);
    for (const operation of classified.operations) {
      if (descendant ? bridgeMayExec(operation, call) : OPERATIONAL_OPERATIONS.has(operation.operation)) continue;
      const named = operation.operation === 'host-cli' ? `launching the host agent CLI ${operation.cli}` : `kairo ${operation.operation}`;
      return denyWith('privileged_operation_denied', `Privileged operation denied: ${named} is not run from an agent tool call; the Agent tool hand-over and the external terminal are the only paths`);
    }
    if (!descendant) return null;
    const ctx = controlPlaneContext({ homeDir, cwd });
    const targets = commandFileTargets(call.command, ctx.cwd);
    const written = targets.writes.find(entry => writesControlPlane(entry, ctx));
    if (written) return denyWith('control_plane_write_denied', `Control-plane write denied: ${written.command} writes ${written.word}, which is under the Kairo control plane; project and workspace writes are not affected`);
    const read = targets.reads.find(entry => readsSecret(entry, ctx));
    if (read) return denyWith('control_plane_read_denied', `Control-plane read denied: ${read.command} reads ${read.word}, a secret of the Kairo control plane`);
    return null;
  }
  if (!descendant) return null;
  const ctx = controlPlaneContext({ homeDir, cwd });
  if (WRITE_TOOL.test(tool) && Array.isArray(call.paths)) {
    const written = call.paths.find(path => writesControlPlane({ word: path, glob: false, command: tool, cwd: ctx.cwd }, ctx));
    if (written) return denyWith('control_plane_write_denied', `Control-plane write denied: ${tool} targets ${written}, which is under the Kairo control plane; project and workspace writes are not affected`);
    return null;
  }
  if (READ_TOOL.test(tool) && Array.isArray(call.paths)) {
    const tree = /^(?:grep|search)$/i.test(tool);
    const read = call.paths.find(path => readsSecret({ word: path, glob: false, command: tool, cwd: ctx.cwd, tree }, ctx));
    if (read) return denyWith('control_plane_read_denied', `Control-plane read denied: ${tool} reads ${read}, a secret of the Kairo control plane`);
    return null;
  }
  if (CHILD_LAUNCH_TOOLS[call.host]?.test(tool) || nativeLaunchOf(call)) return denyWith('delegation_denied', 'Launch denied: a delegated agent never launches a child; delegation is centralized in the orchestrator');
  return null;
}
