// Delivery command classifier (L2 U5, MA55). Pure and host-independent: it reads a shell command text and answers which delivery operations
// (push, pull request, release, API writes) the text names, wherever the git or gh word sits in the command (env prefixes, command or
// full-path executables, nested `sh -c`, `eval`, `xargs`, `timeout`, ...).
//
// It is a recognizer, never a sandbox. A textual classification alone proves nothing about what a program does (R5): the guard that uses it
// (write-guard.js, delivery-authorization.js) denies every delivery operation it cannot prove authorized, and it reports a command it cannot
// read (an interpreter whose code text names git and a delivery verb) as `opaque`, which is denied as well. What it cannot see (code that
// builds the command at run time, a configured git alias, a program that pushes by itself) is a residual risk named in docs/cli-reference.md.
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
