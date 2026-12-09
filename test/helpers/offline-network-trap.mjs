// Test-only preload (node --import): records and refuses every network call and every child process the CLI under test attempts, so
// a test can prove that a command reached no network and started no provider CLI. Each attempt appends one JSON line to the file named
// by KAIRO_OFFLINE_TRAP_LOG and then throws. Covered: globalThis.fetch, node:http/https request/get, node:net connect/createConnection
// and every node:child_process launcher (spawn, spawnSync, exec, execSync, execFile, execFileSync, fork). The builtin ESM exports are
// synchronized, so `import { spawn } from "node:child_process"` in the code under test sees the trap too.
import { appendFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);
const log = process.env.KAIRO_OFFLINE_TRAP_LOG;

function trap(kind, detail) {
  if (log) appendFileSync(log, `${JSON.stringify({ kind, detail: String(detail ?? "").slice(0, 300) })}\n`);
  throw Object.assign(new Error(`offline trap: ${kind} ${detail ?? ""}`), { code: "KAIRO_OFFLINE_TRAP" });
}

globalThis.fetch = async (input) => trap("fetch", typeof input === "string" ? input : input?.url);
for (const name of ["node:http", "node:https"]) {
  const module = require(name);
  module.request = (target) => trap(`${name}.request`, typeof target === "string" ? target : target?.host ?? target?.hostname);
  module.get = (target) => trap(`${name}.get`, typeof target === "string" ? target : target?.host ?? target?.hostname);
}
const net = require("node:net");
net.connect = (target) => trap("node:net.connect", typeof target === "object" ? target?.host ?? target?.path : target);
net.createConnection = net.connect;
const cp = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  cp[name] = (command, args) => trap(`child_process.${name}`, [command, ...(Array.isArray(args) ? args : [])].join(" "));
}
syncBuiltinESMExports();
