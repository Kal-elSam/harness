// Preload for a spawned CLI (node --import): every child-process launch is recorded and BLOCKED, every filesystem mutation is recorded
// (and passed through, so a violation is reported with its path instead of crashing the run). The log is the file named by
// KAIRO_SIDE_EFFECT_LOG, written with the original, unpatched appendFileSync. Used to prove a mode launches nothing and writes nothing.
import { createRequire, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const cp = require("node:child_process");
const log = process.env.KAIRO_SIDE_EFFECT_LOG;
const write = fs.appendFileSync.bind(fs);
const note = line => write(log, `${line}\n`);

// KAIRO_SIDE_EFFECT_ALLOW (comma separated command basenames): those launches run and are recorded as `spawn-allowed`; every other one is blocked.
const allowed = new Set((process.env.KAIRO_SIDE_EFFECT_ALLOW ?? "").split(",").filter(Boolean));
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  const original = cp[name];
  cp[name] = function blocked(...args) {
    if (allowed.has(String(args[0]).split("/").pop())) { note(`spawn-allowed ${name} ${String(args[0])} ${Array.isArray(args[1]) ? args[1].join(" ") : ""}`); return original.apply(this, args); }
    note(`spawn ${name} ${String(args[0])}`);
    throw Object.assign(new Error(`child process blocked by the test preload: ${name}`), { code: "EPERM" });
  };
}

const MUTATIONS = ["writeFile", "appendFile", "mkdir", "mkdtemp", "rename", "rm", "rmdir", "unlink", "copyFile", "cp", "symlink", "link", "truncate", "chmod", "chown", "utimes", "createWriteStream"];
const patch = (target, label) => {
  for (const base of MUTATIONS) for (const name of [base, `${base}Sync`]) {
    const original = target[name];
    if (typeof original !== "function" || (target === fsp && name.endsWith("Sync"))) continue;
    target[name] = function recorded(...args) { if (String(args[0]) !== log) note(`write ${label}.${name} ${String(args[0])}`); return original.apply(this, args); };
  }
  for (const name of target === fsp ? ["open"] : ["open", "openSync"]) {
    const original = target[name];
    target[name] = function recorded(...args) {
      const flags = args[1];
      if (typeof flags === "string" && /[wa+]/.test(flags) && String(args[0]) !== log) note(`write ${label}.${name} ${String(args[0])} ${flags}`);
      return original.apply(this, args);
    };
  }
};
patch(fs, "fs");
patch(fsp, "fsp");
syncBuiltinESMExports();
