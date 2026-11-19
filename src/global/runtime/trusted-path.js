// Trusted executable path rule set, shared by every executable the Claude strict launch pins (node, srt, claude).
//
// The launch hashes or verifies an executable and then execs it BY PATH. There is no fd-exec on macOS, so the window between the check
// and the exec cannot be closed; what can be closed is WHO can use it: nobody but the current user and root may be able to replace the
// file, replace any directory above it, or swap a symlink on the way to it. This function walks every component from `/` to the file
// and refuses the first one that an untrusted local user could write.
//
// Rules, per component (the file, every ancestor directory, every symlink met while resolving the path):
//  (a) the owner is the current user or root (uid 0);
//  (b) not world-writable (mode & 0o002). A sticky bit does not help: /tmp-like directories (1777) still let any local user create
//      or rename entries, so an executable must not live under one;
//  (c) not group-writable (mode & 0o020), EXCEPT root's own group on a root-owned component (uid 0, gid 0, wheel). Shared groups such as
//      staff (gid 20) and admin (gid 80) include other local users on macOS, so a group-writable component of those groups is untrusted;
//  (d) the file itself is a regular file, executable by the user, and neither setuid nor setgid (mode & 0o6000).
// A symlink is judged by its own owner (its mode is meaningless) and by the directory that contains it (an ancestor, checked like any
// other). The target it points to is then walked with the same rules, so a symlink in a trusted directory that points into an untrusted
// directory fails at that untrusted directory.
//
// This is a permission check, not a sandbox: it never changes a permission, never follows a credential and never reads file content.
// It reports a failure as an `UntrustedPathError` (code `untrusted_executable_path`) that names the component and why; the callers turn
// that into their own refusal.

import { accessSync, constants as fsConstants, lstatSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export const UNTRUSTED_EXECUTABLE_PATH = "untrusted_executable_path";
const MAX_SYMLINKS = 40;

export class UntrustedPathError extends Error {
  constructor(message) {
    super(message);
    this.name = "UntrustedPathError";
    this.code = UNTRUSTED_EXECUTABLE_PATH;
  }
}

const octal = (mode) => `0${(mode & 0o7777).toString(8).padStart(3, "0")}`;
const describe = (path, kind, stat) => `${path} (${kind}, mode ${octal(stat.mode)}, uid ${stat.uid}, gid ${stat.gid})`;

function currentUid(deps) {
  if (deps.uid !== undefined) return deps.uid;
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/**
 * Walks `path` (absolute; symlinks are followed and judged) and returns `{ realpath, components }` when every component is trusted.
 * `components` counts every distinct component inspected (directories, symlinks and the file). Test seams: `lstatSync`,
 * `readlinkSync`, `accessSync`, `uid`.
 */
export function assertTrustedExecutablePath(path, deps = {}) {
  const lstat = deps.lstatSync ?? lstatSync;
  const readlink = deps.readlinkSync ?? readlinkSync;
  const access = deps.accessSync ?? accessSync;
  const uid = currentUid(deps);
  if (typeof uid !== "number") throw new UntrustedPathError("the current user id cannot be determined");
  if (typeof path !== "string" || !isAbsolute(path)) throw new UntrustedPathError("the executable path must be absolute");

  const inspect = (component) => {
    try { return lstat(component); } catch { throw new UntrustedPathError(`${component} cannot be inspected`); }
  };
  const seen = new Set();
  const verify = (component, kind, stat, { ownerOnly = false } = {}) => {
    const key = `${kind}:${component}`;
    if (seen.has(key)) return;
    if (stat.uid !== uid && stat.uid !== 0) throw new UntrustedPathError(`${describe(component, kind, stat)} is owned by another user (not the current user or root)`);
    if (!ownerOnly) {
      if (stat.mode & 0o002) {
        const sticky = stat.mode & 0o1000 ? "; the sticky bit does not stop any local user from writing here" : "";
        throw new UntrustedPathError(`${describe(component, kind, stat)} is world-writable (any local user could replace it${sticky})`);
      }
      if ((stat.mode & 0o020) && !(stat.gid === 0 && stat.uid === 0)) {
        throw new UntrustedPathError(`${describe(component, kind, stat)} is group-writable by a shared group (other local users may be members)`);
      }
    }
    seen.add(key);
  };

  let current = "/";
  verify("/", "directory", inspect("/"));
  let pending = path.split("/");
  let links = 0;
  while (pending.length > 0) {
    const name = pending.shift();
    if (name === "" || name === ".") continue;
    if (name === "..") { current = dirname(current); continue; }
    const next = join(current, name);
    const stat = inspect(next);
    if (stat.isSymbolicLink()) {
      links += 1;
      if (links > MAX_SYMLINKS) throw new UntrustedPathError(`${path} crosses too many symbolic links`);
      verify(next, "symlink", stat, { ownerOnly: true });
      let target;
      try { target = readlink(next); } catch { throw new UntrustedPathError(`${next} cannot be read as a symbolic link`); }
      if (typeof target !== "string" || target === "") throw new UntrustedPathError(`${next} is a symbolic link with an empty target`);
      pending = [...target.split("/"), ...pending];
      if (isAbsolute(target)) current = "/";
      continue;
    }
    if (stat.isDirectory()) {
      verify(next, "directory", stat);
      current = next;
      continue;
    }
    // A non-directory with more path after it cannot be walked through.
    if (pending.some((rest) => rest !== "" && rest !== ".")) throw new UntrustedPathError(`${next} is not a directory`);
    current = next;
  }

  const stat = inspect(current);
  if (!stat.isFile()) throw new UntrustedPathError(`${describe(current, "path", stat)} is not a regular file`);
  verify(current, "file", stat);
  if (stat.mode & 0o6000) throw new UntrustedPathError(`${describe(current, "file", stat)} is setuid or setgid`);
  try { access(current, fsConstants.X_OK); } catch { throw new UntrustedPathError(`${describe(current, "file", stat)} is not executable by the current user`); }
  return Object.freeze({ realpath: current, components: seen.size });
}
