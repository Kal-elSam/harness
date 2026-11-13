// Codex trust handling for Kairo launches (finding 10, decision CONDITIONAL_CODEX_TRUST_OVERRIDE).
//
// Codex CLI 0.167.0 persists `projects."<path>".trust_level = "trusted"` in the global Codex config
// when a launch can write its cwd and the project has no trust decision (app-server
// thread_processor.rs, thread start path). Kairo must never cause that write. This module:
//   1. resolves the trust identity the way Codex does (git-utils/src/trust.rs
//      resolve_root_git_project_for_trust: nearest .git ancestor, linked worktree -> main checkout
//      root after validation, otherwise the cwd),
//   2. READS the user's projects table (never writes it) using Codex's own lookup order
//      (config/src/project_trust.rs get_active_project_for_lookup: cwd keys first, canonical then
//      original spelling, then the repository root keys; the first matching entry wins even when it
//      carries no trust_level),
//   3. returns a decision, no decision (with the keys to override) or unknown (with the reason).
// Everything here is synchronous, structural and side-effect free. Arguments are returned as an argv
// array element, never as a shell string.

import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export const TRUST_STATUS = Object.freeze({ DECISION: "decision", NONE: "none", UNKNOWN: "unknown", SKIPPED: "skipped" });

const MAX_GIT_METADATA_BYTES = 64 * 1024;

const absoluteAgainst = (base, path) => (isAbsolute(path) ? path : `${base}/${path}`); // joined, never normalized lexically

/**
 * The Codex home the child derives from ITS environment: CODEX_HOME when non-empty (a relative one against the child's cwd),
 * else the HOME of that environment, else the operating system home of the user. No lexical normalization: the kernel resolves it.
 */
export function resolveCodexHomeDir(env = process.env, childCwd = process.cwd()) {
  const configured = env?.CODEX_HOME;
  if (configured != null && configured !== "") return absoluteAgainst(childCwd, configured);
  const home = env?.HOME;
  return `${home != null && home !== "" ? absoluteAgainst(childCwd, home) : userHomedir()}/.codex`;
}

function userHomedir() { try { return userInfo().homedir || homedir(); } catch { return homedir(); } }

/**
 * Finalizes the environment the child will receive, so the lookup and the spawn use the very same object. A CODEX_HOME that
 * is set is made absolute against the child's cwd and pinned (a copy; the caller's object is never changed). A child with no
 * CODEX_HOME is NOT given one: Codex requires an explicit CODEX_HOME to exist, while it creates ~/.codex on demand, so pinning
 * would change its behavior; equality is by construction instead, because the lookup derives the default home from this same
 * environment (HOME) exactly as Codex does.
 */
export function finalizeCodexEnvironment(env, childCwd) {
  const configured = env?.CODEX_HOME;
  if (configured == null || configured === "" || isAbsolute(configured)) return env;
  return { ...env, CODEX_HOME: absoluteAgainst(childCwd, configured) };
}

/**
 * The ONE canonical directory of a launch: the directory a chdir to `path` reaches, with links resolved component by component by the
 * kernel and a relative path joined to the current directory first, never normalized lexically. Both the trust identity and the
 * containment profile use this function, so they cannot disagree. Throws when the path cannot be resolved.
 */
export function canonicalDirectory(path) {
  return realpathSync.native(absoluteAgainst(process.cwd(), path));
}

// Reading limits for the user config. A real Codex config is a few KB; one MiB leaves room for large hand-written files and
// still bounds memory and parse time. Nesting deeper than MAX_TOML_DEPTH is refused as unknown.
export const MAX_CONFIG_BYTES = 1024 * 1024;
// One combined depth limit counts the table header path, the dotted key components under it and nested values together; the key limit
// counts every key component read. Real configs stay far below both (a few levels, a few hundred keys).
const MAX_TOML_DEPTH = 64;
const MAX_TOML_KEYS = 10000;

// ---------------------------------------------------------------- minimal TOML reader
// Purpose: read the `projects` area of config.toml with certainty. The whole document is parsed so a
// string or array elsewhere can never be mistaken for a table header. Anything it cannot parse is an
// error, which the caller reports as unknown. No dependency is declared for TOML in this package.

class TomlError extends Error {}

const BARE_KEY = /^[A-Za-z0-9_-]+/;
// TOML scalar grammar (v1.0). Every value the reader tokenizes must match one of these in full, or the file is unreadable.
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:([Zz])|([+-])(\d{2}):(\d{2}))?)?/;
const LOCAL_TIME = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?/;
const TOKEN = /^[^\s,\]}#]+/;
const DEC_INT = /^[+-]?(?:0|[1-9](?:_?\d)*)$/;
const HEX_INT = /^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/;
const OCT_INT = /^0o[0-7](?:_?[0-7])*$/;
const BIN_INT = /^0b[01](?:_?[01])*$/;
const FLOAT = /^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?$/;
const SPECIAL_FLOAT = /^[+-]?(?:inf|nan)$/;
const INT64_MAX = (1n << 63n) - 1n;
const INT64_MIN = -(1n << 63n);

function validDateTime(m) {
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (month < 1 || month > 12 || day < 1 || day > days) return false;
  if (m[4] === undefined) return true;
  if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 60) return false;
  return m[9] === undefined || (Number(m[9]) <= 23 && Number(m[10]) <= 59);
}

/** True when `token` is a TOML boolean, integer (no leading zeros, within 64 bits), float, inf or nan. */
function validNumberOrBoolean(token) {
  if (token === "true" || token === "false" || SPECIAL_FLOAT.test(token)) return true;
  const inRange = (digits, sign = "") => { const value = BigInt(`${sign}${digits}`); return value >= INT64_MIN && value <= INT64_MAX; };
  if (DEC_INT.test(token)) return inRange(token.replace(/_/g, "").replace(/^\+/, ""));
  if (HEX_INT.test(token) || OCT_INT.test(token) || BIN_INT.test(token)) return inRange(token.replace(/_/g, ""));
  return FLOAT.test(token) && /[.eE]/.test(token);
}
const ESCAPES = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };

function newTable() { return Object.create(null); }

function parseToml(text) {
  const root = newTable();
  const explicit = new WeakSet();
  const closed = new WeakSet();
  const dotted = new WeakSet();
  let keyCount = 0;
  let headerDepth = 0; // component count of the table header the following keys belong to (0 at the top level)
  const arraysOfTables = new WeakSet();
  let i = 0;
  let current = root;
  const n = text.length;
  const fail = (message) => { throw new TomlError(`${message} at offset ${i}`); };

  const isNl = (c) => c === "\n" || c === "\r";
  const isControl = (c) => { const code = c.charCodeAt(0); return (code < 0x20 && code !== 0x09) || code === 0x7f; };
  const skipWs = () => { while (i < n && (text[i] === " " || text[i] === "\t")) i += 1; };
  const skipComment = () => { if (text[i] === "#") while (i < n && !isNl(text[i])) i += 1; };
  const skipBlank = () => {
    for (;;) {
      skipWs(); skipComment();
      if (i < n && isNl(text[i])) i += 1; else return;
    }
  };
  const endOfLine = () => {
    skipWs(); skipComment();
    if (i < n && !isNl(text[i])) fail("unexpected content after a value");
  };

  function parseEscape(multiline) {
    // text[i] is the character after the backslash
    const c = text[i];
    if (c in ESCAPES) { i += 1; return ESCAPES[c]; }
    if (c === "u" || c === "U") {
      const len = c === "u" ? 4 : 8;
      const hex = text.slice(i + 1, i + 1 + len);
      if (hex.length !== len || !/^[0-9A-Fa-f]+$/.test(hex)) fail("invalid unicode escape");
      const code = parseInt(hex, 16);
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail("invalid unicode scalar");
      i += 1 + len;
      return String.fromCodePoint(code);
    }
    if (multiline && (c === " " || c === "\t" || isNl(c))) {
      let j = i;
      while (text[j] === " " || text[j] === "\t") j += 1;
      if (!isNl(text[j])) fail("invalid escape");
      while (j < n && (isNl(text[j]) || text[j] === " " || text[j] === "\t")) j += 1;
      i = j;
      return "";
    }
    return fail("invalid escape");
  }

  function parseString() {
    const quote = text[i];
    const triple = text.startsWith(quote.repeat(3), i);
    let out = "";
    if (triple) {
      i += 3;
      if (text[i] === "\r" && text[i + 1] === "\n") i += 2; else if (text[i] === "\n") i += 1;
      for (;;) {
        if (i >= n) fail("unterminated multi-line string");
        if (text.startsWith(quote.repeat(3), i)) {
          let extra = 0;
          while (extra < 2 && text[i + 3 + extra] === quote) extra += 1;
          out += quote.repeat(extra);
          i += 3 + extra;
          return out;
        }
        const c = text[i];
        if (isControl(c) && c !== "\n" && !(c === "\r" && text[i + 1] === "\n")) fail("control character in a string");
        if (quote === '"' && c === "\\") { i += 1; out += parseEscape(true); continue; }
        out += c; i += 1;
      }
    }
    i += 1;
    for (;;) {
      if (i >= n || isNl(text[i])) fail("unterminated string");
      const c = text[i];
      if (isControl(c)) fail("control character in a string");
      if (c === quote) { i += 1; return out; }
      if (quote === '"' && c === "\\") { i += 1; out += parseEscape(false); continue; }
      out += c; i += 1;
    }
  }

  function parseKey() {
    if (++keyCount > MAX_TOML_KEYS) fail("too many keys");
    skipWs();
    const c = text[i];
    if (text.startsWith('"""', i) || text.startsWith("'''", i)) fail("a key cannot be a multi-line string");
    if (c === '"' || c === "'") return parseString();
    const match = BARE_KEY.exec(text.slice(i, i + 256));
    if (!match) fail("invalid key");
    i += match[0].length;
    return match[0];
  }

  // `base` is the depth already spent by the enclosing table header path or inline value nesting; the key path adds to it.
  function parseKeyPath(base = 0) {
    const keys = [parseKey()];
    if (base + keys.length > MAX_TOML_DEPTH) fail("key path is too deep");
    for (;;) {
      skipWs();
      if (text[i] !== ".") return keys;
      i += 1;
      keys.push(parseKey());
      if (base + keys.length > MAX_TOML_DEPTH) fail("key path is too deep");
    }
  }

  function parseValue(depth = 0) {
    if (depth > MAX_TOML_DEPTH) fail("nesting is too deep");
    skipWs();
    const c = text[i];
    if (c === '"' || c === "'") return parseString();
    if (c === "[") {
      i += 1;
      const items = [];
      for (;;) {
        skipBlank();
        if (text[i] === "]") { i += 1; return items; }
        items.push(parseValue(depth + 1));
        skipBlank();
        if (text[i] === ",") { i += 1; continue; }
        if (text[i] === "]") { i += 1; return items; }
        fail("invalid array");
      }
    }
    if (c === "{") {
      // TOML 1.0 inline table: one line, no comments, no trailing comma.
      i += 1;
      const table = newTable();
      closed.add(table);
      skipWs();
      if (text[i] === "}") { i += 1; return table; }
      for (;;) {
        const keys = parseKeyPath(depth);
        skipWs();
        if (text[i] !== "=") fail("expected =");
        i += 1;
        assign(table, keys, parseValue(depth + keys.length));
        skipWs();
        if (text[i] === ",") { i += 1; skipWs(); if (text[i] === "}") fail("trailing comma in an inline table"); continue; }
        if (text[i] === "}") { i += 1; return table; }
        fail("invalid inline table");
      }
    }
    const rest = text.slice(i, i + 80);
    const delimiterAt = (length) => { const tail = text[i + length]; return tail === undefined || /[\s,\]}#]/.test(tail); };
    const dateTime = DATE_TIME.exec(rest);
    if (dateTime) {
      if (!validDateTime(dateTime) || !delimiterAt(dateTime[0].length)) fail("invalid date or time");
      i += dateTime[0].length;
      return { scalar: dateTime[0] };
    }
    const time = LOCAL_TIME.exec(rest);
    if (time) {
      if (Number(time[1]) > 23 || Number(time[2]) > 59 || Number(time[3]) > 60 || !delimiterAt(time[0].length)) fail("invalid time");
      i += time[0].length;
      return { scalar: time[0] };
    }
    const token = TOKEN.exec(text.slice(i, i + 400));
    if (!token || !validNumberOrBoolean(token[0])) fail("invalid value");
    i += token[0].length;
    return token[0] === "true" ? true : token[0] === "false" ? false : { scalar: token[0] };
  }

  function descend(table, key, { header }) {
    let next = table[key];
    if (Array.isArray(next)) {
      if (!header || !arraysOfTables.has(next)) fail("conflicting key");
      next = next[next.length - 1];
    }
    if (next === undefined) { next = newTable(); table[key] = next; if (!header) dotted.add(next); }
    if (next === null || typeof next !== "object" || Array.isArray(next) || next.scalar !== undefined) fail("conflicting key");
    if (closed.has(next)) fail("cannot extend an inline table");
    return next;
  }

  function assign(table, keys, value) {
    let target = table;
    for (const key of keys.slice(0, -1)) target = descend(target, key, { header: false });
    const last = keys[keys.length - 1];
    if (last in target) fail("duplicate key");
    target[last] = value;
  }

  while (i < n) {
    skipBlank();
    if (i >= n) break;
    if (text[i] === "[") {
      const array = text[i + 1] === "[";
      i += array ? 2 : 1;
      skipWs();
      const keys = parseKeyPath();
      headerDepth = keys.length;
      skipWs();
      if (text.slice(i, i + (array ? 2 : 1)) !== (array ? "]]" : "]")) fail("invalid table header");
      i += array ? 2 : 1;
      let target = root;
      for (const key of keys.slice(0, -1)) target = descend(target, key, { header: true });
      const last = keys[keys.length - 1];
      if (array) {
        let list = target[last];
        if (list === undefined) { list = []; arraysOfTables.add(list); target[last] = list; }
        if (!Array.isArray(list) || !arraysOfTables.has(list)) fail("conflicting array of tables");
        const entry = newTable();
        explicit.add(entry);
        list.push(entry);
        target = entry;
      } else {
        let entry = target[last];
        if (entry === undefined) { entry = newTable(); target[last] = entry; }
        if (entry === null || typeof entry !== "object" || Array.isArray(entry) || entry.scalar !== undefined) fail("conflicting table");
        if (explicit.has(entry) || closed.has(entry) || dotted.has(entry)) fail("table defined twice");
        explicit.add(entry);
        target = entry;
      }
      current = target;
      endOfLine();
      continue;
    }
    const keys = parseKeyPath(headerDepth);
    skipWs();
    if (text[i] !== "=") fail("expected =");
    i += 1;
    const value = parseValue(headerDepth + keys.length);
    assign(current, keys, value);
    endOfLine();
  }
  return root;
}

// ---------------------------------------------------------------- trust identity

function isDirectory(path) { try { return statSync(path).isDirectory(); } catch { return false; } }
function exists(path) { try { lstatSync(path); return true; } catch { return false; } }

function gitMetadataFile(path) {
  let link, stat;
  try { link = lstatSync(path); stat = statSync(path); } catch { return null; }
  if (!stat.isFile() || link.isSymbolicLink() || stat.size > MAX_GIT_METADATA_BYTES) return null;
  try {
    const bytes = readFileSync(path);
    return bytes.length <= MAX_GIT_METADATA_BYTES ? bytes.toString("utf8").trim() : null;
  } catch { return null; }
}

function readGitdirPointer(file) {
  const content = gitMetadataFile(file);
  if (content === null || !content.startsWith("gitdir:")) return null;
  const target = content.slice("gitdir:".length).trim();
  return target === "" ? null : absoluteAgainst(dirname(file), target);
}

function canonical(path) { try { return realpathSync.native(path); } catch { return null; } }

/**
 * Mirrors resolve_root_git_project_for_trust. Returns { root, original } (the trust root with the
 * spelling Codex derives), { root: null } for a directory outside any repository, or { error }.
 */
function resolveTrustRoot(cwd) {
  let base = isDirectory(cwd) ? cwd : dirname(cwd);
  let candidate;
  for (;;) {
    candidate = null;
    for (let dir = base; ; dir = dirname(dir)) {
      if (exists(join(dir, ".git"))) { candidate = dir; break; }
      if (dirname(dir) === dir) break;
    }
    if (candidate === null) return { root: null };
    const dotGit = join(candidate, ".git");
    let stat;
    try { stat = statSync(dotGit); } catch { return { error: "the .git entry could not be inspected" }; }
    if (!stat.isDirectory() || exists(join(dotGit, "HEAD"))) break;
    const parent = dirname(candidate);
    if (parent === candidate) return { error: "no usable git directory was found" };
    base = parent;
  }

  const dotGit = join(candidate, ".git");
  if (isDirectory(dotGit)) return { root: candidate, original: candidate };

  const gitDir = readGitdirPointer(dotGit);
  if (gitDir === null) return { error: "the .git file is not a valid gitdir pointer" };
  let gitDirLink;
  try { gitDirLink = lstatSync(gitDir); } catch { return { error: "the linked worktree git directory does not exist" }; }
  if (gitDirLink.isSymbolicLink() || !isDirectory(gitDir)) return { error: "the linked worktree git directory is not a plain directory" };

  const canonicalGitDir = canonical(gitDir);
  if (canonicalGitDir === null) return { error: "the linked worktree git directory could not be canonicalized" };
  const worktreesDir = dirname(canonicalGitDir);
  if (basename(worktreesDir) !== "worktrees") return { error: "the .git pointer does not target a worktrees entry" };
  const commonDir = dirname(worktreesDir);
  const worktreeGitdir = gitMetadataFile(join(canonicalGitDir, "gitdir"));
  const commondirText = gitMetadataFile(join(canonicalGitDir, "commondir"));
  if (!worktreeGitdir || !commondirText) return { error: "the worktree registration files are missing or unreadable" };
  const registeredDotGit = absoluteAgainst(canonicalGitDir, worktreeGitdir);
  if (basename(registeredDotGit) !== ".git") return { error: "the worktree registration does not name a .git entry" };
  const registeredCheckout = canonical(dirname(registeredDotGit));
  const checkout = canonical(candidate);
  const linkedCommon = canonical(absoluteAgainst(canonicalGitDir, commondirText));
  if (!registeredCheckout || !checkout || !linkedCommon || registeredCheckout !== checkout || linkedCommon !== commonDir) {
    return { error: "the worktree registration does not point back to this checkout" };
  }

  const mainRoot = dirname(dirname(dirname(gitDir)));
  const mainDotGit = join(mainRoot, ".git");
  const mainGitDir = isDirectory(mainDotGit) ? mainDotGit : readGitdirPointer(mainDotGit);
  if (!mainGitDir || canonical(mainGitDir) !== commonDir) return { error: "the main checkout does not own the worktree common directory" };
  return { root: canonical(mainRoot) ?? mainRoot, original: mainRoot };
}

const unique = (values) => [...new Set(values.filter((value) => typeof value === "string" && value !== ""))];

/** Bounded, non-blocking read of the config: a regular file (a symlink to one is fine) of at most MAX_CONFIG_BYTES. */
function readConfigText(file) {
  let stat;
  try { stat = statSync(file); } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      if (exists(file)) return { unknown: "the Codex config is a link whose target does not exist" }; // lstat sees the link itself
      return { missing: true };
    }
    return { unknown: `the Codex config could not be inspected (${error?.code ?? "error"})` };
  }
  if (!stat.isFile()) return { unknown: "the Codex config is not a regular file" };
  if (stat.size > MAX_CONFIG_BYTES) return { unknown: `the Codex config is larger than ${MAX_CONFIG_BYTES} bytes` };
  let fd;
  try { fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK); } catch (error) {
    if (error?.code === "ENOENT") return { missing: true };
    return { unknown: `the Codex config could not be opened (${error?.code ?? "error"})` };
  }
  try {
    const opened = fstatSync(fd); // the entry may have been swapped after the stat: check what was actually opened
    if (!opened.isFile() || opened.size > MAX_CONFIG_BYTES) return { unknown: "the Codex config changed while it was being read" };
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0, count;
    while (length < buffer.length && (count = readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += count;
    if (length > opened.size) return { unknown: "the Codex config grew while it was being read" };
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)) };
  } catch (error) {
    return { unknown: `the Codex config could not be read (${error?.code ?? "invalid text"})` };
  } finally { try { closeSync(fd); } catch { /* nothing to release */ } }
}

function readProjects(codexHome) {
  const read = readConfigText(`${codexHome}/config.toml`);
  if (read.missing) return { projects: null };
  if (read.unknown) return { unknown: read.unknown };
  let document;
  try { document = parseToml(read.text); } catch (error) {
    if (error instanceof TomlError) return { unknown: `the Codex config is not readable TOML (${error.message})` };
    throw error;
  }
  const { projects } = document;
  if (projects === undefined) return { projects: null };
  if (projects === null || typeof projects !== "object" || Array.isArray(projects) || projects.scalar !== undefined) {
    return { unknown: "the projects entry of the Codex config is not a table" };
  }
  return { projects };
}

/**
 * Evaluates the trust state of `cwd` against the user's Codex config without writing anything.
 * @returns {{status:"decision",trustLevel:"trusted"|"untrusted",key:string}
 *   | {status:"none",keys:string[]}
 *   | {status:"unknown",reason:string}
 *   | {status:"skipped",reason:string}}
 */
export function resolveCodexTrust({ cwd, env = process.env, ignoreUserConfig = false }) {
  // An omitted cwd is the directory the child inherits: the current directory of this process. Anything else that is not a
  // non-empty string is invalid input and is refused.
  let requested = cwd;
  if (requested === undefined || requested === null) {
    try { requested = process.cwd(); } catch (error) {
      return { status: TRUST_STATUS.UNKNOWN, reason: `the current directory could not be resolved (${error?.code ?? "error"})` };
    }
  } else if (typeof requested !== "string" || requested === "") {
    return { status: TRUST_STATUS.UNKNOWN, reason: "the launch cwd is not a non-empty path" };
  }
  let physical;
  try { physical = canonicalDirectory(requested); } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return { status: TRUST_STATUS.SKIPPED, reason: "the launch cwd does not exist, so Codex cannot start there" };
    }
    return { status: TRUST_STATUS.UNKNOWN, reason: `the launch cwd could not be resolved (${error?.code ?? "error"})` };
  }

  const identity = resolveTrustRoot(physical);
  if (identity.error) return { status: TRUST_STATUS.UNKNOWN, reason: `the git trust root could not be resolved: ${identity.error}` };
  // The child's working directory is the physical (canonical) one, so that is the only cwd spelling Codex can see: an alias
  // spelling of the cwd is never consulted. The root is read in the canonical spelling and in the spelling Codex derives from a
  // linked worktree's gitdir pointer (lookup tries canonical first, then original).
  const cwdKeys = [physical];
  const rootKeys = identity.root === null ? [] : unique([identity.root, identity.original]);
  const effectiveKey = identity.root === null ? physical : identity.root;

  // ignoreUserConfig: Codex never loads the user config, so no decision of that file can apply to the launch.
  const childEnv = finalizeCodexEnvironment(env, physical);
  const { projects, unknown } = ignoreUserConfig ? { projects: null } : readProjects(resolveCodexHomeDir(childEnv, physical));
  if (unknown) return { status: TRUST_STATUS.UNKNOWN, reason: unknown };
  if (projects) {
    for (const key of [...cwdKeys, ...rootKeys]) {
      if (!(key in projects)) continue;
      const entry = projects[key];
      if (entry === null || typeof entry !== "object" || Array.isArray(entry) || entry.scalar !== undefined) {
        return { status: TRUST_STATUS.UNKNOWN, reason: `the projects entry for ${key} is not a table` };
      }
      const level = entry.trust_level;
      // An entry without trust_level still wins the lookup: when it is the cwd entry it shadows the root, so it is the key to override.
      if (level === undefined) return { status: TRUST_STATUS.NONE, keys: [cwdKeys.includes(key) ? key : effectiveKey], cwd: physical, env: childEnv };
      if (level === "trusted" || level === "untrusted") return { status: TRUST_STATUS.DECISION, trustLevel: level, key, cwd: physical, env: childEnv };
      return { status: TRUST_STATUS.UNKNOWN, reason: `the trust_level of ${key} is not "trusted" or "untrusted"` };
    }
  }
  return { status: TRUST_STATUS.NONE, keys: [effectiveKey], cwd: physical, env: childEnv };
}

function tomlBasicString(value) {
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0);
    if (char === '"') out += '\\"';
    else if (char === "\\") out += "\\\\";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += char;
  }
  return `${out}"`;
}

export class CodexTrustUnknownError extends Error {
  constructor(reason) {
    super(`Codex launch refused: the trust state of this project is unknown (${reason}). Kairo did not assume trust and nothing was launched. Fix or remove the Codex config at its location, or decide trust for the project explicitly, then retry.`);
    this.name = "CodexTrustUnknownError";
    this.code = "CODEX_TRUST_UNKNOWN";
  }
}

/**
 * Global Codex flags to prepend to the argv: `["-c", "projects={...}"]` or `[]`. The projects table
 * is passed whole as ONE element because Codex splits `-c` keys on every dot with no quote handling
 * (config/src/overrides.rs apply_toml_override), so a quoted path key can only travel inside the value.
 * The CLI layer MERGES into the user's projects table (config/src/merge.rs merge_toml_values), so other
 * projects and settings are kept. `ignoreUserConfig` launches never read the user's decisions, so they
 * always get the override on the trust root (Codex would otherwise write, or overwrite, the entry).
 * @throws {CodexTrustUnknownError} when the trust state cannot be established.
 */
export function buildCodexTrustOverrideArgs(options = {}) {
  return prepareCodexTrust(options).args;
}

/**
 * Same decision as buildCodexTrustOverrideArgs, plus what the launch must use so the lookup and the child agree by construction:
 * the canonical directory (a chdir to the given cwd, or the current directory when none is given, with links resolved
 * component by component and no lexical normalization) and the finalized child environment (a set CODEX_HOME made absolute).
 * A cwd that does not exist is returned as given, with the environment as given (nothing can start there).
 * @returns {{ args: string[], cwd: string|undefined, env: object }}
 */
export function prepareCodexTrust({ cwd, env = process.env, ignoreUserConfig = false } = {}) {
  const trust = resolveCodexTrust({ cwd, env, ignoreUserConfig });
  if (trust.status === TRUST_STATUS.SKIPPED) return { args: [], cwd, env };
  if (trust.status === TRUST_STATUS.UNKNOWN) throw new CodexTrustUnknownError(trust.reason);
  // The canonical directory is what the child must be started in, so the looked-up directory and the child's are the same.
  const args = trust.status === TRUST_STATUS.DECISION ? [] : ["-c", formatCodexTrustOverride(trust.keys)];
  return { args, cwd: trust.cwd, env: trust.env };
}

/** The one shape of the override value: `projects={"<abs path>"={trust_level="untrusted"}[,...]}`. */
export function formatCodexTrustOverride(keys) {
  return `projects={${keys.map((key) => `${tomlBasicString(key)}={trust_level="untrusted"}`).join(",")}}`;
}


/**
 * Structural predicate for a `-c` value: true only for a value the builder can emit, that is a projects table with one or two
 * absolute path that is its own canonical form (realpath equal to itself), holding exactly `trust_level = "untrusted"`. The value is parsed as TOML and then must equal the
 * builder's own formatting of the parsed keys, so no other spelling, key, entry count or trailing text is accepted.
 */
export function isCodexTrustOverrideValue(value) {
  if (typeof value !== "string" || !value.startsWith("projects=")) return false;
  let document;
  try { document = parseToml(value); } catch (error) {
    if (error instanceof TomlError) return false;
    throw error;
  }
  if (Object.keys(document).join() !== "projects") return false;
  const { projects } = document;
  if (projects === null || typeof projects !== "object" || Array.isArray(projects) || projects.scalar !== undefined) return false;
  const keys = Object.keys(projects);
  if (keys.length !== 1 || !isAbsolute(keys[0]) || canonical(keys[0]) !== keys[0]) return false;
  for (const key of keys) {
    const entry = projects[key];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).join() !== "trust_level" || entry.trust_level !== "untrusted") return false;
  }
  return formatCodexTrustOverride(keys) === value;
}
