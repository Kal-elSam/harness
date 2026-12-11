// Delivery command classifier (L2 U5, MA55). Pure and host-independent: it reads a shell command text and answers which delivery operations
// (push, pull request, release, API writes) the text names, wherever the git or gh word sits in the command (env prefixes, command or
// full-path executables, nested `sh -c`, `eval`, `xargs`, `timeout`, ...).
//
// It is a recognizer, not a sandbox nor a security boundary, and it covers the command forms it recognizes (a documented limitation, not universal coverage). A textual classification alone proves nothing about what a program does (R5): the guard that uses it
// (write-guard.js, delivery-authorization.js) denies every delivery operation it cannot prove authorized, and it reports a command it cannot
// read (an interpreter whose code text names git and a delivery verb) as `opaque`, which is denied as well. What it cannot see (code that
// builds the command at run time, a configured git alias, a program that pushes by itself) is a residual risk named in docs/cli-reference.md.
import { homedir } from 'node:os';
import { shellTokens, unshell } from './shell-words.js';

const base = token => token.split('/').pop();

/** The delivery authorization store file name (delivery-authorization.js owns the store). The guard refuses any write that names it, for every role. */
export const DELIVERY_AUTHORIZATION_FILE = 'delivery-authorization.json';

/** Operations no authorization record can ever grant: they have no bound branch or remote the guard could verify. */
export const UNAUTHORIZABLE_OPERATIONS = Object.freeze(['api-write', 'send-pack']);

const PR_MUTATIONS = ['create', 'edit', 'merge', 'ready', 'comment', 'close', 'reopen', 'review', 'lock', 'unlock', 'update-branch', 'revert'];
const RELEASE_MUTATIONS = ['create', 'edit', 'delete', 'delete-asset', 'upload'];

/** Every operation name a record may list (the ones a Deliverer can be authorized to run). */
export const AUTHORIZABLE_OPERATIONS = Object.freeze([
  'push', 'push-force', 'push-delete',
  ...PR_MUTATIONS.map(action => `pr-${action}`),
  ...RELEASE_MUTATIONS.map(action => `release-${action}`),
]);

const GIT_VALUE_OPTIONS = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path'];
const GH_VALUE_OPTIONS = ['-R', '--repo', '--hostname'];
// Options that make git or gh act on another repository or another configuration than the one of the working directory.
const GIT_REDIRECTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--config-env']);

// Flags of `git push` the classifier understands. Anything else (--all, --mirror, --tags, --prune, --atomic, --push-option, --receive-pack,
// --exec, --repo, --no-verify, --signed, --follow-tags, ...) is unsupported: the push is denied.
const PUSH_PLAIN_FLAGS = new Set(['--set-upstream', '--dry-run', '--quiet', '--verbose', '--progress', '--porcelain', '--no-progress']);
const PUSH_FORCE_FLAGS = new Set(['--force', '--force-with-lease', '--force-if-includes']);
const PUSH_SHORT = { u: 'plain', n: 'plain', q: 'plain', v: 'plain', f: 'force', d: 'delete' };

// Value-taking flags of gh pr and gh release subcommands, so a flag value is never taken for a PR selector.
const GH_VALUE_FLAGS = new Set(['--body', '-b', '--title', '-t', '--body-file', '-F', '--base', '-B', '--head', '-H', '--label', '-l', '--reviewer', '-r',
  '--assignee', '-a', '--milestone', '--project', '-p', '--add-label', '--remove-label', '--add-reviewer', '--remove-reviewer', '--add-assignee',
  '--remove-assignee', '--add-project', '--remove-project', '--match-head-commit', '--author-email', '--subject', '--notes', '--notes-file', '--target',
  '--discussion-category', '--notes-start-tag', '--repo', '-R', '--hostname', '--template', '-T', '--recover']);
const GH_API_VALUE_FLAGS = new Set(['-X', '--method', '-f', '--raw-field', '-F', '--field', '--input', '-H', '--header', '-q', '--jq', '-t', '--template',
  '--cache', '--hostname', '--preview', '-p']);

// Commands that only print or read: the words after them are data, never a command (`echo git push`).
const INERT = new Set(['echo', 'printf', 'cat', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'diff', 'stat', 'file', 'which', 'type', 'pwd', 'true', 'false', 'test', 'tee']);
const INTERPRETERS = /^(?:python[0-9.]*|node|nodejs|deno|bun|ruby|perl|php|lua|osascript|tclsh|awk|gawk)$/;
// Text that names a git or gh word and a delivery verb, as written and with quotes and backslashes removed (`g\it`, `pu""sh`).
const looksLikeDelivery = command => [command, command.replace(/['"\\]/g, '')]
  .some(text => /\b(?:git|gh)\b/.test(text) && /\b(?:push|send-pack|http-push|pr|release|api)\b/.test(text));
// Programs that run a command text they are given as an argument (a remote shell, a terminal multiplexer, a watcher): the text is not read as a command.
const COMMAND_TEXT_RUNNERS = new Set(['ssh', 'rsh', 'slogin', 'mosh', 'su', 'runuser', 'doas', 'pkexec', 'tmux', 'screen', 'watch', 'script', 'at', 'parallel']);
// Programs that read the command text they run from stdin (`echo 'git push' | at now`, `batch <<< 'git push'`, `echo 'git push' | ssh host`): the text is in
// the producer, not in their arguments. When one is fed by a pipe or a here-document and the command names a delivery, it is read like `echo ... | sh`.
const STDIN_COMMAND_RUNNERS = new Set(['at', 'batch', 'ssh', 'rsh', 'slogin', 'mosh']);
// Words after which the next word is a command again (a wrapper, a shell keyword): `env $X push`, `timeout 30 $X`, `do $X`.
const COMMAND_PREFIXES = new Set(['env', 'sudo', 'command', 'exec', 'nohup', 'nice', 'ionice', 'time', 'timeout', 'xargs', 'builtin', 'stdbuf', 'setsid', 'unbuffer', 'caffeinate', 'rtk',
  'if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPER_ARGUMENT = /^(?:-.*|\d+(?:\.\d+)?[smhd]?)$/;

function parseGit(args, infos) {
  const out = { redirected: false };
  let n = 0;
  while (n < args.length && args[n].startsWith('-')) {
    const option = args[n++];
    const name = option.split('=')[0];
    if (GIT_REDIRECTS.has(name) || option.startsWith('--config-env') || option.startsWith('--git-dir=') || option.startsWith('--work-tree=')) out.redirected = true;
    if (GIT_VALUE_OPTIONS.includes(option)) n++;
    if (option === '--') break;
  }
  const verb = args[n];
  if (infos[n]?.dynamic) return { opaque: 'git verb built at run time' };
  const rest = args.slice(n + 1);
  if (verb === 'send-pack' || verb === 'http-push') return { ...out, operation: 'send-pack' };
  if (verb !== 'push') return null;
  const flags = new Set();
  const unsupported = [];
  const positionals = [];
  let force = false, del = false, onlyPositionals = false;
  for (const token of rest) {
    if (onlyPositionals) { positionals.push(token); continue; }
    if (token === '--') { onlyPositionals = true; continue; }
    if (token.startsWith('--')) {
      const name = token.split('=')[0];
      if (PUSH_PLAIN_FLAGS.has(name)) flags.add(name);
      else if (PUSH_FORCE_FLAGS.has(name)) force = true;
      else if (name === '--delete') del = true;
      else unsupported.push(name);
    } else if (token.startsWith('-') && token.length > 1) {
      for (const letter of token.slice(1)) {
        const kind = PUSH_SHORT[letter];
        if (kind === 'force') force = true;
        else if (kind === 'delete') del = true;
        else if (kind !== 'plain') unsupported.push(`-${letter}`);
      }
    } else positionals.push(token);
  }
  const refspecs = positionals.slice(1);
  if (refspecs.some(spec => spec.startsWith('+'))) force = true;
  if (refspecs.some(spec => spec.startsWith(':'))) del = true;
  return { ...out, operation: del ? 'push-delete' : force ? 'push-force' : 'push', remote: positionals[0] ?? null, refspecs, unsupported };
}

function parseGh(args, infos) {
  const out = { redirected: false };
  let n = 0;
  while (n < args.length && args[n].startsWith('-')) {
    const option = args[n++];
    if (GH_VALUE_OPTIONS.includes(option)) { out.redirected = true; n++; }
    else if (/^--(?:repo|hostname)=/.test(option)) out.redirected = true;
    if (option === '--') break;
  }
  const noun = args[n], action = args[n + 1];
  if (infos[n]?.dynamic || (['pr', 'release'].includes(noun) && infos[n + 1]?.dynamic)) return { opaque: 'gh command built at run time' };
  const rest = args.slice(n + 2);
  const flagValue = names => {
    for (let i = 0; i < rest.length; i++) {
      for (const name of names) {
        if (rest[i] === name) return rest[i + 1] ?? '';
        if (name.startsWith('--') && rest[i].startsWith(`${name}=`)) return rest[i].slice(name.length + 1);
      }
    }
    return undefined;
  };
  const redirects = rest.some(token => /^(?:-R|--repo|--hostname)(?:=|$)/.test(token) || /^-R./.test(token));
  if (noun === 'api') {
    const apiArgs = args.slice(n + 1);
    let method;
    let fields = false;
    for (let i = 0; i < apiArgs.length; i++) {
      const token = apiArgs[i];
      if (token === '-X' || token === '--method') method = apiArgs[++i] ?? '';
      else if (token.startsWith('--method=')) method = token.slice('--method='.length);
      else if (/^-X./.test(token)) method = token.slice(2);
      else if (['-f', '-F', '--raw-field', '--field', '--input'].includes(token) || /^--(?:raw-field|field|input)=/.test(token)) { fields = true; if (GH_API_VALUE_FLAGS.has(token)) i++; }
      else if (GH_API_VALUE_FLAGS.has(token)) i++;
    }
    const effective = (method ?? (fields ? 'POST' : 'GET')).toUpperCase();
    return effective === 'GET' ? null : { ...out, operation: 'api-write', method: effective };
  }
  if (noun !== 'pr' && noun !== 'release') return null;
  const mutations = noun === 'pr' ? PR_MUTATIONS : RELEASE_MUTATIONS;
  if (!mutations.includes(action)) return null;
  // A pull request is selected by number, URL or branch; only the PR of the current branch (no selector) is bound to the authorized branch.
  let selector = false;
  if (noun === 'pr' && action !== 'create') {
    for (let i = 0; i < rest.length; i++) {
      const token = rest[i];
      if (token.startsWith('-')) { if (!token.includes('=') && GH_VALUE_FLAGS.has(token)) i++; continue; }
      selector = true;
    }
  }
  return { ...out, redirected: out.redirected || redirects, operation: `${noun}-${action}`, selector,
    head: noun === 'pr' ? flagValue(['--head', '-H']) : undefined, target: noun === 'release' ? flagValue(['--target']) : undefined };
}

/**
 * The delivery operations a shell command names. `operations` entries: { operation, remote?, refspecs?, unsupported?, selector?, head?, target?,
 * redirected, cwdChanged }. `opaque` lists the reasons a command could not be read (denied by every consumer that cannot prove it harmless).
 */
export function classifyDelivery(command, depth = 0) {
  const result = { operations: [], opaque: [] };
  if (typeof command !== 'string' || !command.trim()) return result;
  if (depth > 8) { result.opaque.push('shell nesting exceeds the classifier limit'); return result; }
  const parts = [[]];
  let previous = '';
  for (const token of shellTokens(command)) {
    if (/^[|;&()\n]$/.test(token)) {
      // `a | b` and `a |& b` feed b by a pipe; `a || b` does not (the second bar starts an empty part).
      if (token === '&' && previous === '|' && !parts.at(-1).length) parts.at(-1).fed = true;
      else parts.push(Object.assign([], { fed: token === '|' && parts.at(-1).length > 0 }));
    } else parts.at(-1).push(token);
    previous = token;
  }
  let cwdChanged = false;
  const found = [];
  for (const tokens of parts.filter(part => part.length)) {
    const infos = tokens.map(unshell);
    const words = infos.map(info => info.text);
    if (words.some(item => ['cd', 'pushd', 'popd'].includes(item))) cwdChanged = true;
    // The command word is the first word that is no assignment, and the word after a wrapper or shell keyword. When the shell resolves it at run
    // time (substitution, expansion, glob, brace expansion) the program that runs cannot be read from the text: the command is opaque.
    let expectCommand = true, afterPrefix = false;
    for (let i = 0; i < words.length; i++) {
      if (expectCommand && (ASSIGNMENT.test(words[i]) || (afterPrefix && WRAPPER_ARGUMENT.test(words[i])))) continue;
      if (expectCommand) {
        const info = infos[i];
        if (info.dynamicBase || (info.glob && words[i] !== '{' && words[i] !== '}' && /[/{]/.test(words[i]))) {
          result.opaque.push('command word built at run time (substitution, expansion, glob or brace expansion)');
          break;
        }
        afterPrefix = COMMAND_PREFIXES.has(base(words[i]));
        expectCommand = afterPrefix;
      }
      const executable = base(words[i]);
      if (INERT.has(executable)) break;
      if (executable === 'git' || executable === 'gh') {
        const parsed = executable === 'git' ? parseGit(words.slice(i + 1), infos.slice(i + 1)) : parseGh(words.slice(i + 1), infos.slice(i + 1));
        if (parsed?.opaque) result.opaque.push(parsed.opaque);
        else if (parsed) found.push(parsed);
        break;
      }
      if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(executable)) {
        const args = words.slice(i + 1);
        const flagC = args.findIndex(arg => /^-[A-Za-z]*c$/.test(arg));
        if (flagC >= 0 && args[flagC + 1] !== undefined) {
          const nested = classifyDelivery(args[flagC + 1], depth + 1);
          found.push(...nested.operations);
          result.opaque.push(...nested.opaque);
          // The outer shell expands the text before the inner shell reads it as code: a delivery can be spliced into it.
          if (infos[i + 1 + flagC + 1].dynamic) result.opaque.push('shell command text built at run time');
        } else if (looksLikeDelivery(command)) result.opaque.push('shell script that names a delivery command');
        break;
      }
      if (executable === 'eval') {
        const nested = classifyDelivery(words.slice(i + 1).join(' '), depth + 1);
        found.push(...nested.operations);
        result.opaque.push(...nested.opaque);
        if (infos.slice(i + 1).some(info => info.dynamic)) result.opaque.push('eval of a text built at run time');
        break;
      }
      if (COMMAND_TEXT_RUNNERS.has(executable) && looksLikeDelivery(tokens.join(' ')) || executable === 'env' && words.slice(i + 1).some(arg => /^(?:-[A-Za-z]*S|--split-string)/.test(arg)) && looksLikeDelivery(words.join(' '))) {
        result.opaque.push(`${executable} runs a command text that names a delivery command`);
        break;
      }
      if (STDIN_COMMAND_RUNNERS.has(executable) && (tokens.fed || words.includes('<<')) && looksLikeDelivery(command)) {
        result.opaque.push(`${executable} runs a command text read from stdin that names a delivery command`);
        break;
      }
      if (INTERPRETERS.test(executable) && looksLikeDelivery(command)) {
        result.opaque.push(`${executable} code that names a delivery command`);
        break;
      }
    }
  }
  for (const operation of found) result.operations.push({ ...operation, cwdChanged: operation.cwdChanged ?? cwdChanged });
  return result;
}

/** True when the text names no delivery operation and nothing opaque. */
export const namesNoDelivery = classified => classified.operations.length === 0 && classified.opaque.length === 0;

// ---- L2 U2: the control-plane class ---------------------------------------------------------------------------------------------------------------------
// The same kind of recognizer as classifyDelivery, for the operations that decide what may run and under whose authority: the privileged commands of the Kairo CLI
// (a hand-over, a launch, an admission change, a grant, a verdict, a runtime change), the direct launch of a host agent CLI (which would escape the governed
// transport), and the file paths a command writes or reads. It is a preventive recognizer, not a sandbox nor a security boundary, and it makes no promise of universal coverage: a program that builds its command or its paths at run time (an
// interpreter running code written elsewhere, a script file) and any construct it does not model are outside what it can read (docs/cli-reference.md, "Control plane (L2 U2)"; L23 stays open).
// The decision (who may do what) is write-guard.js's; this file only names what a command text asks for.

// Top-level commands that change the install, start a run, or start a host session. Everything else (status, doctor, detect, ...) is read only.
const PRIVILEGED_COMMANDS = new Set(['install', 'i', 'setup', 'sync', 'update', 'upgrade', 'uninstall', 'rollback', 'init', 'components', 'run', 'start', 'resume', 'shell', 'orchestrator', 'continue']);
// `kairo --yes` and friends are the implicit setup/init command (cli.js resolveImplicitCommand).
const IMPLICIT_SETUP_FLAGS = new Set(['--yes', '-y', '--workspace', '--project', '--scope', '--force', '--confirm', '--overwrite-conflicts']);
// `kairo team ACTION`: the ones that hand a task over, launch, record a launch fact, change a grant, a verdict, the team or the route.
const PRIVILEGED_TEAM_ACTIONS = new Set(['exec', 'task-stash', 'verdict', 'record-launch', 'record-outcome', 'record-trace', 'grant-agent', 'settle-agent', 'approve', 'reject', 'apply', 'assign', 'rebuild', 'use', 'default']);
const MUTATING_ADMISSION_ACTIONS = new Set(['enable', 'disable', 'activate', 'activate-isolated']);
const MUTATING_DELIVERY_ACTIONS = new Set(['authorize', 'revoke']);
const HOST_CLIS = new Set(['claude', 'codex', 'opencode', 'gemini', 'cursor-agent']);
// First arguments of a host CLI that start no agent (a version, a help text, a plugin or configuration command).
const HOST_CLI_NON_LAUNCH = new Set(['--version', '-v', '-V', '--help', '-h', 'version', 'help', 'plugin', 'mcp', 'config', 'doctor', 'login', 'logout', 'auth', 'completion', 'update', 'upgrade', 'models', 'status']);
const KAIRO_PACKAGE = /^(?:@[\w.-]+\/)?kairo(?:-runtime)?(?:@[\w.^~<>=*-]+)?$/;
const HOST_CLI_PACKAGE = /^(?:@[\w.-]+\/)?(?:codex|claude(?:-code)?|opencode(?:-ai)?|gemini(?:-cli)?|cursor-agent)(?:@[\w.^~<>=*-]+)?$/;
const NODE_LIKE = /^(?:node|nodejs|bun|deno|tsx|ts-node)$/;
const KAIRO_ENTRY = /^kairo\.(?:m|c)?js$/;
// A script merely named cli.js is the Kairo CLI only inside a Kairo package or managed runtime directory; a project's own cli.js is not.
const KAIRO_CLI_PATH = /(?:^|\/)(?:kairo[\w.@-]*|\.harness|managed)\/(?:.*\/)?cli\.(?:m|c)?js$/i;
const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);
const PACKAGE_RUNNER_VERBS = new Set(['dlx', 'exec', 'x']);
// Options of node-like runtimes that take a separate value (so the value is never taken for the script).
const NODE_VALUE_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--input-type', '--conditions', '-C', '--env-file', '--eval', '-e', '--print', '-p']);
const INLINE_CODE_FLAG = /^(?:-[A-Za-z]*[ecp]|--(?:eval|print|input-type)(?:=.*)?)$/;
// Text that names a control-plane thing: inline interpreter code or a stdin script that mentions one cannot be proven harmless.
const CONTROL_PLANE_PATH = /\.harness|task-handover|launch-authority|global\/team\/|delivery-auth|runtime\.json|HARNESS_HOME/i;
const controlPlaneVocabulary = text => /kairo|authority|admission/i.test(text.replace(/['"\\]/g, '')) || CONTROL_PLANE_PATH.test(text.replace(/['"\\]/g, ''));
const launchVocabulary = text => /kairo|\bcodex\b|\bclaude\b|opencode|\bgemini\b|cursor-agent/i.test(text.replace(/['"\\]/g, ''));
const DIGEST = /^[0-9a-f]{64}$/;
const runnerValueFlags = new Set(['--prefix', '--cwd', '--dir', '-C', '--package', '-p', '--registry', '--filter', '-F']);
function packageOperand(args, start = 0) {
  for (let n = start; n < args.length; n++) {
    if (args[n] === '--') return n + 1;
    if (!args[n].startsWith('-')) return n;
    if (runnerValueFlags.has(args[n])) n++;
  }
  return -1;
}
const namesInlineControlPlane = args => args.some((arg, n) =>
  INLINE_CODE_FLAG.test(arg) && !arg.startsWith('--input-type') && controlPlaneVocabulary(arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[n + 1] ?? ''));

/** `kairo ARGS` as the operation it names, or null when it is not privileged. `dynamic(i)` is true when argument i is built at run time. */
function kairoOperation(args, dynamic) {
  const first = args[0];
  if (first === undefined) return null;
  if (first.startsWith('-')) return args.some(arg => IMPLICIT_SETUP_FLAGS.has(arg.split('=')[0])) ? { operation: 'setup' } : null;
  if (dynamic(0)) return { opaque: 'kairo command built at run time' };
  if (first === 'team') {
    const action = args[1];
    if (action === undefined || action.startsWith('-')) return null;
    if (dynamic(1)) return { opaque: 'kairo team action built at run time' };
    if (action === 'admission') {
      if (dynamic(2)) return { opaque: 'kairo team admission action built at run time' };
      return MUTATING_ADMISSION_ACTIONS.has(args[2]) ? { operation: `team admission ${args[2]}` } : null;
    }
    if (action === 'delivery') return MUTATING_DELIVERY_ACTIONS.has(args[2]) ? { operation: `team delivery ${args[2]}` } : null;
    if (action === 'roles') return args[2] === 'init' ? { operation: 'team roles init' } : null;
    return PRIVILEGED_TEAM_ACTIONS.has(action) ? { operation: `team ${action}`, sub: args.slice(2) } : null;
  }
  if (first === 'runtime') return args[1] !== undefined && args[1] !== 'status' ? { operation: `runtime ${args[1]}` } : null;
  if (first === 'decisions') return args[1] === 'add' ? { operation: 'decisions add' } : null;
  if (first === 'intelligence') return args[1] === 'aptitude-run' ? { operation: 'intelligence aptitude-run' } : null;
  return PRIVILEGED_COMMANDS.has(first) ? { operation: first } : null;
}

/** The first non-option argument of a node-like runtime (the script), skipping the options that take a value; `inline` is true for -e/--eval/-p. */
function nodeScript(args) {
  let inline = false;
  for (let n = 0; n < args.length; n++) {
    const arg = args[n];
    if (INLINE_CODE_FLAG.test(arg)) inline = true;
    if (!arg.startsWith('-')) return { script: n, inline };
    if (NODE_VALUE_OPTIONS.has(arg) && !arg.includes('=')) n++;
  }
  return { script: -1, inline };
}

/**
 * The control-plane operations a shell command names. `operations` entries: { operation, digests? } for a privileged Kairo CLI command, or { operation: 'host-cli', cli }
 * for the direct launch of a host agent CLI. `opaque` lists the reasons a command could not be read (denied by every consumer that cannot prove it harmless).
 * Recognizes command positions after env prefixes and wrappers, including `sh -c`, `eval`, `xargs`, absolute paths, `node .../cli.js`, `npx kairo`, and `pnpm dlx kairo`.
 * `env` carries the plain `NAME=value` assignments of the enclosing command text, so the digest a transport passes as `$sha` resolves to the value it set.
 */
export function classifyControlPlane(command, depth = 0, env = new Map()) {
  const result = { operations: [], opaque: [] };
  if (typeof command !== 'string' || !command.trim()) return result;
  if (depth > 8) { result.opaque.push('shell nesting exceeds the classifier limit'); return result; }
  const parts = [[]];
  for (const token of shellTokens(command)) {
    if (/^[|;&()\n]$/.test(token)) parts.push(Object.assign([], { fed: token === '|' && parts.at(-1).length > 0 }));
    else parts.at(-1).push(token);
  }
  const live = parts.filter(part => part.length);
  // Assignments first: a later part may name `$sha`, and the transport sets it on an earlier line.
  for (const tokens of live) for (const info of tokens.map(unshell)) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(info.text);
    if (assignment && !info.dynamic) env.set(assignment[1], env.has(assignment[1]) ? null : assignment[2]);
  }
  const value = (word, info) => {
    if (!info.dynamic) return word;
    const named = /^\$(?:\{(\w+)\}|(\w+))$/.exec(word);
    const resolved = named ? env.get(named[1] ?? named[2]) : undefined;
    return typeof resolved === 'string' ? resolved : undefined;
  };
  const digestsOf = (words, infos) => {
    const found = [];
    for (let n = 0; n < words.length; n++) {
      let raw;
      if (words[n] === '--task-sha256') raw = value(words[n + 1] ?? '', infos[n + 1] ?? { dynamic: false });
      else if (words[n].startsWith('--task-sha256=')) raw = words[n].slice('--task-sha256='.length);
      else {
        // The transport's own spelling: ${sha:+--task-sha256 "$sha"}.
        const open = /^\$\{(\w+):\+--task-sha256$/.exec(words[n]);
        const close = open && /^\$(\w+)\}$/.exec(words[n + 1] ?? '');
        if (open && close && open[1] === close[1]) raw = env.get(open[1]);
        else continue;
      }
      found.push(typeof raw === 'string' && DIGEST.test(raw) ? raw : null);
    }
    return found;
  };
  for (const tokens of live) {
    const infos = tokens.map(unshell);
    const words = infos.map(info => info.text);
    let afterPrefix = false;
    for (let i = 0; i < words.length; i++) {
      if (ASSIGNMENT.test(words[i]) || (afterPrefix && WRAPPER_ARGUMENT.test(words[i]))) continue;
      if (/^(?:[<>]&(?:\d+|-)|&?>>?|<>|<<-?|<)$/.test(tokens[i])) {
        if (!/^[<>]&/.test(tokens[i])) i++;
        continue;
      }
      const info = infos[i];
      if (info.dynamicBase || (info.glob && words[i] !== '{' && words[i] !== '}' && /[/{]/.test(words[i]))) {
        result.opaque.push('command word built at run time (substitution, expansion, glob or brace expansion)');
        break;
      }
      const executable = base(words[i]);
      afterPrefix = COMMAND_PREFIXES.has(executable);
      const args = words.slice(i + 1), argInfos = infos.slice(i + 1);
      // `command -v NAME` / `command -V NAME` (also clustered, `-pv`) looks a name up and executes nothing.
      if (executable === 'command' && args.slice(0, args.findIndex(arg => !arg.startsWith('-')) >>> 0).some(arg => /^-[A-Za-z]*[vV]/.test(arg))) break;
      if (INERT.has(executable)) break;
      const kairo = (rest, restInfos) => {
        const found = kairoOperation(rest, n => Boolean(restInfos[n]?.dynamic));
        if (found?.opaque) result.opaque.push(found.opaque);
        else if (found) result.operations.push({ operation: found.operation, ...(found.operation === 'team exec' ? { digests: digestsOf(words, infos) } : {}) });
      };
      if (executable === 'kairo') { kairo(args, argInfos); break; }
      const firstOperand = packageOperand(args);
      const runnerVerb = PACKAGE_RUNNER_VERBS.has(args[firstOperand]);
      if (PACKAGE_RUNNERS.has(executable) || (['pnpm', 'npm', 'yarn', 'bun'].includes(executable) && runnerVerb)) {
        const named = runnerVerb ? packageOperand(args, firstOperand + 1) : firstOperand;
        if (KAIRO_PACKAGE.test(args[named] ?? '')) kairo(args.slice(named + 1), argInfos.slice(named + 1));
        else if (HOST_CLI_PACKAGE.test(args[named] ?? '')) result.operations.push({ operation: 'host-cli', cli: args[named] });
        break;
      }
      if (NODE_LIKE.test(executable)) {
        const { script, inline } = nodeScript(args);
        if (script >= 0 && (KAIRO_ENTRY.test(base(args[script])) || KAIRO_CLI_PATH.test(args[script]))) { kairo(args.slice(script + 1), argInfos.slice(script + 1)); break; }
        if ((inline && namesInlineControlPlane(args)) || ((tokens.fed || words.includes('<<')) && controlPlaneVocabulary(command))) result.opaque.push(`${executable} code that names a control-plane operation`);
        break;
      }
      if (HOST_CLIS.has(executable)) {
        if (!(args[0] !== undefined && HOST_CLI_NON_LAUNCH.has(args[0]))) result.operations.push({ operation: 'host-cli', cli: executable });
        break;
      }
      if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(executable)) {
        const flagC = args.findIndex(arg => /^-[A-Za-z]*c$/.test(arg));
        if (flagC >= 0 && args[flagC + 1] !== undefined) {
          const nested = classifyControlPlane(args[flagC + 1], depth + 1, env);
          result.operations.push(...nested.operations);
          result.opaque.push(...nested.opaque);
          if (argInfos[flagC + 1].dynamic && controlPlaneVocabulary(args[flagC + 1])) result.opaque.push('shell command text built at run time');
        } else if (args.some(arg => CONTROL_PLANE_PATH.test(arg)) || ((tokens.fed || words.includes('<<')) && controlPlaneVocabulary(command))) {
          result.opaque.push('shell script that names a control-plane operation');
        }
        break;
      }
      if (executable === 'eval') {
        const nested = classifyControlPlane(words.slice(i + 1).join(' '), depth + 1, env);
        result.operations.push(...nested.operations);
        result.opaque.push(...nested.opaque);
        if (argInfos.some(info => info.dynamic)) result.opaque.push('eval of a text built at run time');
        break;
      }
      if (executable === 'env' && args.some(arg => /^(?:-[A-Za-z]*S|--split-string)/.test(arg))) {
        const at = args.findIndex(arg => /^(?:-[A-Za-z]*S|--split-string)/.test(arg));
        const text = args[at].replace(/^(?:-[A-Za-z]*S|--split-string=?)/, '') || args[at + 1] || '';
        const nested = classifyControlPlane(text, depth + 1, env);
        result.operations.push(...nested.operations);
        result.opaque.push(...nested.opaque);
        break;
      }
      if (COMMAND_TEXT_RUNNERS.has(executable) && launchVocabulary(tokens.join(' ')) || STDIN_COMMAND_RUNNERS.has(executable) && (tokens.fed || words.includes('<<')) && launchVocabulary(command)) {
        result.opaque.push(`${executable} runs a command text that names a Kairo or host agent command`);
        break;
      }
      if (INTERPRETERS.test(executable) && (namesInlineControlPlane(args) || ((tokens.fed || words.includes('<<')) && controlPlaneVocabulary(command)))) {
        result.opaque.push(`${executable} code that names a control-plane operation`);
        break;
      }
      if (!afterPrefix) break;
    }
  }
  return result;
}

// Commands whose operands are written (or removed, or replaced). `last` = the last operand is the destination and the others are only read (cp, install, rsync, scp).
const WRITES_ALL = new Set(['mv', 'rm', 'rmdir', 'unlink', 'tee', 'touch', 'mkdir', 'truncate', 'ln', 'chmod', 'chown', 'chgrp', 'mkfifo', 'shred', 'patch', 'ed', 'sponge']);
const WRITES_LAST = new Set(['cp', 'install', 'rsync', 'scp', 'ditto']);
// Commands that only print names or metadata of what they are given, never its content.
const LISTS_ONLY = new Set(['ls', 'stat', 'du', 'wc', 'file', 'echo', 'printf', 'test', '[', 'which', 'type', 'true', 'false', 'pwd', 'basename', 'dirname', 'realpath', 'readlink', 'cd', 'pushd', 'popd', 'export', 'set', 'unset']);
// Commands that walk a directory and read what they find.
const WALKS_TREE = new Set(['cp', 'rsync', 'tar', 'zip', 'scp', 'ditto', '7z', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'find', 'du-x']);

/**
 * The file words a command writes and reads, as the shell reads them (quotes removed; an expansion kept as written, `dynamic` true). `cwd` is the working directory of
 * the command, updated by a `cd` with a plain path; it is null once a `cd` word is built at run time, so a relative word then has no known place.
 * entries: { word, dynamic, glob, command, cwd, tree } where `tree` is true when the command walks a directory it is given (a recursive reader).
 */
export function commandFileTargets(command, cwd = null, depth = 0) {
  const out = { writes: [], reads: [] };
  if (typeof command !== 'string' || !command.trim() || depth > 8) return out;
  const parts = [[]];
  for (const token of shellTokens(command)) {
    if (/^[|;&()\n]$/.test(token)) parts.push([]);
    else parts.at(-1).push(token);
  }
  let here = cwd;
  // A word built by hand (no dynamicBase of its own) is treated as dynamic in its base whenever it is dynamic at all.
  const entry = (info, executable, extra = {}) => ({ word: info.text, dynamic: info.dynamic, dynamicBase: info.dynamicBase ?? info.dynamic, glob: info.glob, command: executable, cwd: here, ...extra });
  for (const tokens of parts.filter(part => part.length)) {
    const infos = tokens.map(unshell);
    // Redirections first: the word after `>`, `>>`, `&>` and `<>` is written, whatever the command is.
    for (let n = 0; n < tokens.length - 1; n++) {
      if (/^(?:&?>>?|<>)$/.test(tokens[n]) && !/^[<>]&/.test(tokens[n + 1])) out.writes.push(entry(infos[n + 1], 'redirect'));
    }
    const kept = infos.filter((_, n) => !(/^(?:&?>>?|<>)$/.test(tokens[n]) || /^(?:&?>>?|<>)$/.test(tokens[n - 1] ?? '') || /^[<>]&/.test(tokens[n])));
    let at = 0;
    while (at < kept.length && (ASSIGNMENT.test(kept[at].text) || (kept[at].text !== '' && COMMAND_PREFIXES.has(base(kept[at].text))) || (at > 0 && COMMAND_PREFIXES.has(base(kept[at - 1].text)) && WRAPPER_ARGUMENT.test(kept[at].text)))) at++;
    if (at >= kept.length) continue;
    const executable = base(kept[at].text);
    const rest = kept.slice(at + 1);
    const operands = rest.filter(info => !info.text.startsWith('-') || info.text === '-');
    if (executable === 'cd' || executable === 'pushd') {
      const target = rest.find(info => !info.text.startsWith('-'));
      // `~`, `$HOME` and `${HOME}` (alone or before a literal path) are the user home; a bare `cd` goes there too; any other expansion makes the directory unknown.
      const user = (() => { try { return homedir(); } catch { return null; } })();
      const home = target ? /^(?:~|\$HOME|\$\{HOME\})(\/[^$`*?[{~]*)?$/.exec(target.text) : null;
      const literal = Boolean(target) && !target.glob && (home ? user !== null : !target.dynamic && !target.text.startsWith('~'));
      const dest = home ? `${user}${home[1] ?? ''}` : target?.text;
      here = !target && rest.length === 0 ? user : literal && dest.startsWith('/') ? dest : literal && here !== null ? `${here.replace(/\/+$/, '')}/${dest}` : null;
      continue;
    }
    if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(executable)) {
      const at2 = rest.findIndex(info => /^-[A-Za-z]*c$/.test(info.text));
      if (at2 >= 0 && rest[at2 + 1] !== undefined) {
        const nested = commandFileTargets(rest[at2 + 1].text, here, depth + 1);
        out.writes.push(...nested.writes);
        out.reads.push(...nested.reads);
      }
      continue;
    }
    if (executable === 'eval') {
      const nested = commandFileTargets(rest.map(info => info.text).join(' '), here, depth + 1);
      out.writes.push(...nested.writes);
      out.reads.push(...nested.reads);
      continue;
    }
    // An output option of a command that is not a pure lister writes its file: `-o FILE`, `-sSLo FILE`, `-oFILE`, `--output FILE`, `--output=FILE`, and a bundled `-qO FILE` of curl and wget.
    const bundled = executable === 'curl' || executable === 'wget' ? /^-[A-Za-z]*[oO]$/ : /^-[A-Za-z]*o$/;
    if (!LISTS_ONLY.has(executable)) rest.forEach((info, n) => {
      const attached = /^--output=(.+)$/.exec(info.text) ?? /^-o(.+)$/.exec(info.text), next = rest[n + 1];
      if (attached) out.writes.push(entry({ ...info, text: attached[1] }, executable));
      else if (next && !next.text.startsWith('-') && (bundled.test(info.text) || info.text === '--output')) out.writes.push(entry(next, executable));
    });
    if (executable === 'find') {
      // The starting paths come before the first expression. A delete acts on the whole walk, not on the predicate's operands.
      const roots = [];
      let n = 0;
      while (/^(?:-[EHLPXdsx]+|--)$/.test(rest[n]?.text ?? '')) n++;
      for (; n < rest.length && !/^(?:-|[!()])/.test(rest[n].text); n++) roots.push(rest[n]);
      for (; n < rest.length; n++) {
        const word = rest[n].text;
        if (word === '-delete') {
          for (const root of roots.length ? roots : [{ text: '.', dynamic: false, glob: false }]) out.writes.push(entry(root, executable, { tree: true }));
          break;
        }
        if (/^-(?:i?(?:name|path|regex|wholename|lname)|type|xtype)$/.test(word)) n++;
      }
    } else if (WRITES_ALL.has(executable)) for (const info of (['chmod', 'chown', 'chgrp'].includes(executable) ? operands.slice(1) : operands)) out.writes.push(entry(info, executable));
    else if (WRITES_LAST.has(executable)) {
      const tOption = rest.findIndex(info => /^(?:-[^-]*t|--target-directory(?:=.*)?)$/.test(info.text));
      const named = tOption >= 0 ? (rest[tOption].text.includes('=') ? rest[tOption].text.slice(rest[tOption].text.indexOf('=') + 1) : rest[tOption + 1]?.text) : undefined;
      if (named !== undefined) out.writes.push(entry({ text: named, dynamic: rest[tOption + 1]?.dynamic ?? false, glob: false }, executable));
      else if (operands.length) out.writes.push(entry(operands.at(-1), executable));
    } else if (executable === 'sed' && rest.some(info => /^-(?:[^-]*i|-[Ii]n-place)/.test(info.text))) {
      for (const info of operands.slice(1)) out.writes.push(entry(info, executable));
    } else if (executable === 'perl' && rest.some(info => /^-[^-]*i/.test(info.text))) {
      for (const info of operands.slice(1)) out.writes.push(entry(info, executable));
    } else if (executable === 'dd') {
      for (const info of rest) if (/^of=/.test(info.text)) out.writes.push(entry({ text: info.text.slice(3), dynamic: info.dynamic, glob: info.glob }, executable));
    } else if (executable === 'tar') {
      const at3 = rest.findIndex(info => /^(?:-C|--directory(?:=.*)?|-[A-Za-z]*C)$/.test(info.text));
      if (at3 >= 0) out.writes.push(entry(rest[at3].text.includes('=') ? { text: rest[at3].text.split('=').slice(1).join('='), dynamic: false, glob: false } : rest[at3 + 1] ?? rest[at3], executable));
    } else if (executable === 'curl' || executable === 'wget') {
      const at3 = rest.findIndex(info => /^(?:-o|-O|--output|-P|--directory-prefix)$/.test(info.text));
      if (at3 >= 0 && rest[at3 + 1]) out.writes.push(entry(rest[at3 + 1], executable));
    } else if (executable === 'unzip') {
      const at3 = rest.findIndex(info => info.text === '-d');
      if (at3 >= 0 && rest[at3 + 1]) out.writes.push(entry(rest[at3 + 1], executable));
    }
    // Reads: every operand of a command that is not a pure lister, and the roots a tree walker is given.
    if (!LISTS_ONLY.has(executable) && executable !== 'cd') {
      // A recursive flag (any command) or a walker makes an operand a tree read; a tree read of a path inside or above a Kairo root is denied.
      const recursive = rest.some(info => /^(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive|--dereference-recursive)$/.test(info.text)) || (WALKS_TREE.has(executable) && !['grep', 'egrep', 'fgrep'].includes(executable));
      for (const info of operands) out.reads.push(entry(info, executable, { tree: recursive }));
    }
  }
  return out;
}
