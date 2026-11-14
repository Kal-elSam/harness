// Shared bring-your-own provider key storage, resolution, status,
// explicit check and removal. The key is the user's own and is unrelated to
// the Claude or Codex subscriptions that run work. Kairo ships no key.
//
// Storage: one file inside the Kairo home configuration directory
// (<home>/.harness/secrets/artificial-analysis.key) in a private directory.
// POSIX: file 0600, directory 0700, both owned by the current user. A 0600
// file is not encryption. Windows: mode bits and ownership are not enforced
// by the OS model, so only symbolic-link, regular-file and git-repository
// checks apply there.
//
// Location rule (POSIX), checked before every read, write and removal:
// 1. Lexical walk from the filesystem root down to the key directory. A symbolic
//    link is accepted only ABOVE the Kairo home (the user home directory the
//    Kairo home lives in) and only when root owns it (macOS /var, /tmp, /etc).
//    The user home itself, its .harness directory and secrets directory must be
//    real directories: a link there, or a link owned by anyone but root above
//    them, is something the user or another account could have planted.
// 2. The real (realpath) chain from the deepest existing directory to the
//    filesystem root: every directory must be a real directory owned by the
//    current user or by root and not writable by group or others. One exception:
//    a sticky directory owned by root (such as /tmp) is accepted as an ancestor
//    above the Kairo home, never as the Kairo home or the secrets directory.
// 3. The key file is opened without following links and validated on the open
//    descriptor (regular file, owner, mode) before it is read from that same
//    descriptor. The directory used by the atomic write is opened the same way
//    and must still be the validated directory after the write.
// 4. No location at or under a git work tree or a bare repository layout.
// Node has no openat, so ancestors are checked by path; rule 2 closes that gap
// because only the owner or root could swap one.

import { constants, lstatSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { dirname, join, parse, resolve } from "node:path";
import { formatCliCommand } from "../brand/cli.js";
import { harnessHomePaths } from "../paths.js";
import { writeAtomicText } from "../runtime/write-atomic-json.js";

/** Build provider key operations over one shared set of storage safeguards. */
export function createKeyStore({
  envName: AA_KEY_ENV, fileName: KEY_FILE_NAME, displayPath: DISPLAY_KEY_PATH,
  checkUrl: AA_FREE_MODELS_URL, providerName, command, errorName,
  headers = key => ({ "x-api-key": key }), method = null,
  attribution = null, safeTransportErrors = false, rateLimitedMessage = null
}) {
  const DEFAULT_CHECK_TIMEOUT_MS = 8000;
  class AaKeyError extends Error {
    constructor(code, message) {
      super(message);
      this.name = `${errorName}`;
      this.code = code;
    }
  }

  /** Replace every occurrence of the secret in any string inside value. */
  function redact(value, key) {
    if (typeof value === "string") return key ? value.split(key).join("[redacted]") : value;
    if (Array.isArray(value)) return value.map(item => redact(item, key));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, key)]));
    return value;
  }

  function isWellFormedKey(value) {
    return typeof value === "string" && /^[\x21-\x7e]{8,256}$/.test(value);
  }

  function aaKeyPaths(homeDir) {
    const { root } = harnessHomePaths(homeDir);
    const dir = join(root, "secrets");
    return { root, dir, file: join(dir, KEY_FILE_NAME) };
  }

  const isPosix = deps => (deps.platform ?? process.platform) !== "win32";
  const currentUid = deps => deps.uid ?? (typeof process.getuid === "function" ? process.getuid() : null);

  async function lstatOrNull(fs, path) {
    try { return await fs.lstat(path); }
    catch (error) { if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null; throw error; }
  }

  function unsafe(message) {
    return new AaKeyError("unsafe_location", message);
  }

  async function gitLayout(fs, dir) {
    if (await lstatOrNull(fs, join(dir, ".git"))) return "work tree";
    const [head, objects, refs] = await Promise.all(["HEAD", "objects", "refs"].map(name => lstatOrNull(fs, join(dir, name))));
    return head && objects && refs ? "bare repository" : null;
  }

  async function assertNotInGitRepository(fs, dir) {
    let probe = dir;
    while (!(await lstatOrNull(fs, probe))) {
      const parent = dirname(probe);
      if (parent === probe) return;
      probe = parent;
    }
    let current = await fs.realpath(probe);
    for (;;) {
      const layout = await gitLayout(fs, current);
      if (layout) {
        throw unsafe(`Refusing to use the key location: it resolves inside a git repository (${layout} at ${current}). Move the Kairo home outside any repository.`);
      }
      const parent = dirname(current);
      if (parent === current || current === parse(current).root) return;
      current = parent;
    }
  }

  function pathPrefixes(path) {
    const out = [];
    let current = path;
    for (;;) {
      out.unshift(current);
      const parent = dirname(current);
      if (parent === current) return out;
      current = parent;
    }
  }

  /** Rules 1 and 2 of the location rule above. Never creates anything. */
  async function assertSafeAncestry(fs, homeDir, posix, uid) {
    const lexicalHome = resolve(homeDir);
    const { root, dir } = aaKeyPaths(lexicalHome);
    const prefixes = pathPrefixes(lexicalHome);
    const levels = [...prefixes, root, dir];
    const strictFrom = prefixes.length - 1; // index of the user home directory
    let deepest = null;
    let strictCount = 0;
    for (const [index, path] of levels.entries()) {
      const stat = await lstatOrNull(fs, path);
      if (!stat) break;
      deepest = path;
      if (index >= strictFrom) strictCount += 1;
      if (!stat.isSymbolicLink()) continue;
      if (index >= strictFrom) throw unsafe(`Refusing to use the key location: ${path} is a symbolic link. Use a real directory for the Kairo home.`);
      if (posix && stat.uid !== 0) {
        throw unsafe(`Refusing to use the key location: ${path} is a symbolic link not owned by root. Point the Kairo home at the real directory path instead.`);
      }
    }
    if (!deepest) return;
    const chain = pathPrefixes(await fs.realpath(deepest)).reverse();
    for (const [index, path] of chain.entries()) {
      const stat = await lstatOrNull(fs, path);
      if (!stat) throw unsafe(`Refusing to use the key location: ${path} disappeared while it was checked.`);
      if (stat.isSymbolicLink()) throw unsafe(`Refusing to use the key location: ${path} is a symbolic link. Use a real directory for the Kairo home.`);
      if (!stat.isDirectory()) throw unsafe(`Refusing to use the key location: ${path} is not a directory.`);
      if (!posix) continue;
      if (uid != null && stat.uid !== uid && stat.uid !== 0) throw unsafe(`Refusing to use the key location: ${path} is owned by another user.`);
      if ((stat.mode & 0o022) === 0) continue;
      const stickyRootAncestor = index >= strictCount && (stat.mode & 0o1000) !== 0 && stat.uid === 0;
      if (!stickyRootAncestor) {
        throw unsafe(`Refusing to use the key location: ${path} is writable by group or others. Fix with: chmod go-w "${path}"`);
      }
    }
  }

  /** Throws AaKeyError("unsafe_location") unless directory and file are safe. Never creates anything. */
  async function assertSafeLocation(homeDir, deps, { forWrite = false } = {}) {
    const fs = deps.fs ?? fsp;
    const posix = isPosix(deps);
    const uid = currentUid(deps);
    const { dir, file } = aaKeyPaths(homeDir);
    await assertNotInGitRepository(fs, dir);
    // A read or removal with no secrets directory has nothing to protect or touch.
    if (forWrite || (await lstatOrNull(fs, dir))) await assertSafeAncestry(fs, homeDir, posix, uid);
    const dirStat = await lstatOrNull(fs, dir);
    if (dirStat) {
      if (dirStat.isSymbolicLink()) throw unsafe(`Refusing to use ${dirDisplay()}: it is a symbolic link.`);
      if (!dirStat.isDirectory()) throw unsafe(`Refusing to use ${dirDisplay()}: it is not a directory.`);
      if (posix && uid != null && dirStat.uid !== uid) throw unsafe(`Refusing to use ${dirDisplay()}: it is owned by another user.`);
      if (posix && (dirStat.mode & 0o077) !== 0) throw unsafe(`Refusing to use ${dirDisplay()}: it is accessible to group or others. Fix with: chmod 700 <that directory>`);
    }
    const fileStat = dirStat ? await lstatOrNull(fs, file) : null;
    if (fileStat) {
      if (fileStat.isSymbolicLink()) throw unsafe(`Refusing to use ${DISPLAY_KEY_PATH}: it is a symbolic link.`);
      if (!fileStat.isFile()) throw unsafe(`Refusing to use ${DISPLAY_KEY_PATH}: it is not a regular file.`);
      if (posix && uid != null && fileStat.uid !== uid) throw unsafe(`Refusing to use ${DISPLAY_KEY_PATH}: it is owned by another user.`);
      if (posix && (fileStat.mode & 0o077) !== 0) throw unsafe(`Refusing to read ${DISPLAY_KEY_PATH}: it grants group or other permissions. Fix with: chmod 600 <that file>`);
    }
    return { dirStat, fileStat };
  }

  const dirDisplay = () => "~/.harness/secrets";
  const sameObject = (a, b) => a && b && a.ino === b.ino && a.dev === b.dev;
  const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

  /**
   * Open the key file without following links and validate the open descriptor
   * (rule 3). Returns null when the file does not exist. The caller closes the
   * handle. checked is the lstat taken by assertSafeLocation: the descriptor must
   * be that same file.
   */
  async function openKeyFile(fs, file, checked, deps) {
    let handle;
    try {
      handle = await fs.open(file, constants.O_RDONLY | NO_FOLLOW);
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      if (error?.code === "ELOOP") throw unsafe(`Refusing to use ${DISPLAY_KEY_PATH}: it is a symbolic link (it changed after it was checked).`);
      throw error;
    }
    try {
      const stat = await handle.stat();
      const posix = isPosix(deps);
      const uid = currentUid(deps);
      if (!stat.isFile()) throw unsafe(`Refusing to use ${DISPLAY_KEY_PATH}: it is not a regular file.`);
      if (posix && uid != null && stat.uid !== uid) throw unsafe(`Refusing to use ${DISPLAY_KEY_PATH}: it is owned by another user.`);
      if (posix && (stat.mode & 0o077) !== 0) throw unsafe(`Refusing to read ${DISPLAY_KEY_PATH}: it grants group or other permissions. Fix with: chmod 600 <that file>`);
      if (posix && checked && !sameObject(stat, checked)) throw unsafe(`Refusing to use ${DISPLAY_KEY_PATH}: it changed after it was checked.`);
      return { handle, stat };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  async function readStoredKey(homeDir, deps) {
    const fs = deps.fs ?? fsp;
    const { fileStat } = await assertSafeLocation(homeDir, deps);
    if (!fileStat) return null;
    const opened = await openKeyFile(fs, aaKeyPaths(homeDir).file, fileStat, deps);
    if (!opened) return null;
    let text;
    try {
      text = opened.stat.size > 4096 ? "" : (await opened.handle.readFile("utf8")).trim();
    } finally {
      await opened.handle.close().catch(() => {});
    }
    if (!isWellFormedKey(text)) {
      throw new AaKeyError("malformed_file", `The stored key file ${DISPLAY_KEY_PATH} does not hold a well-formed key. Replace it with: ${formatCliCommand(`${command} set`)}`);
    }
    return text;
  }

  /**
   * One resolution function for every consumer: a well-formed environment value
   * wins, then the stored file, then none. Never returns the key to anything
   * that reports: callers that print use describeKeyStatus.
   */
  async function resolveArtificialAnalysisKey({ homeDir, env = process.env, ...deps } = {}) {
    const raw = env?.[AA_KEY_ENV];
    let envIgnored = null;
    if (typeof raw === "string") {
      const value = raw.trim();
      if (isWellFormedKey(value)) return { key: value, source: "environment", envIgnored: null, problem: null };
      envIgnored = value.length === 0 ? "blank" : "malformed";
    }
    if (!homeDir) return { key: null, source: "none", envIgnored, problem: null };
    try {
      const key = await readStoredKey(homeDir, deps);
      if (key) return { key, source: "file", envIgnored, problem: null };
      return { key: null, source: "none", envIgnored, problem: null };
    } catch (error) {
      const problem = error instanceof AaKeyError ? error.message : `The key file could not be read (${error?.code ?? "error"}).`;
      return { key: null, source: "none", envIgnored, problem };
    }
  }

  /** Safe to print: source and a configured flag only. */
  async function describeKeyStatus({ homeDir, env = process.env, ...deps } = {}) {
    const resolved = await resolveArtificialAnalysisKey({ homeDir, env, ...deps });
    return {
      configured: resolved.key != null,
      source: resolved.source,
      envIgnored: resolved.envIgnored,
      problem: resolved.problem,
      path: DISPLAY_KEY_PATH,
      ...(attribution ? { attribution } : {})
    };
  }

  function formatKeyStatusLines(status) {
    const lines = [status.configured
      ? `${providerName} key: configured (source: ${status.source})`
      : `${providerName} key: not configured`];
    if (status.envIgnored) {
      lines.push(`${AA_KEY_ENV} is set but ${status.envIgnored === "blank" ? "blank" : "not a well-formed key"}; it is ignored.`);
    }
    if (status.problem) lines.push(`Stored key unusable: ${status.problem}`);
    if (!status.configured) {
      lines.push(`Degraded mode: no live ${providerName} data. Rankings show cached data with its age, or unknown.`);
      lines.push(`Add your own key with: ${formatCliCommand(`${command} set`)}`);
    }
    if (attribution) lines.push(attribution);
    return lines;
  }

  /**
   * The single setup-preview line. It avoids the word "configured" on purpose:
   * existing setup output checks use that word as the end-of-run marker.
   */
  function formatSetupKeyLine(status) {
    if (status.problem) return `${providerName} key: stored key unusable (${status.problem})`;
    return status.configured
      ? `${providerName} key: set (source: ${status.source})`
      : `${providerName} key: none yet (optional; add your own later with: ${formatCliCommand(`${command} set`)})`;
  }

  /**
   * One line for uninstall output, or null when no key file exists. Path only:
   * never reads the file, never prints the key, never deletes anything.
   */
  function storedKeyKeptNotice({ homeDir, dryRun = false, platform = process.platform } = {}) {
    const { file } = aaKeyPaths(homeDir);
    let present = false;
    try { lstatSync(file); present = true; } catch { /* absent or unreadable location: say nothing */ }
    if (!present) return null;
    const remove = platform === "win32" ? `del "${file}"` : `rm "${file}"`;
    return `A stored ${providerName} key ${dryRun ? "would be kept" : "was kept"} at ${file}. Delete it by hand with: ${remove}`;
  }

  /** One informational doctor check; never a failing status. */
  async function artificialAnalysisKeyDoctorCheck({ homeDir, env = process.env, ...deps } = {}) {
    const status = await describeKeyStatus({ homeDir, env, ...deps });
    const detail = [formatKeyStatusLines(status)[0].replace(`${providerName} key: `, ""),
      ...(status.envIgnored ? [`${AA_KEY_ENV} ignored (${status.envIgnored})`] : []),
      ...(status.problem ? [`stored key unusable: ${status.problem}`] : []),
      ...(status.configured ? [] : [`optional; add one with ${formatCliCommand(`${command} set`)}`])].join("; ");
    return { name: "artificial analysis key", status: status.problem ? "warning" : "ok", category: "intelligence", detail };
  }

  async function ensurePrivateDirectory(homeDir, deps) {
    const fs = deps.fs ?? fsp;
    const { root, dir } = aaKeyPaths(homeDir);
    if (!(await lstatOrNull(fs, dir))) {
      await fs.mkdir(root, { recursive: true });
      await fs.mkdir(dir, { mode: 0o700 });
      if (isPosix(deps)) await fs.chmod(dir, 0o700);
    }
    await assertSafeLocation(homeDir, deps, { forWrite: true });
  }

  /**
   * Rule 3 for the directory the atomic write uses: open it without following
   * links and require the descriptor to be the directory that was just validated.
   * Returns a handle to close, or null where directories cannot be opened (Windows).
   */
  async function openWriteDirectory(fs, dir, deps) {
    if (!isPosix(deps)) return null;
    const checked = await lstatOrNull(fs, dir);
    const handle = await fs.open(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | NO_FOLLOW);
    try {
      const stat = await handle.stat();
      const uid = currentUid(deps);
      if (!stat.isDirectory() || (uid != null && stat.uid !== uid) || (stat.mode & 0o077) !== 0 || !sameObject(stat, checked)) {
        throw unsafe(`Refusing to use ${dirDisplay()}: it changed after it was checked.`);
      }
      return { handle, checked };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  /** Store or replace the key atomically. Throws AaKeyError with a message that never holds the key. */
  async function storeKey({ homeDir, key, ...deps }) {
    const value = typeof key === "string" ? key.trim() : "";
    if (!isWellFormedKey(value)) {
      throw new AaKeyError("malformed", "The key is not well-formed (expected 8 to 256 printable characters without spaces). Nothing was stored.");
    }
    const fs = deps.fs ?? fsp;
    const { file, dir } = aaKeyPaths(homeDir);
    const before = await assertSafeLocation(homeDir, deps, { forWrite: true });
    await ensurePrivateDirectory(homeDir, deps);
    const open = deps.open ?? fs.open;
    const writeDeps = {
      // writeAtomicFile opens the temporary file 0644; the key is never written world-readable.
      open: (path, flags, _mode) => open(path, flags, 0o600),
      ...(deps.rename ? { rename: deps.rename } : {}),
      ...(deps.unlink ? { unlink: deps.unlink } : {})
    };
    const directory = await openWriteDirectory(fs, dir, deps);
    try {
      try {
        await writeAtomicText(file, `${value}\n`, writeDeps);
      } catch (error) {
        throw new AaKeyError("write_failed", `Could not write the key file (${error?.code ?? "write error"}). The previous key, if any, is unchanged.`);
      }
      if (directory && !sameObject(await lstatOrNull(fs, dir), directory.checked)) {
        throw unsafe(`${dirDisplay()} changed while the key was written. Check that directory and run the command again.`);
      }
    } finally {
      await directory?.handle.close().catch(() => {});
    }
    return { path: DISPLAY_KEY_PATH, replaced: Boolean(before.fileStat) };
  }

  async function removeKey({ homeDir, env = process.env, ...deps }) {
    const fs = deps.fs ?? fsp;
    const { fileStat } = await assertSafeLocation(homeDir, deps, { forWrite: true });
    const raw = env?.[AA_KEY_ENV];
    const envStillSet = typeof raw === "string" && raw.trim().length > 0;
    if (!fileStat) return { removed: false, envStillSet };
    const { file } = aaKeyPaths(homeDir);
    // Validate on a no-follow descriptor, then unlink only the object that was validated.
    const opened = await openKeyFile(fs, file, fileStat, deps);
    if (!opened) return { removed: false, envStillSet };
    await opened.handle.close().catch(() => {});
    if (isPosix(deps) && !sameObject(await lstatOrNull(fs, file), opened.stat)) {
      throw unsafe(`Refusing to remove ${DISPLAY_KEY_PATH}: it changed after it was checked.`);
    }
    try {
      await fs.unlink(file);
    } catch (error) {
      throw new AaKeyError("remove_failed", `Could not remove the key file (${error?.code ?? "error"}).`);
    }
    return { removed: true, envStillSet };
  }

  const FAILURES = {
    no_key: () => `No ${providerName} key is configured. Add your own with: ${formatCliCommand(`${command} set`)}`,
    unauthorized: () => "The service rejected the key (HTTP 401 unauthorized): it is invalid, revoked or mistyped. Replace it with: " + formatCliCommand(`${command} set`),
    forbidden: () => `The service rejected the key (HTTP 403 forbidden): the key is valid but has no access to this API. Check your ${providerName} account and plan.`,
    rate_limited: () => rateLimitedMessage ?? "The service rate limited the request (HTTP 429). The key may be fine: the free API has a daily request limit. Try again later.",
    unavailable: detail => `The service or the network was unavailable (${detail}). The key was not validated. Try again later.`,
    unexpected: detail => `The service gave an unexpected answer (${detail}). The key was not validated.`
  };

  /**
   * Explicit validation: the only network call this module makes. fetchImpl is
   * injectable. The result never carries the key.
   */
  async function checkKey({ homeDir, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_CHECK_TIMEOUT_MS, ...deps } = {}) {
    const resolved = await resolveArtificialAnalysisKey({ homeDir, env, ...deps });
    const key = resolved.key;
    const fail = (kind, message, status = null) => ({ ok: false, kind, status, source: resolved.source, message: redact(message, key) });
    if (!key) return fail("no_key", FAILURES.no_key() + (resolved.problem ? ` (${resolved.problem})` : ""));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let reply;
      try {
        // redirect "manual": the key header must never follow a redirect to another origin.
        reply = await fetchImpl(AA_FREE_MODELS_URL, { ...(method ? { method } : {}), headers: headers(key), signal: controller.signal, redirect: "manual" });
      } catch (error) {
        const reason = error?.name === "AbortError" ? "timeout" : (safeTransportErrors ? "network error" : redact(String(error?.code ?? error?.message ?? "network error"), key));
        return fail("unavailable", FAILURES.unavailable(reason));
      }
      const status = reply?.status;
      if (reply?.type === "opaqueredirect" || (status >= 300 && status < 400)) return fail("unexpected", FAILURES.unexpected("a redirect was refused"), status);
      if (status === 401) return fail("rejected", FAILURES.unauthorized(), status);
      if (status === 403) return fail("rejected", FAILURES.forbidden(), status);
      if (status === 429) return fail("rate_limited", FAILURES.rate_limited(), status);
      if (status >= 500) return fail("unavailable", FAILURES.unavailable(`HTTP ${status}`), status);
      if (!reply?.ok) return fail("unexpected", FAILURES.unexpected(`HTTP ${status}`), status);
      let payload;
      try { payload = await reply.json(); } catch { return fail("unexpected", FAILURES.unexpected("the body was not valid JSON"), status); }
      if (!Array.isArray(payload?.data)) return fail("unexpected", FAILURES.unexpected("the body had no model list"), status);
      return { ok: true, kind: "ok", status, source: resolved.source, message: `The ${providerName} key was accepted (source: ${resolved.source}).` };
    } finally {
      clearTimeout(timer);
    }
  }

  const MAX_INPUT_BYTES = 1024;

  /** Read the key from standard input, or from a hidden prompt on a terminal. Never from arguments. */
  async function readKeyFromInput({ stdin = process.stdin, stdout = process.stdout } = {}) {
    if (stdin.isTTY) {
      stdout.write(`${providerName} API key (input hidden): `);
      const value = await new Promise((resolveKey, reject) => {
        let buffer = "";
        let done = false;
        // One cleanup for every way out: enter, cancel, stream error, end and close.
        const finish = (fn, result) => {
          if (done) return;
          done = true;
          stdin.off("data", onData);
          stdin.off("error", onError);
          stdin.off("end", onClosed);
          stdin.off("close", onClosed);
          try { stdin.setRawMode?.(false); } finally {
            stdin.pause?.();
            stdout.write("\n");
            fn(result);
          }
        };
        const onError = () => finish(reject, new AaKeyError("input_error", "The terminal input failed. Nothing was stored."));
        const onClosed = () => finish(reject, new AaKeyError("input_closed", "The input ended before a key was entered. Nothing was stored."));
        const onData = chunk => {
          for (const char of String(chunk)) {
            if (char === "\r" || char === "\n" || char === "\u0004") return finish(resolveKey, buffer);
            if (char === "\u0003") return finish(reject, new AaKeyError("cancelled", "Cancelled. Nothing was stored."));
            if (char === "\u007f" || char === "\b") buffer = buffer.slice(0, -1);
            else if (char >= " ") buffer += char;
            if (buffer.length > MAX_INPUT_BYTES) return finish(reject, new AaKeyError("input_too_large", "The input is too long to be a key. Nothing was stored."));
          }
        };
        stdin.on("error", onError);
        stdin.on("end", onClosed);
        stdin.on("close", onClosed);
        stdin.setRawMode?.(true);
        stdin.resume?.();
        stdin.on("data", onData);
      });
      return requireInput(value);
    }
    const parts = [];
    let bytes = 0;
    for await (const chunk of stdin) {
      const part = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
      bytes += part.length;
      if (bytes > MAX_INPUT_BYTES) {
        throw new AaKeyError("input_too_large", `Standard input is larger than ${MAX_INPUT_BYTES} bytes, far more than a key (at most 256 characters). Nothing was stored.`);
      }
      parts.push(part);
    }
    const text = Buffer.concat(parts).toString("utf8");
    return requireInput(text.split(/\r?\n/).find(line => line.trim().length > 0) ?? "");
  }

  function requireInput(value) {
    const trimmed = String(value).trim();
    if (!trimmed) throw new AaKeyError("empty_input", `No key was provided. Pipe it on standard input or run on a terminal: ${formatCliCommand(`${command} set`)}`);
    return trimmed;
  }

  /** Command entry point for `kairo ${command} <set|status|check|remove>`. Returns { exitCode }. */
  async function runAaKeyCli({
    action = "status", homeDir, env = process.env, stdin = process.stdin, stdout = process.stdout,
    out = line => console.log(line), fetchImpl = globalThis.fetch, json = false, readKey = readKeyFromInput, keyArgument = null, ...deps
  } = {}) {
    const common = { homeDir, env, ...deps };
    if (keyArgument != null) {
      throw new AaKeyError("key_argument", "The key is never accepted as a command-line argument (it would land in shell history). Pipe it on standard input or use the hidden prompt.");
    }
    if (action === "set") {
      const key = await readKey({ stdin, stdout });
      const result = await storeKey({ ...common, key });
      out(`${result.replaced ? "Replaced" : "Stored"} the ${providerName} key at ${result.path} (private file, mode 0600 on POSIX; not encrypted).`);
      if (isWellFormedKey(String(env?.[AA_KEY_ENV] ?? "").trim())) out(`Note: ${AA_KEY_ENV} is set and takes priority over the stored key.`);
      out(`Validate it with: ${formatCliCommand(`${command} check`)}`);
      return { exitCode: 0 };
    }
    if (action === "remove") {
      const result = await removeKey(common);
      out(result.removed ? `Removed the stored ${providerName} key (${DISPLAY_KEY_PATH}).` : `No stored ${providerName} key to remove.`);
      if (result.envStillSet) out(`Reminder: ${AA_KEY_ENV} is still set in your environment and still takes effect. Unset it in your shell.`);
      return { exitCode: 0 };
    }
    if (action === "check") {
      const result = await checkKey({ ...common, fetchImpl });
      if (json) out(JSON.stringify({ ok: result.ok, kind: result.kind, status: result.status, source: result.source, message: result.message }));
      else out(result.message);
      return { exitCode: result.ok ? 0 : 1, result };
    }
    const status = await describeKeyStatus(common);
    if (json) out(JSON.stringify(status));
    else for (const line of formatKeyStatusLines(status)) out(line);
    return { exitCode: 0 };
  }

  return { AaKeyError, redact, isWellFormedKey, aaKeyPaths, resolveArtificialAnalysisKey, describeKeyStatus, formatKeyStatusLines, formatSetupKeyLine, storedKeyKeptNotice, artificialAnalysisKeyDoctorCheck, storeKey, removeKey, checkKey, readKeyFromInput, runAaKeyCli };
}
