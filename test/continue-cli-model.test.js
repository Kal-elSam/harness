// kairo continue --model (correction batch L8, "kairo continue: Resolver y validar el modelo efectivo antes de lanzar"), through the real
// CLI. A launch needs a terminal, so the CLI runs on a pseudo-terminal (python3's pty module, used only as a terminal host). The `claude`
// it starts is a fake binary in a scratch PATH that only records its argv: no provider runs.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { billingWorld } from "./helpers/billing-world.js";

const BIN = new URL("../bin/kairo.js", import.meta.url).pathname;
const PYTHON = ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"].find((path) => existsSync(path));
const supported = Boolean(PYTHON) && (process.platform === "darwin" || process.platform === "linux");
// Runs argv with a new pseudo-terminal as its stdin, stdout and stderr, prints what it wrote and exits with its exit code. (pty.spawn is
// not used: on macOS it can wait forever on the master after the child exits.)
const PTY_HOST = [
  "import os, pty, select, subprocess, sys",
  "master, slave = pty.openpty()",
  "child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)",
  "os.close(slave)",
  "out = b''",
  "while True:",
  "    ready, _, _ = select.select([master], [], [], 0.1)",
  "    if ready:",
  "        try:",
  "            chunk = os.read(master, 65536)",
  "        except OSError:",
  "            break",
  "        if not chunk:",
  "            break",
  "        out += chunk",
  "    elif child.poll() is not None:",
  "        break",
  "sys.stdout.buffer.write(out)",
  "sys.exit(child.wait())"
].join("\n");
const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

function world(t) {
  const w = billingWorld({ claudeSettings: { model: "sonnet" } });
  t.after(w.cleanup);
  execFileSync("git", ["init", "-q", w.project]);
  mkdirSync(join(w.project, "odd", "tasks"), { recursive: true });
  writeFileSync(join(w.project, "odd", "tasks", "f.md"), "# F\nBranch: main\n\n## Tasks\n- [ ] T1 one\n\n## Log\n");
  const bin = join(w.home, "fake-bin");
  mkdirSync(bin);
  const log = join(w.home, "claude-argv.log");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > ${quote(log)}\nexit 0\n`);
  chmodSync(join(bin, "claude"), 0o755);
  // node runs by its absolute path; PATH holds only the fake claude and the system tools (git), so no other local tool (engram) is reached.
  const env = { HOME: w.home, HARNESS_HOME: w.home, PATH: `${bin}:/usr/bin:/bin`, TERM: "dumb", KAIRO_HOST: "claude-code" };
  return { w, log, env };
}

/** `kairo continue ARGS` on a pseudo-terminal. Returns the exit code, the combined output and the argv the fake claude received. */
function continueOnTty({ w, log, env }, args) {
  const argv = [process.execPath, BIN, "continue", "--host", "claude", "--feature", "f", "--cwd", w.project, ...args];
  const run = spawnSync(PYTHON, ["-I", "-c", PTY_HOST, ...argv], { env, encoding: "utf8", timeout: 60_000, input: "" });
  return { status: run.status, output: `${run.stdout}${run.stderr}`, argv: existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : null };
}

test("kairo continue --model claude-sonnet-5-5 starts the session with exactly that model", { skip: !supported && "needs python3 to host a pseudo-terminal" }, (t) => {
  const ctx = world(t);
  const run = continueOnTty(ctx, ["--model", "claude-sonnet-5-5"]);
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(run.argv?.slice(0, 2), ["--model", "claude-sonnet-5-5"], run.output);
  assert.match(run.argv[2], /Resume the feature "f"/);
});

test("kairo continue --model with a blocked or unknown value exits 1 and starts nothing", { skip: !supported && "needs python3 to host a pseudo-terminal" }, (t) => {
  for (const model of ["fable", "claude-made-up-9"]) {
    const ctx = world(t);
    const run = continueOnTty(ctx, ["--model", model]);
    assert.equal(run.status, 1, `${model}: ${run.output}`);
    assert.equal(run.argv, null, `${model}: the fake claude was never started`);
    assert.match(run.output, new RegExp(`kairo continue: launch refused: ${model} is blocked by billing`));
  }
});

test("kairo continue without --model keeps resolving the session model (Claude settings)", { skip: !supported && "needs python3 to host a pseudo-terminal" }, (t) => {
  const ctx = world(t);
  const run = continueOnTty(ctx, []);
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(run.argv?.slice(0, 2), ["--model", "sonnet"], run.output);
});

test("kairo continue --model without a value is refused before anything runs", (t) => {
  const ctx = world(t);
  const run = spawnSync(process.execPath, [BIN, "continue", "--cwd", ctx.w.project, "--model"], { env: ctx.env, encoding: "utf8", timeout: 30_000 });
  assert.notEqual(run.status, 0);
  assert.match(`${run.stdout}${run.stderr}`, /--model/);
  assert.equal(existsSync(ctx.log), false);
});
