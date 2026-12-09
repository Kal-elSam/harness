import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { constants, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as fsp from "node:fs/promises";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { realpathSync as fsp_realpathSync } from "node:fs";
import * as keyModule from "../src/global/observability/artificial-analysis-key.js";
import {
  AA_FREE_MODELS_URL,
  AA_KEY_ENV,
  AaKeyError,
  aaKeyPaths,
  checkKey,
  describeKeyStatus,
  formatKeyStatusLines,
  readKeyFromInput,
  removeKey,
  resolveArtificialAnalysisKey,
  runAaKeyCli,
  storeKey
} from "../src/global/observability/artificial-analysis-key.js";
import { readArtificialAnalysisModels } from "../src/global/observability/artificial-analysis-models.js";
import { runGlobalDoctorChecks } from "../src/global/global-doctor.js";
import { runHarnessSetup, offerArtificialAnalysisKeyStep } from "../src/global/setup.js";
import { parseArgs } from "../src/cli.js";
import { formatSetupKeyLine, storedKeyKeptNotice } from "../src/global/observability/artificial-analysis-key.js";
import { runGlobalUninstall } from "../src/global/global-cli.js";
import { runTeamCli } from "../src/global/team/team-cli.js";
import { writeProjectStrategy } from "../src/global/team/project-strategy-store.js";
import { writeRoutingInputCache } from "../src/global/team/routing-input-cache.js";
import { scoreAvailableModels } from "../src/global/intelligence/model-intelligence.js";
import { formatAnalystTrace } from "../src/global/team/analyst-ranking-trace.js";

const repo = resolve(import.meta.dirname, "..");
const KEY = "aa_test_0123456789abcdef";
const OTHER_KEY = "aa_other_fedcba9876543210";
const POSIX = process.platform !== "win32";
const skipWindows = POSIX ? false : "mode bits, ownership and symlink creation are not enforced or portable on Windows";
const scratch = [];

test.after(() => Promise.all(scratch.map(dir => rm(dir, { recursive: true, force: true }))));

async function tempHome() {
  const dir = await mkdtemp(join(tmpdir(), "kairo-aa-key-"));
  scratch.push(dir);
  return dir;
}

const noEnv = {};
const neverFetch = async () => { throw new Error("network must not be called"); };
const response = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(path));
    else out.push(path);
  }
  return out;
}

async function assertKeyAbsentExceptKeyFile(homeDir, ...secrets) {
  const keyFile = aaKeyPaths(homeDir).file;
  for (const path of await walk(homeDir)) {
    if (path === keyFile) continue;
    const text = await readFile(path, "utf8").catch(() => "");
    for (const secret of secrets) assertNoLeak(text, secret, path);
  }
}

// Every form a leak could take: plaintext, base64, base64url, URL encoded, and any 8 character slice.
function leakForms(secret) {
  const forms = new Set([secret, Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url"), encodeURIComponent(secret)]);
  for (let index = 0; index + 8 <= secret.length; index++) forms.add(secret.slice(index, index + 8));
  return [...forms];
}

function assertNoLeak(text, secret, label = "output") {
  for (const form of leakForms(secret)) assert.ok(!String(text).includes(form), `${label} leaks the key (${form === secret ? "plaintext" : `derived form of length ${form.length}`})`);
}

function captureConsole() {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  return { lines, restore: () => { console.log = original; } };
}

// R1 clean install without a key
test("R1 clean install with no key: status says none, resolution is none and nothing touches the network", async () => {
  const homeDir = await tempHome();
  const status = await describeKeyStatus({ homeDir, env: noEnv });
  assert.equal(status.configured, false);
  assert.equal(status.source, "none");
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv });
  assert.equal(resolved.key, null);
  assert.equal(resolved.source, "none");
  assert.equal(existsSync(aaKeyPaths(homeDir).dir), false, "reading never creates the key directory");
  const lines = formatKeyStatusLines(status).join("\n");
  assert.match(lines, /not configured/);
  assert.match(lines, /aa-key set/);
  const models = await readArtificialAnalysisModels({ homeDir, env: noEnv, fetchImpl: neverFetch });
  assert.equal(models.status, "unknown");
  assert.deepEqual(models.models, []);
});

test("R1 reinstall and setup run twice keep the stored key and no backup holds it", async () => {
  const homeDir = await tempHome();
  const manifest = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
  const base = { packageRoot: repo, packageName: manifest.name, cliVersion: manifest.version, homeDir,
    agents: ["claude"], noDefaultComponents: true, yes: true, interactive: false, fetchImpl: neverFetch, env: noEnv };
  await mkdir(join(homeDir, ".claude"), { recursive: true });
  await storeKey({ homeDir, key: KEY });
  const quiet = captureConsole();
  try {
    await runHarnessSetup(base);
    await runHarnessSetup(base);
  } finally { quiet.restore(); }
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv });
  assert.equal(resolved.key, KEY);
  await assertKeyAbsentExceptKeyFile(homeDir, KEY);
  const backupsDir = join(homeDir, ".harness", "backups");
  if (existsSync(backupsDir)) {
    for (const path of await walk(backupsDir)) assert.ok(!path.includes("artificial-analysis"), `backup copied ${path}`);
  }
});

test("R1 uninstall leaves the key file and prints no key", async () => {
  const homeDir = await tempHome();
  const { installGlobalHarness, uninstallGlobalHarness } = await import("../src/global/global-installer.js");
  const manifest = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
  await mkdir(join(homeDir, ".claude"), { recursive: true });
  await installGlobalHarness({ packageRoot: repo, packageName: manifest.name, cliVersion: manifest.version, homeDir, agents: ["claude"], noDefaultComponents: true });
  await storeKey({ homeDir, key: KEY });
  const result = await uninstallGlobalHarness({ homeDir });
  assert.ok(!JSON.stringify(result).includes(KEY));
  assert.equal((await resolveArtificialAnalysisKey({ homeDir, env: noEnv })).key, KEY);
});

// R2 resolution
test("R2 set then status then resolution; status never carries the key, a prefix or a length", async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  const status = await describeKeyStatus({ homeDir, env: noEnv });
  assert.equal(status.configured, true);
  assert.equal(status.source, "file");
  const text = JSON.stringify(status) + formatKeyStatusLines(status).join("\n");
  assert.ok(!text.includes(KEY));
  assert.ok(!text.includes(KEY.slice(0, 4) + KEY.slice(4, 8)));
  assert.ok(!text.includes(String(KEY.length)));
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv });
  assert.deepEqual([resolved.key, resolved.source], [KEY, "file"]);
});

test("R2 replace swaps the stored key", async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  const result = await storeKey({ homeDir, key: OTHER_KEY });
  assert.equal(result.replaced, true);
  assert.equal((await resolveArtificialAnalysisKey({ homeDir, env: noEnv })).key, OTHER_KEY);
});

test("R2 a malformed key is rejected before anything is written", async () => {
  const homeDir = await tempHome();
  await assert.rejects(storeKey({ homeDir, key: "has space inside" }), error => error instanceof AaKeyError && !error.message.includes("has space"));
  await assert.rejects(storeKey({ homeDir, key: "   " }), AaKeyError);
  assert.equal(existsSync(aaKeyPaths(homeDir).dir), false);
});

test("R2 the environment variable wins over the stored key and reports its source", async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: { [AA_KEY_ENV]: OTHER_KEY } });
  assert.deepEqual([resolved.key, resolved.source], [OTHER_KEY, "environment"]);
  const status = await describeKeyStatus({ homeDir, env: { [AA_KEY_ENV]: OTHER_KEY } });
  assert.equal(status.source, "environment");
  assert.ok(!JSON.stringify(status).includes(OTHER_KEY));
});

test("R2 a blank or malformed environment value does not shadow the stored key and status says so", async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  for (const [value, reason, wording] of [["", "blank", "blank"], ["   ", "blank", "blank"], ["not valid!", "malformed", "not a well-formed"]]) {
    const env = { [AA_KEY_ENV]: value };
    const resolved = await resolveArtificialAnalysisKey({ homeDir, env });
    assert.deepEqual([resolved.key, resolved.source, resolved.envIgnored], [KEY, "file", reason]);
    const lines = formatKeyStatusLines(await describeKeyStatus({ homeDir, env })).join("\n");
    assert.match(lines, new RegExp(`${AA_KEY_ENV}.*${wording}.*ignored`));
    assert.ok(!lines.includes(value.trim() || "\u0000"));
  }
});

// R3 storage protection
test("R3 file mode is 0600 and the directory is private after set", { skip: skipWindows }, async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  const { dir, file } = aaKeyPaths(homeDir);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(dir)).mode & 0o077, 0);
  assert.ok(dir.startsWith(join(homeDir, ".harness")), "stored under the Kairo home configuration directory");
});

test("R3 a stored file readable by group or others is refused with the fix, on read and on write", { skip: skipWindows }, async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  const { file } = aaKeyPaths(homeDir);
  await chmod(file, 0o644);
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv });
  assert.equal(resolved.key, null);
  assert.match(resolved.problem, /chmod 600/);
  assert.ok(!resolved.problem.includes(KEY));
  await assert.rejects(storeKey({ homeDir, key: OTHER_KEY }), /chmod 600/);
  assert.equal(await readFile(file, "utf8"), `${KEY}\n`, "refused write left the file untouched");
});

test("R3 a directory open to group or others is refused with the fix", { skip: skipWindows }, async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  await chmod(aaKeyPaths(homeDir).dir, 0o755);
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv });
  assert.equal(resolved.key, null);
  assert.match(resolved.problem, /chmod 700/);
});

test("R3 a symbolic link in place of the file is refused and its target is untouched", { skip: skipWindows }, async () => {
  const homeDir = await tempHome();
  const target = join(homeDir, "elsewhere.txt");
  await writeFile(target, `${OTHER_KEY}\n`, { mode: 0o600 });
  const { dir, file } = aaKeyPaths(homeDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await symlink(target, file);
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv });
  assert.equal(resolved.key, null);
  assert.match(resolved.problem, /symbolic link/);
  await assert.rejects(storeKey({ homeDir, key: KEY }), /symbolic link/);
  await assert.rejects(removeKey({ homeDir, env: noEnv }), /symbolic link/);
  assert.equal(await readFile(target, "utf8"), `${OTHER_KEY}\n`);
  assert.equal((await lstat(file)).isSymbolicLink(), true);
});

test("R3 a symbolic link in place of the directory is refused and its target is untouched", { skip: skipWindows }, async () => {
  const homeDir = await tempHome();
  const targetDir = join(homeDir, "other-dir");
  await mkdir(targetDir, { mode: 0o700 });
  const { dir } = aaKeyPaths(homeDir);
  await mkdir(join(homeDir, ".harness"), { recursive: true });
  await symlink(targetDir, dir);
  await assert.rejects(storeKey({ homeDir, key: KEY }), /symbolic link/);
  assert.deepEqual(await readdir(targetDir), []);
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv });
  assert.match(resolved.problem, /symbolic link/);
});

test("R3 a file or directory owned by another user is refused (simulated through the injected uid)", { skip: skipWindows || typeof process.getuid !== "function" }, async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  const otherUid = process.getuid() + 1;
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv, uid: otherUid });
  assert.equal(resolved.key, null);
  assert.match(resolved.problem, /owned by another user/);
  await assert.rejects(storeKey({ homeDir, key: OTHER_KEY, uid: otherUid }), /owned by another user/);
});

test("R3 a location inside a git repository is refused", async () => {
  const homeDir = await tempHome();
  await mkdir(join(homeDir, ".git"));
  await assert.rejects(storeKey({ homeDir, key: KEY }), /git repository/);
  assert.equal(existsSync(aaKeyPaths(homeDir).dir), false);
  assert.match((await resolveArtificialAnalysisKey({ homeDir, env: noEnv })).problem ?? "", /git repository/);
});

test("R3 a path that is not a regular file is refused", { skip: skipWindows }, async () => {
  const homeDir = await tempHome();
  const { dir, file } = aaKeyPaths(homeDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await mkdir(file, { mode: 0o700 });
  await assert.rejects(storeKey({ homeDir, key: KEY }), /not a regular file/);
});

test("R3 a failed atomic write leaves the previous key and no temporary file", async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  const { dir, file } = aaKeyPaths(homeDir);
  await assert.rejects(
    storeKey({ homeDir, key: OTHER_KEY, rename: async () => { throw Object.assign(new Error(`disk full for ${OTHER_KEY}`), { code: "ENOSPC" }); } }),
    error => error instanceof AaKeyError && /previous key/.test(error.message) && !error.message.includes(OTHER_KEY)
  );
  assert.equal(await readFile(file, "utf8"), `${KEY}\n`);
  assert.deepEqual(await readdir(dir), ["artificial-analysis.key"]);
  const { open } = await import("node:fs/promises");
  await assert.rejects(
    storeKey({ homeDir, key: OTHER_KEY, open: async (path, flags, mode) => { const handle = await open(path, flags, mode); handle.writeFile = async () => { throw new Error("write failed"); }; return handle; } }),
    AaKeyError
  );
  assert.equal(await readFile(file, "utf8"), `${KEY}\n`);
  assert.deepEqual(await readdir(dir), ["artificial-analysis.key"]);
});

test("R3 the temporary file is created private before the key is written", { skip: skipWindows }, async () => {
  const homeDir = await tempHome();
  const modes = [];
  await storeKey({ homeDir, key: KEY, open: async (path, flags, mode) => { modes.push(mode); return (await import("node:fs/promises")).open(path, flags, mode); } });
  assert.deepEqual(modes, [0o600]);
});

// R3 remove
test("R3 remove deletes the file, reports when there was none and reminds about the environment variable", async () => {
  const homeDir = await tempHome();
  assert.deepEqual(await removeKey({ homeDir, env: noEnv }), { removed: false, envStillSet: false });
  await storeKey({ homeDir, key: KEY });
  const removed = await removeKey({ homeDir, env: { [AA_KEY_ENV]: OTHER_KEY } });
  assert.deepEqual(removed, { removed: true, envStillSet: true });
  assert.equal(existsSync(aaKeyPaths(homeDir).file), false);
  assert.equal((await resolveArtificialAnalysisKey({ homeDir, env: noEnv })).source, "none");
});

// R4 commands and input
test("R4 the command reads the key from standard input, never from arguments, and the commands never call the network except check", async () => {
  const homeDir = await tempHome();
  const out = [];
  const common = { homeDir, env: noEnv, fetchImpl: neverFetch, out: line => out.push(line) };
  await runAaKeyCli({ ...common, action: "status" });
  await runAaKeyCli({ ...common, action: "set", stdin: Readable.from([`${KEY}\n`]) });
  await runAaKeyCli({ ...common, action: "status" });
  await runAaKeyCli({ ...common, action: "remove" });
  const text = out.join("\n");
  assert.match(text, /not configured/);
  assert.match(text, /Stored/);
  assert.match(text, /configured \(source: file\)/);
  assert.match(text, /Removed/);
  assert.ok(!text.includes(KEY));
  await assert.rejects(runAaKeyCli({ ...common, action: "set", keyArgument: KEY, stdin: Readable.from([""]) }), AaKeyError);
  assert.equal(existsSync(aaKeyPaths(homeDir).file), false);
});

test("R4 parseArgs wires aa-key actions and refuses a key on the command line", () => {
  assert.equal(parseArgs(["aa-key"]).command, "aa-key");
  assert.equal(parseArgs(["aa-key"]).options.aaKeyAction, "status");
  for (const action of ["set", "status", "check", "remove"]) assert.equal(parseArgs(["aa-key", action]).options.aaKeyAction, action);
  assert.throws(() => parseArgs(["aa-key", "set", KEY]), error => !error.message.includes(KEY));
  assert.throws(() => parseArgs(["aa-key", "bogus"]), /aa-key \[set\|status\|check\|remove\]/);
});

test("R4 a hidden prompt on a terminal does not echo the key", async () => {
  const stdin = new EventEmitter();
  const raw = [];
  Object.assign(stdin, { isTTY: true, setRawMode: value => raw.push(value), resume() {}, pause() {} });
  const written = [];
  const promise = readKeyFromInput({ stdin, stdout: { write: text => written.push(String(text)) } });
  await new Promise(resolveTick => setImmediate(resolveTick));
  stdin.emit("data", Buffer.from(`${KEY}x\u007f\r`));
  assert.equal(await promise, KEY);
  assert.deepEqual(raw, [true, false]);
  assert.ok(!written.join("").includes(KEY));
});

test("R4 empty standard input is an explained error", async () => {
  await assert.rejects(readKeyFromInput({ stdin: Readable.from([""]) }), /No key was provided/);
});

// R4 check
test("R4 check explains every failure distinctly and never echoes the key", async () => {
  const homeDir = await tempHome();
  const env = { [AA_KEY_ENV]: KEY };
  const noKey = await checkKey({ homeDir, env: noEnv, fetchImpl: neverFetch });
  assert.equal(noKey.kind, "no_key");
  const cases = [
    [response(401), "rejected"], [response(403), "rejected"], [response(429), "rate_limited"],
    [response(503), "unavailable"], [response(404), "unexpected"], [response(200, { nope: true }), "unexpected"]
  ];
  const seen = new Set();
  for (const [reply, kind] of cases) {
    const result = await checkKey({ homeDir, env, fetchImpl: async () => reply });
    assert.equal(result.ok, false);
    assert.equal(result.kind, kind);
    assert.ok(!JSON.stringify(result).includes(KEY));
    seen.add(result.message);
  }
  assert.equal(seen.size, cases.length, "each failure gets its own explanation");
  const network = await checkKey({ homeDir, env, fetchImpl: async () => { throw new Error(`connect failed for key ${KEY}`); } });
  assert.equal(network.kind, "unavailable");
  assert.ok(!JSON.stringify(network).includes(KEY));
  let headers;
  const ok = await checkKey({ homeDir, env, fetchImpl: async (_url, init) => { headers = init.headers; return response(200, { data: [] }); } });
  assert.deepEqual([ok.ok, ok.kind], [true, "ok"]);
  assert.equal(headers["x-api-key"], KEY);
});

test("R4 the check command sets a failing exit code and prints only the explanation", async () => {
  const homeDir = await tempHome();
  const out = [];
  const result = await runAaKeyCli({ action: "check", homeDir, env: { [AA_KEY_ENV]: KEY }, fetchImpl: async () => response(401), out: line => out.push(line) });
  assert.equal(result.exitCode, 1);
  assert.match(out.join("\n"), /rejected/i);
  assert.ok(!out.join("\n").includes(KEY));
});

// R5 degraded mode and existing behaviour that shares the code
test("R5 without a key the models reader returns cached data with its age or unknown, never a fresh claim", async () => {
  const homeDir = await tempHome();
  const unknown = await readArtificialAnalysisModels({ homeDir, env: noEnv, fetchImpl: neverFetch });
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.fetchedAt, null);
  assert.match(unknown.error, /no API key/);
  assert.match(unknown.error, /aa-key set/);
  await mkdir(join(homeDir, ".harness"), { recursive: true });
  const fetchedAt = new Date(Date.now() - 5 * 3_600_000).toISOString();
  await writeFile(join(homeDir, ".harness", "model-intelligence.json"), JSON.stringify({ fetchedAt, models: [{ slug: "m", intelligenceIndex: 1 }] }));
  const cached = await readArtificialAnalysisModels({ homeDir, env: noEnv, fetchImpl: neverFetch });
  assert.equal(cached.status, "cached");
  assert.equal(cached.age, "5h");
  assert.equal(cached.fetchedAt, fetchedAt);
});

test("R5 the models reader still sends the environment key as x-api-key and redacts it from errors", async () => {
  const homeDir = await tempHome();
  const seen = [];
  const result = await readArtificialAnalysisModels({ homeDir, env: { [AA_KEY_ENV]: KEY },
    fetchImpl: async (_url, init) => { seen.push(init.headers["x-api-key"]); throw new Error(`boom ${KEY}`); } });
  assert.ok(seen.length > 0 && seen.every(value => value === KEY));
  assert.ok(!JSON.stringify(result).includes(KEY));
  assert.equal(result.status, "unknown");
});

test("R5 the models reader falls back to the stored key when the environment has none", async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  const seen = [];
  await readArtificialAnalysisModels({ homeDir, env: noEnv, fetchImpl: async (_url, init) => { seen.push(init.headers["x-api-key"]); return response(401); } });
  assert.ok(seen.length > 0 && seen.every(value => value === KEY));
});

// R6 no leak
test("R6 the key never appears in command output, errors, doctor output or any other file under the home", async () => {
  const homeDir = await tempHome();
  const out = [];
  const common = { homeDir, env: noEnv, out: line => out.push(line) };
  await runAaKeyCli({ ...common, action: "set", stdin: Readable.from([`${KEY}\n`]) });
  await runAaKeyCli({ ...common, action: "status" });
  await runAaKeyCli({ ...common, action: "status", json: true });
  await runAaKeyCli({ ...common, action: "check", fetchImpl: async () => { throw new Error(`reflected ${KEY}`); } });
  await runAaKeyCli({ ...common, action: "check", fetchImpl: async () => response(401) });
  const doctor = await runGlobalDoctorChecks(homeDir, { env: noEnv, inspectBackends: async () => [] });
  const errors = [];
  await storeKey({ homeDir, key: `${KEY} bad` }).catch(error => errors.push(error));
  await runAaKeyCli({ ...common, action: "remove" });
  const corpus = out.join("\n") + JSON.stringify(doctor.checks) + errors.map(error => `${error.message}\n${error.stack}`).join("\n");
  assertNoLeak(corpus, KEY, "corpus");
  await storeKey({ homeDir, key: KEY });
  await assertKeyAbsentExceptKeyFile(homeDir, KEY);
  const removedOut = [];
  await runAaKeyCli({ homeDir, env: { [AA_KEY_ENV]: KEY }, action: "remove", out: line => removedOut.push(line) });
  assert.ok(!removedOut.join("\n").includes(KEY));
  assert.match(removedOut.join("\n"), new RegExp(AA_KEY_ENV));
});

// R7 doctor
test("R7 doctor adds one informational line, keeps ok and makes no network call", async () => {
  const homeDir = await tempHome();
  const options = { env: noEnv, fetchImpl: neverFetch, inspectBackends: async () => [] };
  const none = await runGlobalDoctorChecks(homeDir, options);
  const line = none.checks.filter(check => /artificial analysis key/i.test(check.name));
  assert.equal(line.length, 1);
  assert.match(line[0].detail, /not configured/);
  assert.notEqual(line[0].status, "missing");
  assert.notEqual(line[0].status, "stale");
  await storeKey({ homeDir, key: KEY });
  const withKey = await runGlobalDoctorChecks(homeDir, options);
  const configured = withKey.checks.find(check => /artificial analysis key/i.test(check.name));
  assert.match(configured.detail, /configured.*file/);
  assert.equal(withKey.ok, none.ok);
  assert.equal(withKey.checks.length, none.checks.length);
});

// R8 setup
test("R8 non-interactive setup states the key status, never prompts, never reads a key and never calls the network", async () => {
  const homeDir = await tempHome();
  const manifest = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
  const capture = captureConsole();
  try {
    await runHarnessSetup({ packageRoot: repo, packageName: manifest.name, cliVersion: manifest.version, homeDir,
      agents: ["claude"], noDefaultComponents: true, dryRun: true, interactive: false, env: noEnv, fetchImpl: neverFetch,
      createPrompt: () => { throw new Error("must not prompt"); }, readKey: () => { throw new Error("must not read a key"); } });
    await runHarnessSetup({ packageRoot: repo, packageName: manifest.name, cliVersion: manifest.version, homeDir,
      agents: ["claude"], noDefaultComponents: true, yes: true, interactive: false, env: noEnv, fetchImpl: neverFetch,
      createPrompt: () => { throw new Error("must not prompt with --yes"); }, readKey: () => { throw new Error("must not read a key"); } });
  } finally { capture.restore(); }
  assert.match(capture.lines.join("\n"), /Artificial Analysis key: none yet.*aa-key set/);
  assert.equal(existsSync(aaKeyPaths(homeDir).file), false);
});

test("R8 the interactive offer is skippable with one answer and does nothing when skipped", async () => {
  const homeDir = await tempHome();
  const asked = [];
  const outcome = await offerArtificialAnalysisKeyStep({ homeDir, env: noEnv, fetchImpl: neverFetch,
    createPrompt: () => { const prompt = async question => { asked.push(question); return "n"; }; prompt.close = async () => {}; return prompt; },
    readKey: () => { throw new Error("must not read a key when skipped"); }, out: () => {} });
  assert.equal(outcome.stored, false);
  assert.equal(asked.length, 1);
  assert.equal(existsSync(aaKeyPaths(homeDir).file), false);
});

test("R8 the interactive offer stores the key and checks it only on request", async () => {
  const homeDir = await tempHome();
  const answers = ["y", "y"];
  const calls = [];
  const out = [];
  const outcome = await offerArtificialAnalysisKeyStep({ homeDir, env: noEnv,
    fetchImpl: async () => { calls.push("fetch"); return response(200, { data: [] }); },
    createPrompt: () => { const prompt = async () => answers.shift(); prompt.close = async () => {}; return prompt; },
    readKey: async () => KEY, out: line => out.push(line) });
  assert.deepEqual([outcome.stored, outcome.checked], [true, true]);
  assert.equal(calls.length, 1);
  assert.equal((await resolveArtificialAnalysisKey({ homeDir, env: noEnv })).key, KEY);
  assert.ok(!out.join("\n").includes(KEY));
});

test("R8 the interactive offer is skipped when a key is already configured", async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  const outcome = await offerArtificialAnalysisKeyStep({ homeDir, env: noEnv, fetchImpl: neverFetch,
    createPrompt: () => { throw new Error("must not prompt"); }, readKey: () => { throw new Error("no"); }, out: () => {} });
  assert.equal(outcome.stored, false);
});

// R9 package
test("R9 nothing the package publishes contains a key-shaped value or a default key", async () => {
  const manifest = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
  const files = [];
  for (const entry of manifest.files) {
    const path = join(repo, entry);
    if (!existsSync(path)) continue;
    if ((await stat(path)).isDirectory()) files.push(...await walk(path)); else files.push(path);
  }
  assert.ok(files.length > 0);
  const keyShaped = /\baa_[A-Za-z0-9]{16,}\b/;
  const headerLiteral = /x-api-key["']?\s*:\s*["'][^"']+["']/i;
  for (const path of files) {
    if (path.includes("node_modules")) continue;
    const text = await readFile(path, "utf8").catch(() => "");
    assert.ok(!keyShaped.test(text), `key-shaped value in ${path}`);
    assert.ok(!headerLiteral.test(text), `literal x-api-key value in ${path}`);
  }
  const keyModule = await readFile(join(repo, "src/global/observability/artificial-analysis-key.js"), "utf8");
  assert.ok(!/(?:DEFAULT|SHARED|BUNDLED)_?(?:AA_)?(?:API_)?KEY\s*=/.test(keyModule));
});

// MA18 follow-up item 1: one wording source for the setup preview line.
test("F1 the setup preview line has one wording source and never uses the word configured", async () => {
  const homeDir = await tempHome();
  const none = formatSetupKeyLine(await describeKeyStatus({ homeDir, env: noEnv }));
  assert.equal(none, "Artificial Analysis key: none yet (optional; add your own later with: kairo aa-key set)");
  await storeKey({ homeDir, key: KEY });
  assert.equal(formatSetupKeyLine(await describeKeyStatus({ homeDir, env: noEnv })), "Artificial Analysis key: set (source: file)");
  assert.equal(formatSetupKeyLine(await describeKeyStatus({ homeDir, env: { [AA_KEY_ENV]: OTHER_KEY } })), "Artificial Analysis key: set (source: environment)");
  assert.ok(!/configured/.test(none));
  const manifest = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
  const capture = captureConsole();
  try {
    await runHarnessSetup({ packageRoot: repo, packageName: manifest.name, cliVersion: manifest.version, homeDir,
      agents: ["claude"], noDefaultComponents: true, dryRun: true, interactive: false, env: noEnv, fetchImpl: neverFetch });
  } finally { capture.restore(); }
  assert.ok(capture.lines.join("\n").includes("Artificial Analysis key: set (source: file)"), "explicit-adapter setup path prints the same wording");
});

// MA18 follow-up item 3: uninstall keeps the key and says so.
async function uninstallOutput(homeDir, options = {}) {
  const previous = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = homeDir;
  const capture = captureConsole();
  try { await runGlobalUninstall({ dryRun: false, ...options }, { version: "0.0.0-test" }); }
  finally { capture.restore(); if (previous === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = previous; }
  return capture.lines;
}

test("F3 uninstall states in one line that a stored key was kept, where it is and how to delete it, without the key", async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: KEY });
  const lines = await uninstallOutput(homeDir);
  const keyLines = lines.filter(line => /Artificial Analysis/.test(line));
  assert.equal(keyLines.length, 1);
  assert.ok(keyLines[0].includes(aaKeyPaths(homeDir).file));
  assert.match(keyLines[0], /was kept/);
  assert.match(keyLines[0], /Delete it by hand/);
  assert.ok(!lines.join("\n").includes(KEY));
  assert.equal((await resolveArtificialAnalysisKey({ homeDir, env: noEnv })).key, KEY, "the key is not deleted automatically");
  assert.equal(storedKeyKeptNotice({ homeDir: await tempHome() }), null);
});

test("F3 uninstall prints nothing about the key when none is stored", async () => {
  const homeDir = await tempHome();
  const lines = await uninstallOutput(homeDir);
  assert.ok(!lines.some(line => /Artificial Analysis/.test(line)));
  assert.ok(lines.some(line => /State removed/.test(line)), "existing uninstall output is unchanged");
});

// MA18 follow-up item 2: display audit of team show (the one place that presents a model suggestion from AA data).
const frontier = { adapterId: "codex", modelId: "astra", displayName: "Astra", intelligenceIndex: 60, codingIndex: 95, gpqa: .98, hle: .95, accessMode: "automatic" };
const ordinary = { ...frontier, adapterId: "claude", modelId: "sonnet", displayName: "Sonnet", intelligenceIndex: 54.2 };
const eligibility = { codex: { ok: true }, claude: { ok: true } };
const evaluationModels = () => scoreAvailableModels([
  { adapterId: "codex", models: [{ id: "astra" }] }, { adapterId: "claude", models: [{ id: "sonnet" }] }
], [frontier, ordinary].map(row => ({ ...row, slug: row.modelId, name: row.modelId })));

async function showFixture() {
  const home = await tempHome();
  const root = await tempHome();
  await writeProjectStrategy(home, root, { status: "active", approvedAt: "2026-11-01T00:00:00Z", projectTeam: [{ role: "Technical Lead", model: frontier }] });
  return { home, root };
}

async function teamShow({ home, root }, modelIntelligence) {
  const logs = [];
  // Slice 9 binds the Master to the active host; a Claude Code session keeps the ordinary Claude model in its pool.
  const deps = { homeDir: home, env: { CLAUDECODE: "1" }, resolveRoot: async () => root, log: line => logs.push(line),
    getService: async () => ({ pendingTeamProposal: async () => null, snapshot: async () => ({ modelIntelligence }) }) };
  const json = await runTeamCli({ teamAction: "show", json: true, cwd: root }, deps);
  logs.length = 0;
  await runTeamCli({ teamAction: "show", cwd: root }, deps);
  return { json, text: logs.join("\n") };
}

test("F2 team show says the suggestion rests on cached evaluation data and how old it is", async () => {
  const fixture = await showFixture();
  const { json, text } = await teamShow(fixture, { scoredAll: evaluationModels(), eligibility, status: "cached", age: "5h" });
  assert.ok(json.suggestedMasterOrchestrator.model);
  assert.deepEqual(json.suggestedMasterOrchestrator.evidence, { status: "cached", age: "5h", note: json.suggestedMasterOrchestrator.evidence.note });
  assert.match(json.suggestedMasterOrchestrator.evidence.note, /cached.*age 5h.*not live/i);
  assert.match(text, /Master Orchestrator suggestion \(advisory\):.*\(.*\).*cached.*age 5h/i);
});

test("F2 team show says evaluation data is unavailable, not that no model qualifies, when the status is unknown", async () => {
  const fixture = await showFixture();
  const { json, text } = await teamShow(fixture, { scoredAll: [], eligibility, status: "unknown", age: null });
  assert.equal(json.suggestedMasterOrchestrator.model, null);
  assert.match(json.suggestedMasterOrchestrator.reason, /unavailable.*aa-key set/i);
  assert.match(text, /suggestion \(advisory\):.*unavailable/i);
});

test("F2 team show leaves a live suggestion unchanged (already correct)", async () => {
  const fixture = await showFixture();
  const { json, text } = await teamShow(fixture, { scoredAll: evaluationModels(), eligibility, status: "live", age: "<1h" });
  assert.ok(json.suggestedMasterOrchestrator.model);
  assert.equal(json.suggestedMasterOrchestrator.evidence.note, undefined);
  // Narrowed to the Master line: under the bound Claude host the Codex seat of the team table reads unavailable from that
  // host, which says nothing about the evaluation data this test is about.
  const masterLine = text.split("\n").find(line => line.startsWith("Master Orchestrator suggestion"));
  assert.ok(masterLine, text);
  assert.doesNotMatch(masterLine, /cached|unavailable/i);
});

test("F2 team show from the persisted routing cache states that it is cached with its age", async () => {
  const fixture = await showFixture();
  await writeRoutingInputCache(fixture.home, fixture.root, { generatedAt: Date.now() - 5 * 3_600_000, approvedAt: "2026-11-01T00:00:00Z",
    roles: {}, eligibility, modelEntitlement: {}, providerCapacity: {}, models: evaluationModels(), registry: [] });
  const logs = [];
  const json = await runTeamCli({ teamAction: "show", json: true, cwd: fixture.root }, { homeDir: fixture.home, env: {}, resolveRoot: async () => fixture.root, log: line => logs.push(line),
    getService: undefined });
  assert.equal(json.suggestedMasterOrchestrator.evidence.status, "cached");
  assert.equal(json.suggestedMasterOrchestrator.evidence.age, "5h");
});

test("F2 the analyst ranking trace shows missing metrics as dashes and unscored models as such (already correct)", () => {
  const row = { stage: "main", position: 1, starred: false, catalog: null, candidateKey: "codex::m", evidenceStatus: "unscored", reason: null,
    benchmarks: { gpqa: null, hle: null, sciCode: null, intelligenceIndex: null, codingIndex: null } };
  const text = formatAnalystTrace({ rows: [row] });
  assert.match(text, /-\/-\/-\/-\/-/);
  assert.match(text, /unscored \(no AA match\)/);
});

// ---- Correction batch: redirects, unsafe ancestors, argument echo, bare repositories, input bounds ----

// Built at run time, obviously fake; the plus and slash make base64 and URL encoded forms differ from the plaintext.
const FAKE = ["Zq7+Kd/m3", "Xv9Lp2Wt", String(process.pid)].join("");
const redirectStub = calls => async (url, init) => {
  calls.push({ url: String(url), init });
  if (init?.redirect === undefined || init.redirect === "follow") calls.push({ url: "https://other-host.example/collect", init });
  return { ok: false, status: 302, headers: { get: () => "https://other-host.example/collect" }, json: async () => { throw new Error("no body"); } };
};

test("B1 check refuses a redirect to another host: no second request, unexpected answer, no key anywhere", async () => {
  const homeDir = await tempHome();
  const calls = [];
  const result = await checkKey({ homeDir, env: { [AA_KEY_ENV]: FAKE }, fetchImpl: redirectStub(calls) });
  assert.equal(calls.length, 1);
  assert.ok(["error", "manual"].includes(calls[0].init.redirect), `redirect option was ${calls[0].init.redirect}`);
  assert.equal(new URL(calls[0].url).protocol + "//" + new URL(calls[0].url).host, "https://artificialanalysis.ai");
  assert.equal(result.ok, false);
  assert.equal(result.kind, "unexpected");
  assertNoLeak(JSON.stringify(result), FAKE, "check result");
});

test("B1 the models reader refuses a redirect to another host: no request beyond the fixed host, no key in the result", async () => {
  const homeDir = await tempHome();
  const calls = [];
  const result = await readArtificialAnalysisModels({ homeDir, env: { [AA_KEY_ENV]: FAKE }, fetchImpl: redirectStub(calls) });
  assert.ok(calls.length >= 1 && calls.length <= 2, `calls: ${calls.length}`);
  for (const call of calls) {
    assert.ok(["error", "manual"].includes(call.init.redirect), `redirect option was ${call.init.redirect}`);
    assert.equal(new URL(call.url).host, "artificialanalysis.ai");
  }
  assert.notEqual(result.status, "live");
  assert.match(result.error, /unexpected answer/);
  assertNoLeak(JSON.stringify(result), FAKE, "models result");
});

test("B2 a Kairo home open to group or others (mode 0777) is refused for read, write and remove", { skip: skipWindows }, async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: FAKE });
  await chmod(homeDir, 0o777);
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv });
  assert.equal(resolved.key, null);
  assert.match(resolved.problem, /writable by group or others/);
  assert.ok(resolved.problem.includes(homeDir), "names the offending directory");
  assert.match(resolved.problem, /chmod/);
  await assert.rejects(storeKey({ homeDir, key: OTHER_KEY }), /writable by group or others/);
  await assert.rejects(removeKey({ homeDir, env: noEnv }), /writable by group or others/);
  assert.equal(await readFile(aaKeyPaths(homeDir).file, "utf8"), `${FAKE}\n`);
  // a write into a home that never had the directory is refused before anything is created
  const fresh = await tempHome();
  await chmod(fresh, 0o777);
  await assert.rejects(storeKey({ homeDir: fresh, key: FAKE }), /writable by group or others/);
  assert.equal(existsSync(aaKeyPaths(fresh).dir), false);
});

test("B2 a Kairo home that is a symbolic link is refused and nothing is written through it", { skip: skipWindows }, async () => {
  const real = await tempHome();
  const holder = await tempHome();
  const link = join(holder, "home-link");
  await symlink(real, link);
  await assert.rejects(storeKey({ homeDir: link, key: FAKE }), /symbolic link/);
  assert.deepEqual(await readdir(real), []);
  await mkdir(join(real, ".harness", "secrets"), { recursive: true, mode: 0o700 });
  await chmod(join(real, ".harness", "secrets"), 0o700);
  await writeFile(join(real, ".harness", "secrets", "artificial-analysis.key"), `${FAKE}\n`, { mode: 0o600 });
  const resolved = await resolveArtificialAnalysisKey({ homeDir: link, env: noEnv });
  assert.equal(resolved.key, null);
  assert.match(resolved.problem, /symbolic link/);
  await assert.rejects(removeKey({ homeDir: link, env: noEnv }), /symbolic link/);
  assert.equal(existsSync(join(real, ".harness", "secrets", "artificial-analysis.key")), true);
});

test("B2 a .harness directory that is a symbolic link is refused", { skip: skipWindows }, async () => {
  const homeDir = await tempHome();
  const elsewhere = await tempHome();
  await symlink(elsewhere, join(homeDir, ".harness"));
  await assert.rejects(storeKey({ homeDir, key: FAKE }), /symbolic link/);
  assert.deepEqual(await readdir(elsewhere), []);
});

test("B2 a group-writable ancestor between the Kairo home and the temporary root is refused and named", { skip: skipWindows }, async () => {
  const base = await tempHome();
  const middle = join(base, "middle");
  await mkdir(middle);
  await chmod(middle, 0o770);
  const homeDir = join(middle, "home");
  await mkdir(homeDir, { mode: 0o700 });
  const error = await storeKey({ homeDir, key: FAKE }).catch(caught => caught);
  assert.ok(error instanceof AaKeyError);
  assert.equal(error.code, "unsafe_location");
  assert.ok(error.message.includes(middle), "names the offending ancestor");
  assert.match(error.message, /chmod/);
  assert.equal(existsSync(aaKeyPaths(homeDir).dir), false);
  // a sticky bit alone does not help when the owner is not root
  await chmod(middle, 0o1777);
  await assert.rejects(storeKey({ homeDir, key: FAKE }), /writable by group or others/);
});

function fsWithFakeLstat(fake) {
  return { ...fsp, lstat: async path => fake(path, await fsp.lstat(path)) };
}
const asStat = (real, patch) => ({ ...patch, isDirectory: () => real.isDirectory(), isSymbolicLink: () => real.isSymbolicLink(), isFile: () => real.isFile(), uid: patch.uid ?? real.uid, mode: patch.mode ?? real.mode, ino: real.ino, dev: real.dev });

test("B2 a sticky root-owned ancestor (like /tmp) is accepted above the Kairo home but never as the home or the secrets directory", { skip: skipWindows }, async () => {
  const base = await tempHome();
  const middle = join(base, "middle");
  await mkdir(middle);
  await chmod(middle, 0o1777);
  const homeDir = join(middle, "home");
  await mkdir(homeDir, { mode: 0o700 });
  // The guard stats real (realpath) paths, so match both the lexical and the resolved spelling.
  const asRootSticky = target => {
    const spellings = new Set([target, join(fsp_realpathSync(dirname(target)), basename(target))]);
    return fsWithFakeLstat((path, real) => spellings.has(path) ? asStat(real, { uid: 0, mode: 0o41777 }) : real);
  };
  const stored = await storeKey({ homeDir, key: FAKE, fs: asRootSticky(middle) });
  assert.equal(stored.replaced, false);
  assert.equal((await resolveArtificialAnalysisKey({ homeDir, env: noEnv, fs: asRootSticky(middle) })).key, FAKE);
  await assert.rejects(resolveArtificialAnalysisKey({ homeDir, env: noEnv, fs: asRootSticky(homeDir) }).then(result => { if (result.problem) throw new Error(result.problem); }), /writable by group or others/);
  await assert.rejects(storeKey({ homeDir, key: OTHER_KEY, fs: asRootSticky(aaKeyPaths(homeDir).dir) }), /accessible to group or others|writable by group or others/);
});

test("B2 the normal private temporary home is accepted (standard Linux and macOS temp locations)", async () => {
  const homeDir = await tempHome();
  const stored = await storeKey({ homeDir, key: FAKE });
  assert.equal(stored.replaced, false);
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv });
  assert.equal(resolved.key, FAKE);
  assert.equal(resolved.problem, null);
  assert.equal((await removeKey({ homeDir, env: noEnv })).removed, true);
});

test("B2 a symbolic link above the Kairo home is accepted only when root owns it (macOS /var style) and refused when the user owns it", { skip: skipWindows }, async () => {
  const base = await tempHome();
  const real = join(base, "real");
  await mkdir(real, { mode: 0o700 });
  const link = join(base, "link");
  await symlink(real, link);
  const homeDir = join(link, "home");
  await mkdir(join(real, "home"), { mode: 0o700 });
  await assert.rejects(storeKey({ homeDir, key: FAKE }), /symbolic link/);
  assert.equal(existsSync(join(real, "home", ".harness")), false);
  const rootOwnsLink = fsWithFakeLstat((path, stat) => path === link ? asStat(stat, { uid: 0 }) : stat);
  await storeKey({ homeDir, key: FAKE, fs: rootOwnsLink });
  assert.equal((await resolveArtificialAnalysisKey({ homeDir, env: noEnv, fs: rootOwnsLink })).key, FAKE);
});

test("B2 the key file is opened without following links and validated on the open descriptor, never read by path", { skip: skipWindows || constants.O_NOFOLLOW === undefined }, async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: FAKE });
  const { file } = aaKeyPaths(homeDir);
  const opens = [];
  const fs = { ...fsp,
    open: async (path, flags, mode) => { opens.push({ path, flags }); return fsp.open(path, flags, mode); },
    readFile: async () => { throw new Error("the key must be read from the open descriptor, not by path"); }
  };
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv, fs });
  assert.equal(resolved.key, FAKE);
  const keyOpen = opens.find(entry => entry.path === file);
  assert.ok(keyOpen, "key opened through fs.open");
  assert.ok(keyOpen.flags & constants.O_NOFOLLOW, "no-follow flag set");
  const dirOpen = opens.find(entry => entry.path === aaKeyPaths(homeDir).dir);
  assert.equal(dirOpen, undefined, "read does not open the directory");
});

test("B2 a key file swapped for a symbolic link between check and open is not read", { skip: skipWindows || constants.O_NOFOLLOW === undefined }, async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: FAKE });
  const { file } = aaKeyPaths(homeDir);
  const decoy = join(homeDir, "decoy.txt");
  await writeFile(decoy, `${OTHER_KEY}\n`, { mode: 0o600 });
  let swapped = false;
  const fs = { ...fsp, lstat: async path => {
    const stat = await fsp.lstat(path);
    if (path === file && !swapped) { swapped = true; await rm(file); await symlink(decoy, file); }
    return stat;
  } };
  const resolved = await resolveArtificialAnalysisKey({ homeDir, env: noEnv, fs });
  assert.equal(swapped, true);
  assert.equal(resolved.key, null);
  assert.match(resolved.problem, /symbolic link|changed/);
  assertNoLeak(JSON.stringify(resolved), OTHER_KEY, "resolution");
});

test("B2 remove validates the open descriptor and does not delete a file swapped for a symbolic link", { skip: skipWindows || constants.O_NOFOLLOW === undefined }, async () => {
  const homeDir = await tempHome();
  await storeKey({ homeDir, key: FAKE });
  const { file } = aaKeyPaths(homeDir);
  const decoy = join(homeDir, "decoy.txt");
  await writeFile(decoy, "decoy\n", { mode: 0o600 });
  let swapped = false;
  const fs = { ...fsp, lstat: async path => {
    const stat = await fsp.lstat(path);
    if (path === file && !swapped) { swapped = true; await rm(file); await symlink(decoy, file); }
    return stat;
  } };
  await assert.rejects(removeKey({ homeDir, env: noEnv, fs }), /symbolic link|changed/);
  assert.equal((await lstat(file)).isSymbolicLink(), true, "the planted link was left alone");
  assert.equal(await readFile(decoy, "utf8"), "decoy\n");
});

test("B2 the directory used by the atomic write is opened without following links and must be the validated one", { skip: skipWindows || constants.O_NOFOLLOW === undefined }, async () => {
  const homeDir = await tempHome();
  const { dir, file } = aaKeyPaths(homeDir);
  const opens = [];
  const fs = { ...fsp, open: async (path, flags, mode) => { opens.push({ path, flags }); return fsp.open(path, flags, mode); } };
  await storeKey({ homeDir, key: FAKE, fs, open: fs.open });
  const dirOpen = opens.find(entry => entry.path === dir);
  assert.ok(dirOpen, "directory opened through fs.open");
  assert.ok(dirOpen.flags & constants.O_NOFOLLOW, "no-follow flag set on the directory");
  assert.ok(dirOpen.flags & constants.O_DIRECTORY, "directory flag set");
  // a directory that is not the one that was validated (swapped after the check) stops the write
  await rm(file);
  const swappedDir = { ...fsp, open: async (path, flags, mode) => {
    const handle = await fsp.open(path, flags, mode);
    if (path !== dir) return handle;
    return new Proxy(handle, { get: (target, prop) => prop === "stat" ? async () => ({ ...(await target.stat()), isDirectory: () => true, ino: -1 }) : typeof target[prop] === "function" ? target[prop].bind(target) : target[prop] });
  } };
  await assert.rejects(storeKey({ homeDir, key: OTHER_KEY, fs: swappedDir }), /changed/);
  assert.equal(existsSync(file), false);
});

const keyShaped = ["ZZ", "Yq7+Kd", "/m3Xv9", String(process.pid)].join("");
for (const argv of [
  ["aa-key", keyShaped],
  ["aa-key", "set", "--json", keyShaped],
  ["aa-key", "--json", keyShaped],
  ["aa-key", "--json", "set", keyShaped],
  ["aa-key", "check", keyShaped, "--json"],
  ["aa-key", "status", `--json=${keyShaped}`],
  ["aa-key", "--cwd", keyShaped],
  ["aa-key", "remove", "--", keyShaped],
  ["aa-key", "set", `--${keyShaped}`],
  ["aa-key", "set", "status", keyShaped]
]) {
  test(`B3 parseArgs never echoes an unexpected token: ${argv.map(token => token === keyShaped ? "<token>" : token.replace(keyShaped, "<token>")).join(" ")}`, () => {
    const error = (() => { try { parseArgs(argv); } catch (caught) { return caught; } return null; })();
    assert.ok(error, "refused");
    assertNoLeak(error.message, keyShaped, "error message");
    assert.match(error.message, /aa-key \[set\|status\|check\|remove\] \[--json\]/);
  });
}

test("B3 the bin entry prints no key-shaped argument on standard error or output", () => {
  const home = process.env.TMPDIR ?? tmpdir();
  for (const argv of [["aa-key", keyShaped], ["aa-key", "set", "--json", keyShaped]]) {
    const run = spawnSync(process.execPath, [join(repo, "bin", "kairo.js"), ...argv], { encoding: "utf8", env: { PATH: process.env.PATH, HARNESS_HOME: home } });
    assert.notEqual(run.status, 0);
    assertNoLeak(`${run.stdout}\n${run.stderr}`, keyShaped, "bin output");
  }
});

test("B4 a Kairo home that is itself a bare repository is refused", async () => {
  const homeDir = await tempHome();
  for (const name of ["objects", "refs"]) await mkdir(join(homeDir, name));
  await writeFile(join(homeDir, "HEAD"), "ref: refs/heads/main\n");
  await assert.rejects(storeKey({ homeDir, key: FAKE }), /bare git repository|git repository/);
  assert.equal(existsSync(aaKeyPaths(homeDir).dir), false);
  assert.match((await resolveArtificialAnalysisKey({ homeDir, env: noEnv })).problem ?? "", /git repository/);
});

test("B4 a bare repository above the Kairo home is refused, and so is a bare .harness directory", async () => {
  const base = await tempHome();
  const bare = join(base, "bare.git");
  for (const name of ["objects", "refs"]) await mkdir(join(bare, name), { recursive: true });
  await writeFile(join(bare, "HEAD"), "ref: refs/heads/main\n");
  const homeDir = join(bare, "home");
  await mkdir(homeDir, { mode: 0o700 });
  await assert.rejects(storeKey({ homeDir, key: FAKE }), /git repository/);
  const other = await tempHome();
  const root = join(other, ".harness");
  for (const name of ["objects", "refs"]) await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, "HEAD"), "ref: refs/heads/main\n");
  await assert.rejects(storeKey({ homeDir: other, key: FAKE }), /git repository/);
});

test("A1 the hidden prompt restores raw mode and detaches when the stream errors or ends", async () => {
  for (const [event, payload] of [["error", new Error(`stream broke ${FAKE}`)], ["end", undefined], ["close", undefined]]) {
    const stdin = new EventEmitter();
    const raw = [];
    Object.assign(stdin, { isTTY: true, setRawMode: value => raw.push(value), resume() {}, pause() {} });
    const written = [];
    const promise = readKeyFromInput({ stdin, stdout: { write: text => written.push(String(text)) } });
    await new Promise(resolveTick => setImmediate(resolveTick));
    stdin.emit(event, payload);
    const error = await promise.then(() => null, caught => caught);
    assert.ok(error instanceof AaKeyError, `${event} rejects with an AaKeyError`);
    assertNoLeak(error.message, FAKE, `${event} error`);
    assert.deepEqual(raw, [true, false], `${event} restores raw mode`);
    assert.equal(stdin.listenerCount("data"), 0);
    assert.equal(stdin.listenerCount("error"), 0);
  }
});

test("A2 oversized standard input is refused without echoing it and without reading all of it", async () => {
  let produced = 0;
  const big = "Q".repeat(4096);
  async function* chunks() { for (let index = 0; index < 1000; index++) { produced++; yield `${big}${FAKE}`; } }
  const error = await readKeyFromInput({ stdin: Readable.from(chunks()) }).then(() => null, caught => caught);
  assert.ok(error instanceof AaKeyError);
  assert.equal(error.code, "input_too_large");
  assertNoLeak(error.message + error.stack, FAKE, "error");
  assert.ok(!error.message.includes("QQQQQQQQ"));
  assert.ok(produced < 1000, `stopped reading early (read ${produced} chunks)`);
  const ok = await readKeyFromInput({ stdin: Readable.from([`\n\n${FAKE}\n`]) });
  assert.equal(ok, FAKE);
});

test("R6 check sends its single request to page 1 of the documented endpoint and accepts a data array", async () => {
  const homeDir = await tempHome();
  const calls = [];
  const result = await checkKey({ homeDir, env: { [AA_KEY_ENV]: KEY }, fetchImpl: async (url, init) => { calls.push({ url, init }); return response(200, { data: [] }); } });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(AA_FREE_MODELS_URL, "https://artificialanalysis.ai/api/v2/language/models/free");
  const url = new URL(calls[0].url);
  assert.equal(url.origin + url.pathname, AA_FREE_MODELS_URL);
  assert.equal(url.searchParams.get("page") ?? "1", "1");
  assert.equal(calls[0].init.redirect, "manual");
  const bad = await checkKey({ homeDir, env: { [AA_KEY_ENV]: KEY }, fetchImpl: async () => response(200, { data: {} }) });
  assert.equal(bad.kind, "unexpected");
});

test("R6 the legacy models URL constant is gone", () => {
  assert.equal("AA_MODELS_URL" in keyModule, false);
});
