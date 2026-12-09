import test, { after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync, accessSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertTrustedExecutablePath, UntrustedPathError, UNTRUSTED_EXECUTABLE_PATH } from "../src/global/runtime/trusted-path.js";

const created = [];
after(() => { for (const dir of created) rmSync(dir, { recursive: true, force: true }); });
const UID = process.getuid();
const S_IFDIR = 0o040000;

function tempDir() {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "kairo-trusted-path-")));
  created.push(dir);
  return dir;
}

// Real filesystem inside `base` (real chmod, real symlinks). Everything above `base` (the host's own temp directories: a sticky 1777
// /tmp on Linux CI, a group-writable one somewhere else) is presented as a root-owned 0755 directory so the result never depends on the
// host. `patch` maps an absolute path to the stat fields to override (uid, gid, mode), the seam for ownership that chown cannot give.
function seam(base, patch = {}) {
  const inside = (path) => path === base || path.startsWith(`${base}/`);
  const lstat = (path) => {
    const real = lstatSync(path);
    const fields = { ...(inside(path) ? {} : { uid: 0, gid: 0, mode: (real.mode & ~0o7777) | 0o755 }), ...(patch[path] ?? {}) };
    return Object.assign(Object.create(Object.getPrototypeOf(real)), real, fields);
  };
  return { lstatSync: lstat, readlinkSync, accessSync, uid: UID };
}

function layout() {
  const base = tempDir();
  const bin = join(base, "a", "b", "bin");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, "tool");
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  for (const dir of [join(base, "a"), join(base, "a", "b"), bin]) chmodSync(dir, 0o755);
  chmodSync(file, 0o755);
  return { base, bin, file, grand: join(base, "a", "b"), top: join(base, "a") };
}

const refused = (path, deps, pattern, label) => assert.throws(() => assertTrustedExecutablePath(path, deps),
  (error) => error instanceof UntrustedPathError && error.code === UNTRUSTED_EXECUTABLE_PATH && pattern.test(error.message), label);

test("a 0755 chain owned by the current user passes and reports the realpath and the component count", () => {
  const l = layout();
  const result = assertTrustedExecutablePath(l.file, seam(l.base));
  assert.equal(result.realpath, l.file);
  assert.ok(result.components >= l.file.split("/").length - 1, "every directory from / plus the file is counted");
  assert.equal(Object.isFrozen(result), true);
});

test("a world-writable file is refused (0777 and 0757) and the reason names the component, the mode, the owner and the group", () => {
  for (const mode of [0o777, 0o757]) {
    const l = layout();
    chmodSync(l.file, mode);
    refused(l.file, seam(l.base), new RegExp(`${l.file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*file, mode 0${mode.toString(8)}, uid ${UID}, gid \\d+.*world-writable`), mode.toString(8));
  }
});

test("a world-writable parent and a world-writable grandparent are refused", () => {
  const l = layout();
  chmodSync(l.bin, 0o777);
  refused(l.file, seam(l.base), /bin.*directory, mode 0777.*world-writable/, "parent");
  chmodSync(l.bin, 0o755);
  chmodSync(l.grand, 0o757);
  refused(l.file, seam(l.base), /directory, mode 0757.*world-writable/, "grandparent");
  chmodSync(l.grand, 0o755);
  assert.equal(assertTrustedExecutablePath(l.file, seam(l.base)).realpath, l.file);
});

test("a group-writable component of a shared group is refused (staff gid 20, admin gid 80), file or directory", () => {
  for (const gid of [20, 80]) {
    const l = layout();
    refused(l.file, seam(l.base, { [l.bin]: { mode: S_IFDIR | 0o775, gid } }), new RegExp(`directory, mode 0775, uid ${UID}, gid ${gid}.*group-writable`), `dir ${gid}`);
    refused(l.file, seam(l.base, { [l.top]: { mode: S_IFDIR | 0o775, gid } }), /group-writable/, `grandparent ${gid}`);
    refused(l.file, seam(l.base, { [l.file]: { mode: 0o100775, gid } }), /file, mode 0775.*group-writable/, `file ${gid}`);
  }
  // A group the current user owns privately is just as untrusted: the rule is any group except root's own on a root-owned component.
  const own = layout();
  refused(own.file, seam(own.base, { [own.bin]: { mode: S_IFDIR | 0o770, gid: 1234 } }), /group-writable/, "private group");
});

test("a group-writable component of root's own group (gid 0) owned by root is accepted; the same bits owned by anyone else are refused", () => {
  const l = layout();
  assert.equal(assertTrustedExecutablePath(l.file, seam(l.base, { [l.top]: { mode: S_IFDIR | 0o775, uid: 0, gid: 0 } })).realpath, l.file);
  refused(l.file, seam(l.base, { [l.top]: { mode: S_IFDIR | 0o775, uid: UID, gid: 0 } }), /group-writable/, "gid 0 but user-owned");
  refused(l.file, seam(l.base, { [l.top]: { mode: S_IFDIR | 0o775, uid: 0, gid: 80 } }), /group-writable/, "root-owned but admin group");
});

test("an owner other than the current user or root is refused, for the file and for any ancestor", () => {
  const l = layout();
  const other = UID === 4242 ? 4243 : 4242;
  refused(l.file, seam(l.base, { [l.file]: { uid: other } }), new RegExp(`file, mode 0755, uid ${other}.*owned by another user`), "file");
  refused(l.file, seam(l.base, { [l.grand]: { uid: other } }), /directory.*owned by another user/, "ancestor");
  // Root-owned components are trusted.
  assert.equal(assertTrustedExecutablePath(l.file, seam(l.base, { [l.file]: { uid: 0 }, [l.bin]: { uid: 0 } })).realpath, l.file);
});

test("a sticky world-writable ancestor (like /tmp, 1777) is refused; a sticky directory that is not world-writable is fine", () => {
  const l = layout();
  refused(l.file, seam(l.base, { [l.top]: { mode: S_IFDIR | 0o1777 } }), /mode 01777.*world-writable.*sticky/, "1777");
  assert.equal(assertTrustedExecutablePath(l.file, seam(l.base, { [l.top]: { mode: S_IFDIR | 0o1755 } })).realpath, l.file);
});

test("a setuid or setgid file is refused", () => {
  for (const [name, mode] of [["setuid", 0o104755], ["setgid", 0o102755]]) {
    const l = layout();
    refused(l.file, seam(l.base, { [l.file]: { mode } }), /setuid or setgid/, name);
  }
});

test("a path that is not a regular, executable file is refused (directory, missing, not executable, through a file, relative)", () => {
  const l = layout();
  refused(l.bin, seam(l.base), /not a regular file/, "directory");
  refused(join(l.bin, "missing"), seam(l.base), /cannot be inspected/, "missing");
  refused(join(l.file, "child"), seam(l.base), /not a directory/, "through a file");
  const plain = join(l.bin, "plain");
  writeFileSync(plain, "x");
  chmodSync(plain, 0o644);
  refused(plain, seam(l.base), /not executable/, "0644");
  refused("relative/tool", seam(l.base), /absolute/, "relative");
  refused(undefined, seam(l.base), /absolute/, "undefined");
});

test("symlinks: a symlink chain through trusted directories passes and the check ends on the real file", () => {
  const l = layout();
  const hop = join(l.top, "hop");
  const link = join(l.top, "link");
  symlinkSync(l.file, hop);
  symlinkSync("hop", link);
  const result = assertTrustedExecutablePath(link, seam(l.base));
  assert.equal(result.realpath, l.file);
  // A relative symlink with .. segments resolves against the directory that holds the link.
  const tricky = join(l.base, "a", "b", "tricky");
  symlinkSync("../b/./bin/../bin/tool", tricky);
  assert.equal(assertTrustedExecutablePath(tricky, seam(l.base)).realpath, l.file);
});

test("symlinks: a link in a trusted directory that points into an untrusted directory fails at the untrusted ancestor", () => {
  const l = layout();
  const evil = join(l.base, "evil");
  mkdirSync(evil);
  chmodSync(evil, 0o777);
  const planted = join(evil, "tool");
  writeFileSync(planted, "#!/bin/sh\n");
  chmodSync(planted, 0o755);
  const link = join(l.bin, "link");
  symlinkSync(planted, link);
  refused(link, seam(l.base), new RegExp(`${evil}.*directory, mode 0777.*world-writable`), "evil directory");
});

test("symlinks: a link that lives in an untrusted directory fails at its containing directory, even when it points at a trusted binary", () => {
  const l = layout();
  const open = join(l.base, "open");
  mkdirSync(open);
  chmodSync(open, 0o777);
  const link = join(open, "tool");
  symlinkSync(l.file, link);
  refused(link, seam(l.base), new RegExp(`${open}.*directory, mode 0777.*world-writable`), "open directory");
});

test("symlinks: a link owned by another user is refused, a link with a loose mode is not judged by it", () => {
  const l = layout();
  const link = join(l.bin, "link");
  symlinkSync(l.file, link);
  refused(link, seam(l.base, { [link]: { uid: UID + 1 } }), /symlink.*owned by another user/, "foreign link");
  // A symlink's own mode is meaningless (0777 on Linux): only its owner and its directory count.
  assert.equal(assertTrustedExecutablePath(link, seam(l.base, { [link]: { mode: 0o120777 } })).realpath, l.file);
});

test("symlinks: a loop is refused", () => {
  const l = layout();
  const a = join(l.bin, "a");
  const b = join(l.bin, "b");
  symlinkSync(b, a);
  symlinkSync(a, b);
  refused(a, seam(l.base), /too many symbolic links/, "loop");
});

test("the default seams (real uid, real stats) either pass or fail with the typed error for the running node, never anything else", () => {
  // No seam at all: the real uid and real stats. It must either pass or fail with the typed error, never throw anything else.
  try { assert.equal(typeof assertTrustedExecutablePath(realpathSync(process.execPath)).components, "number"); }
  catch (error) { assert.ok(error instanceof UntrustedPathError, error.message); }
});
