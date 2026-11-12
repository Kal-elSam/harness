import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  PromptInputClosedError,
  assertExplicitApplyConsent,
  isAffirmativeAnswer,
  promptApplyConfirmation,
  shouldPromptApplyConfirmation
} from "../src/global/apply-confirmation.js";
import { installGlobalHarness } from "../src/global/global-installer.js";
import { harnessHomePaths } from "../src/global/paths.js";
import { runHarnessSetup } from "../src/global/setup.js";
import { runHarnessSync } from "../src/global/sync.js";
import { runHarnessUpgrade } from "../src/global/upgrade.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const harnessBin = join(packageRoot, "bin/harness.js");
const baseOptions = {
  packageRoot,
  packageName: "@kal-elsam/kairo-runtime",
  cliVersion: "0.18.0"
};

async function createFakeHome({ withCursorConfig = false } = {}) {
  const homeDir = await mkdtemp(join(tmpdir(), "harness-confirm-home-"));
  await mkdir(join(homeDir, ".cursor"), { recursive: true });
  await mkdir(join(homeDir, ".codex"), { recursive: true });

  if (withCursorConfig) {
    await writeFile(join(homeDir, ".cursor", "AGENTS.md"), "# user-owned content\n");
  }

  return homeDir;
}

function runHarness(args, homeDir) {
  return spawnSync(process.execPath, [harnessBin, ...args], {
    cwd: packageRoot,
    encoding: "utf8",
    env: { ...process.env, HARNESS_HOME: homeDir }
  });
}

test("shouldPromptApplyConfirmation only applies in interactive apply mode", () => {
  assert.equal(
    shouldPromptApplyConfirmation({ applying: true, interactive: true }),
    true
  );
  assert.equal(
    shouldPromptApplyConfirmation({ applying: true, interactive: false }),
    false
  );
  assert.equal(
    shouldPromptApplyConfirmation({ applying: true, interactive: true, confirm: true }),
    false
  );
  assert.equal(
    shouldPromptApplyConfirmation({ applying: false, interactive: true }),
    false
  );
  assert.equal(
    shouldPromptApplyConfirmation({ applying: true, interactive: true, dryRun: true }),
    false
  );
  assert.equal(
    shouldPromptApplyConfirmation({ applying: true, interactive: true, json: true }),
    false
  );
});

test("assertExplicitApplyConsent requires explicit flags in non-interactive apply mode", () => {
  assert.doesNotThrow(() => assertExplicitApplyConsent({
    applying: true,
    interactive: false,
    yes: true,
    command: "sync"
  }));

  assert.doesNotThrow(() => assertExplicitApplyConsent({
    applying: true,
    interactive: false,
    confirm: true,
    command: "sync"
  }));

  assert.doesNotThrow(() => assertExplicitApplyConsent({
    applying: true,
    interactive: false,
    noPreflight: true,
    command: "sync"
  }));

  assert.throws(
    () => assertExplicitApplyConsent({
      applying: true,
      interactive: false,
      command: "sync"
    }),
    /Non-interactive sync requires --yes, --confirm, or --no-preflight/
  );
});

test("promptApplyConfirmation declines on no", async () => {
  const approved = await promptApplyConfirmation({
    command: "sync",
    createPrompt: () => {
      const prompt = async () => "no";
      prompt.close = async () => {};
      return prompt;
    }
  });

  assert.equal(approved, false);
});

test("sync interactive decline cancels without writing", async () => {
  const homeDir = await createFakeHome();
  await installGlobalHarness({ components: ["orchestrator", "sdd-core"], ...baseOptions, homeDir });

  const assetPath = join(
    harnessHomePaths(homeDir).root,
    "components",
    "sdd-core",
    "workflow.md"
  );
  await unlink(assetPath);

  const outcome = await runHarnessSync({
    ...baseOptions,
    homeDir,
    interactive: true,
    createPrompt: () => {
      const prompt = async () => "n";
      prompt.close = async () => {};
      return prompt;
    }
  });

  assert.equal(outcome.action, "cancelled");
  assert.equal(outcome.wrote, false);
  assert.equal(existsSync(assetPath), false);
});

test("sync --confirm applies without interactive prompt", async () => {
  const homeDir = await createFakeHome();
  await installGlobalHarness({ components: ["orchestrator", "sdd-core"], ...baseOptions, homeDir });

  const assetPath = join(
    harnessHomePaths(homeDir).root,
    "components",
    "sdd-core",
    "workflow.md"
  );
  await unlink(assetPath);

  let prompted = false;
  const outcome = await runHarnessSync({
    ...baseOptions,
    homeDir,
    confirm: true,
    interactive: true,
    createPrompt: () => {
      prompted = true;
      const prompt = async () => "n";
      prompt.close = async () => {};
      return prompt;
    }
  });

  assert.equal(prompted, false);
  assert.equal(outcome.action, "repaired");
  assert.equal(existsSync(assetPath), true);
});

test("non-interactive setup without explicit consent fails fast", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);

  await assert.rejects(
    () => runHarnessSetup({
      ...baseOptions,
      homeDir,
      agents: ["cursor"],
      interactive: false
    }),
    /Non-interactive setup requires/
  );
  assert.equal(existsSync(paths.statePath), false);
});

test("non-interactive setup --confirm applies with preflight", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);

  const outcome = await runHarnessSetup({
    ...baseOptions,
    homeDir,
    agents: ["cursor"],
    confirm: true,
    interactive: false
  });

  assert.equal(outcome.cancelled, false);
  assert.equal(existsSync(paths.statePath), true);
  assert.ok(existsSync(join(homeDir, ".cursor", "AGENTS.md")));
});

test("kairo setup --agents cursor in non-TTY rejects without consent", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);

  const cli = runHarness(["setup", "--agents", "cursor"], homeDir);
  assert.notEqual(cli.status, 0, cli.stderr);
  assert.match(cli.stderr, /Non-interactive setup requires/);
  assert.equal(existsSync(paths.statePath), false);
});

test("kairo setup --confirm --agents cursor applies with preflight", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);

  const cli = runHarness(["setup", "--confirm", "--agents", "cursor"], homeDir);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Kairo Runtime preflight — setup/);
  assert.equal(existsSync(paths.statePath), true);
  assert.ok(existsSync(join(homeDir, ".cursor", "AGENTS.md")));
});

test("kairo setup --dry-run --agents cursor writes nothing", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);

  const cli = runHarness(["setup", "--dry-run", "--agents", "cursor"], homeDir);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Dry run: nothing was written/);
  assert.equal(existsSync(paths.statePath), false);
});

test("setup --yes interactive decline cancels after preflight", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);

  const outcome = await runHarnessSetup({
    ...baseOptions,
    homeDir,
    yes: true,
    agents: ["cursor"],
    interactive: true,
    createPrompt: () => {
      const prompt = async () => "no";
      prompt.close = async () => {};
      return prompt;
    }
  });

  assert.equal(outcome.cancelled, true);
  assert.equal(existsSync(paths.statePath), false);
});

test("non-interactive sync without explicit consent fails fast", async () => {
  const homeDir = await createFakeHome();
  await installGlobalHarness({ components: ["orchestrator", "sdd-core"], ...baseOptions, homeDir });

  const assetPath = join(
    harnessHomePaths(homeDir).root,
    "components",
    "sdd-core",
    "workflow.md"
  );
  await unlink(assetPath);

  await assert.rejects(
    () => runHarnessSync({
      ...baseOptions,
      homeDir,
      interactive: false
    }),
    /Non-interactive sync requires/
  );
});

test("non-interactive sync --yes CLI applies without blocking", async () => {
  const homeDir = await createFakeHome();
  await installGlobalHarness({ components: ["orchestrator", "sdd-core"], ...baseOptions, homeDir });

  const assetPath = join(
    harnessHomePaths(homeDir).root,
    "components",
    "sdd-core",
    "workflow.md"
  );
  await unlink(assetPath);

  const cli = runHarness(["sync", "--yes"], homeDir);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Applied repairs:/);
  assert.equal(existsSync(assetPath), true);
});

test("upgrade interactive decline cancels without writing", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);
  await installGlobalHarness({ components: ["orchestrator", "sdd-core"], ...baseOptions, homeDir });

  const stateBefore = await readFile(paths.statePath, "utf8");

  const outcome = await runHarnessUpgrade({
    ...baseOptions,
    homeDir,
    yes: true,
    interactive: true,
    fetchVersion: async () => "9.9.9",
    createPrompt: () => {
      const prompt = async () => "no";
      prompt.close = async () => {};
      return prompt;
    }
  });

  assert.equal(outcome.cancelled, true);
  assert.equal(outcome.wrote, false);
  assert.equal(await readFile(paths.statePath, "utf8"), stateBefore);
});

test("upgrade --confirm applies without interactive prompt", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  await installGlobalHarness({ components: ["orchestrator", "sdd-core"], ...baseOptions, homeDir });

  let prompted = false;
  const outcome = await runHarnessUpgrade({
    ...baseOptions,
    homeDir,
    yes: true,
    confirm: true,
    interactive: true,
    fetchVersion: async () => "9.9.9",
    createPrompt: () => {
      prompted = true;
      const prompt = async () => "no";
      prompt.close = async () => {};
      return prompt;
    }
  });

  assert.equal(prompted, false);
  assert.equal(outcome.wrote, true);
});

// ---- Answer interpretation: only y/yes (or an empty line where yes is the default) is consent ----

async function treeSignature(root) {
  const entries = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        entries.push(`d ${full.slice(root.length)}`);
        await walk(full);
      } else {
        const hash = createHash("sha256").update(await readFile(full)).digest("hex");
        entries.push(`f ${full.slice(root.length)} ${hash}`);
      }
    }
  }
  await walk(root);
  return entries.sort().join("\n");
}

// A prompt factory that serves the scripted answers in order. A null answer is the end of input.
function scriptedPrompts(answers) {
  const asked = [];
  const createPrompt = () => {
    const prompt = async (question) => {
      asked.push(question);
      const answer = answers.length > 0 ? answers.shift() : null;
      if (answer === null) throw new PromptInputClosedError();
      return answer;
    };
    prompt.close = async () => {};
    return prompt;
  };
  return { createPrompt, asked };
}

const NOT_CONSENT = ["maybe", "x", "perhaps later", "ok", "yep", "ye", "0", "yes please", "nope", "no thanks"];
const CONSENT = ["y", "yes", "YES", "Y", " Yes ", "\ty\t"];
const DECLINE = ["n", "no", "N", "NO", "  no  "];

test("isAffirmativeAnswer: y/yes in any case, empty only with a yes default, everything else is not consent", () => {
  for (const answer of CONSENT) assert.equal(isAffirmativeAnswer(answer, { defaultYes: true }), true, answer);
  for (const answer of CONSENT) assert.equal(isAffirmativeAnswer(answer, { defaultYes: false }), true, answer);
  assert.equal(isAffirmativeAnswer("", { defaultYes: true }), true);
  assert.equal(isAffirmativeAnswer("   ", { defaultYes: true }), true);
  assert.equal(isAffirmativeAnswer("", { defaultYes: false }), false);
  for (const answer of [...DECLINE, ...NOT_CONSENT]) assert.equal(isAffirmativeAnswer(answer, { defaultYes: true }), false, answer);
  assert.equal(isAffirmativeAnswer(undefined, { defaultYes: true }), false);
  assert.equal(isAffirmativeAnswer(null, { defaultYes: true }), false);
});

test("promptApplyConfirmation (default question): only y, yes or an empty line approve", async () => {
  for (const answer of [...CONSENT, ""]) {
    const { createPrompt } = scriptedPrompts([answer]);
    assert.equal(await promptApplyConfirmation({ command: "sync", createPrompt }), true, JSON.stringify(answer));
  }
  for (const answer of [...DECLINE, ...NOT_CONSENT]) {
    const { createPrompt } = scriptedPrompts([answer]);
    assert.equal(await promptApplyConfirmation({ command: "sync", createPrompt }), false, JSON.stringify(answer));
  }
});

test("promptApplyConfirmation (default question): the end of input cancels and keeps the prompt text", async () => {
  const { createPrompt, asked } = scriptedPrompts([null]);
  assert.equal(await promptApplyConfirmation({ command: "upgrade", createPrompt }), false);
  assert.deepEqual(asked, ["Apply managed changes for upgrade? [Y/n]: "]);
});

test("promptApplyConfirmation with a caller-specific question keeps its previous interpretation", async () => {
  const question = "Include private paths in this review? [Y/n]: ";
  const { createPrompt } = scriptedPrompts(["maybe"]);
  assert.equal(await promptApplyConfirmation({ command: "review", question, createPrompt }), true);
  const declined = scriptedPrompts(["n"]);
  assert.equal(await promptApplyConfirmation({ command: "review", question, createPrompt: declined.createPrompt }), false);
});

test("the readline prompt rejects with PromptInputClosedError when the input ends without a line", () => {
  const script = `
    import { createReadlinePrompt } from ${JSON.stringify(new URL("../src/global/apply-confirmation.js", import.meta.url).href)};
    const prompt = createReadlinePrompt({ rejectOnClose: true });
    try { await prompt("Q? "); console.log("ANSWERED"); }
    catch (error) { console.log("CLOSED:" + error.code); }
  `;
  const closed = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", input: "" });
  assert.match(closed.stdout, /CLOSED:INPUT_CLOSED/);
  assert.equal(closed.status, 0);
  const partial = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", input: "yes" });
  assert.match(partial.stdout, /CLOSED:INPUT_CLOSED/);
  const empty = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", input: "\n" });
  assert.match(empty.stdout, /ANSWERED/);
});

test("promptApplyConfirmation on the real readline prompt: closed input, partial line and other text cancel", () => {
  const script = `
    import { promptApplyConfirmation } from ${JSON.stringify(new URL("../src/global/apply-confirmation.js", import.meta.url).href)};
    console.log("RESULT:" + await promptApplyConfirmation({ command: "sync" }));
  `;
  const run = (input) => spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", input });
  assert.match(run("").stdout, /RESULT:false/);
  assert.match(run("yes").stdout, /RESULT:false/);
  assert.match(run("maybe\n").stdout, /RESULT:false/);
  assert.match(run("n\n").stdout, /RESULT:false/);
  assert.match(run("y\n").stdout, /RESULT:true/);
  assert.match(run("YES\n").stdout, /RESULT:true/);
  assert.match(run("\n").stdout, /RESULT:true/);
});

test("the default readline prompt keeps its behavior: the question stays unsettled when the input ends", () => {
  const script = `
    import { createReadlinePrompt } from ${JSON.stringify(new URL("../src/global/apply-confirmation.js", import.meta.url).href)};
    const prompt = createReadlinePrompt();
    process.on("exit", () => console.log("EXIT-WITHOUT-ANSWER"));
    try { await prompt("Q? "); console.log("ANSWERED"); } catch (error) { console.log("REJECTED"); }
  `;
  const closed = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", input: "" });
  assert.match(closed.stdout, /EXIT-WITHOUT-ANSWER/);
  assert.doesNotMatch(closed.stdout, /ANSWERED|REJECTED/);
  const answered = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", input: "y\n" });
  assert.match(answered.stdout, /ANSWERED/);
});

async function setupFixture() {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const workspaceRoot = await mkdtemp(join(tmpdir(), "harness-confirm-ws-"));
  return { homeDir, workspaceRoot };
}

function readlineSetup({ homeDir, workspaceRoot }, answers) {
  const scripted = scriptedPrompts(answers);
  const run = runHarnessSetup({
    ...baseOptions,
    homeDir,
    workspaceRoot,
    interactive: true,
    // The readline questions are reached only when the Clack wizard is not selected: an interactive run with --json.
    json: true,
    env: {},
    createPrompt: scripted.createPrompt
  });
  return { run, scripted };
}

test("readline setup: an answer that is not y/yes/empty/n/no cancels and writes nothing", async () => {
  for (const answer of NOT_CONSENT) {
    const fixture = await setupFixture();
    const before = [await treeSignature(fixture.homeDir), await treeSignature(fixture.workspaceRoot)];
    const { run } = readlineSetup(fixture, ["", "", answer]);
    const outcome = await run;
    assert.equal(outcome.cancelled, true, answer);
    assert.equal(outcome.result, undefined, answer);
    assert.deepEqual([await treeSignature(fixture.homeDir), await treeSignature(fixture.workspaceRoot)], before, answer);
    assert.equal(existsSync(harnessHomePaths(fixture.homeDir).statePath), false, answer);
  }
});

test("readline setup: n and no cancel, closed input cancels, nothing is written", async () => {
  for (const answers of [["", "", "n"], ["", "", "no"], ["", "", null], [null], ["", null]]) {
    const fixture = await setupFixture();
    const before = [await treeSignature(fixture.homeDir), await treeSignature(fixture.workspaceRoot)];
    const outcome = await readlineSetup(fixture, answers).run;
    assert.equal(outcome.cancelled, true, JSON.stringify(answers));
    assert.deepEqual([await treeSignature(fixture.homeDir), await treeSignature(fixture.workspaceRoot)], before, JSON.stringify(answers));
  }
});

test("readline setup: y, yes, YES and an empty line apply", async () => {
  for (const answer of ["y", "yes", "YES", ""]) {
    const fixture = await setupFixture();
    const { run } = readlineSetup(fixture, ["", "", answer, ""]);
    const outcome = await run;
    assert.equal(outcome.cancelled, false, JSON.stringify(answer));
    assert.equal(existsSync(harnessHomePaths(fixture.homeDir).statePath), true, JSON.stringify(answer));
  }
});

test("setup shared confirmation (flag-driven path): maybe and the end of input cancel, y applies", async () => {
  for (const answer of ["maybe", "x", null]) {
    const fixture = await setupFixture();
    const before = await treeSignature(fixture.homeDir);
    const outcome = await runHarnessSetup({
      ...baseOptions, ...fixture, yes: true, agents: ["cursor"], interactive: true, env: {},
      createPrompt: scriptedPrompts([answer]).createPrompt
    });
    assert.equal(outcome.cancelled, true, String(answer));
    assert.equal(await treeSignature(fixture.homeDir), before, String(answer));
  }
  for (const answer of ["y", "yes", ""]) {
    const fixture = await setupFixture();
    const outcome = await runHarnessSetup({
      ...baseOptions, ...fixture, yes: true, agents: ["cursor"], interactive: true, env: {},
      createPrompt: scriptedPrompts([answer]).createPrompt
    });
    assert.equal(outcome.cancelled, false, answer);
    assert.equal(existsSync(harnessHomePaths(fixture.homeDir).statePath), true, answer);
  }
});

test("sync: maybe, x and the end of input cancel without writing; y applies", async () => {
  for (const answer of ["maybe", "x", null]) {
    const homeDir = await createFakeHome();
    await installGlobalHarness({ components: ["orchestrator", "sdd-core"], ...baseOptions, homeDir });
    const assetPath = join(harnessHomePaths(homeDir).root, "components", "sdd-core", "workflow.md");
    await unlink(assetPath);
    const before = await treeSignature(homeDir);
    const outcome = await runHarnessSync({ ...baseOptions, homeDir, interactive: true, createPrompt: scriptedPrompts([answer]).createPrompt });
    assert.equal(outcome.action, "cancelled", String(answer));
    assert.equal(outcome.wrote, false, String(answer));
    assert.equal(await treeSignature(homeDir), before, String(answer));
  }
  const homeDir = await createFakeHome();
  await installGlobalHarness({ components: ["orchestrator", "sdd-core"], ...baseOptions, homeDir });
  const assetPath = join(harnessHomePaths(homeDir).root, "components", "sdd-core", "workflow.md");
  await unlink(assetPath);
  const outcome = await runHarnessSync({ ...baseOptions, homeDir, interactive: true, createPrompt: scriptedPrompts(["y"]).createPrompt });
  assert.equal(outcome.wrote, true);
  assert.equal(existsSync(assetPath), true);
});

test("upgrade: maybe, x and the end of input cancel without writing; yes applies", async () => {
  for (const answer of ["maybe", "x", null]) {
    const homeDir = await createFakeHome({ withCursorConfig: true });
    await installGlobalHarness({ components: ["orchestrator", "sdd-core"], ...baseOptions, homeDir });
    const before = await treeSignature(homeDir);
    const outcome = await runHarnessUpgrade({
      ...baseOptions, homeDir, yes: true, interactive: true, fetchVersion: async () => "9.9.9",
      createPrompt: scriptedPrompts([answer]).createPrompt
    });
    assert.equal(outcome.cancelled, true, String(answer));
    assert.equal(outcome.wrote, false, String(answer));
    assert.equal(await treeSignature(homeDir), before, String(answer));
  }
  const homeDir = await createFakeHome({ withCursorConfig: true });
  await installGlobalHarness({ components: ["orchestrator", "sdd-core"], ...baseOptions, homeDir });
  const outcome = await runHarnessUpgrade({
    ...baseOptions, homeDir, yes: true, interactive: true, fetchVersion: async () => "9.9.9",
    createPrompt: scriptedPrompts(["yes"]).createPrompt
  });
  assert.equal(outcome.wrote, true);
});

test("the yes, confirm and JSON forms never ask and keep applying", async () => {
  const unusedPrompt = () => { throw new Error("must not prompt"); };
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const workspaceRoot = await mkdtemp(join(tmpdir(), "harness-confirm-ws-"));
  const confirmed = await runHarnessSetup({
    ...baseOptions, homeDir, workspaceRoot, confirm: true, agents: ["cursor"], interactive: true, env: {}, createPrompt: unusedPrompt
  });
  assert.equal(confirmed.cancelled, false);
  assert.equal(existsSync(harnessHomePaths(homeDir).statePath), true);

  const jsonHome = await createFakeHome({ withCursorConfig: true });
  const jsonRun = await runHarnessSetup({
    ...baseOptions, homeDir: jsonHome, workspaceRoot, yes: true, json: true, agents: ["cursor"], interactive: true, env: {}, createPrompt: unusedPrompt
  });
  assert.equal(jsonRun.cancelled, false);
  assert.equal(existsSync(harnessHomePaths(jsonHome).statePath), true);

  const nonInteractiveHome = await createFakeHome({ withCursorConfig: true });
  const flagRun = await runHarnessSetup({
    ...baseOptions, homeDir: nonInteractiveHome, workspaceRoot, yes: true, agents: ["cursor"], interactive: false, env: {}, createPrompt: unusedPrompt
  });
  assert.equal(flagRun.cancelled, false);
  assert.equal(existsSync(harnessHomePaths(nonInteractiveHome).statePath), true);
});
