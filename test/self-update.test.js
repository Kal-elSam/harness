import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGlobalInstallSpec,
  compareSemver,
  detectInstallPackageManager,
  runSelfUpdate
} from "../src/global/self-update.js";

test("compareSemver orders patch/minor/major", () => {
  assert.equal(compareSemver("0.13.1", "0.13.1"), 0);
  assert.equal(compareSemver("0.13.1", "0.13.2"), -1);
  assert.equal(compareSemver("0.14.0", "0.13.2"), 1);
  assert.equal(compareSemver("bad", "0.1.0"), null);
});

test("detectInstallPackageManager reads user agent", () => {
  assert.equal(detectInstallPackageManager({}), "npm");
  assert.equal(detectInstallPackageManager({ npm_config_user_agent: "pnpm/10.0.0" }), "pnpm");
  assert.equal(detectInstallPackageManager({ npm_execpath: "/x/yarn.js" }), "yarn");
});

test("buildGlobalInstallSpec prefers npm install -g by default", () => {
  assert.deepEqual(buildGlobalInstallSpec("@kal-elsam/kairo-runtime", "0.14.0", "npm"), {
    command: "npm",
    args: ["install", "-g", "@kal-elsam/kairo-runtime@0.14.0"],
    display: "npm install -g @kal-elsam/kairo-runtime@0.14.0"
  });
  assert.match(buildGlobalInstallSpec("@kal-elsam/kairo-runtime", "0.14.0", "pnpm").display, /pnpm add -g/);
});

test("runSelfUpdate reports current without installing", async () => {
  const calls = [];
  const report = await runSelfUpdate({
    packageName: "@kal-elsam/kairo-runtime",
    cliVersion: "0.13.1",
    json: true,
    fetchVersion: async () => "0.13.1",
    runCommand: async (command, args) => {
      calls.push({ command, args });
      return { status: 0, stdout: "", stderr: "" };
    }
  });
  assert.equal(report.state, "current");
  assert.equal(report.applied, false);
  assert.equal(calls.length, 0);
});

test("runSelfUpdate with --yes installs when behind", async () => {
  const calls = [];
  const report = await runSelfUpdate({
    packageName: "@kal-elsam/kairo-runtime",
    cliVersion: "0.13.1",
    yes: true,
    json: true,
    fetchVersion: async () => "0.14.0",
    detectManager: () => "npm",
    runCommand: async (command, args) => {
      calls.push({ command, args });
      return { status: 0, stdout: "ok", stderr: "" };
    }
  });
  assert.equal(report.state, "behind");
  assert.equal(report.applied, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ["install", "-g", "@kal-elsam/kairo-runtime@0.14.0"]);
});

test("runSelfUpdate without --yes does not install when behind", async () => {
  const calls = [];
  const report = await runSelfUpdate({
    packageName: "@kal-elsam/kairo-runtime",
    cliVersion: "0.13.1",
    yes: false,
    json: true,
    fetchVersion: async () => "0.14.0",
    runCommand: async (command, args) => {
      calls.push({ command, args });
      return { status: 0, stdout: "", stderr: "" };
    }
  });
  assert.equal(report.state, "behind");
  assert.equal(report.applied, false);
  assert.equal(calls.length, 0);
  assert.match(report.nextAction, /update --yes|npm install -g/);
});

const ORDER = ["0.36.0", "0.37.0-beta.1", "0.37.0-beta.2", "0.37.0-beta.10", "0.37.0-rc.1", "0.37.0", "0.37.1"];

function assertOrdering(compare) {
  for (let i = 0; i < ORDER.length; i += 1) {
    for (let j = 0; j < ORDER.length; j += 1) {
      const expected = i === j ? 0 : i < j ? -1 : 1;
      assert.equal(compare(ORDER[i], ORDER[j]), expected, `${ORDER[i]} vs ${ORDER[j]}`);
    }
  }
  assert.equal(compare("0.37.0-alpha", "0.37.0-alpha.1"), -1);
  assert.equal(compare("0.37.0-alpha.1", "0.37.0-alpha"), 1);
  assert.equal(compare("0.37.0-alpha.1", "0.37.0-alpha.beta"), -1);
  assert.equal(compare("0.37.0-beta.1+build.5", "0.37.0-beta.1+other"), 0);
  assert.equal(compare("0.37.0+build", "0.37.0"), 0);
}

test("compareSemver orders prerelease versions per semver", () => {
  assertOrdering(compareSemver);
  assert.equal(compareSemver("0.13.1", "0.13.1"), 0);
  assert.equal(compareSemver("0.13.1", "0.13.2"), -1);
  assert.equal(compareSemver("0.14.0", "0.13.2"), 1);
  assert.equal(compareSemver("bad", "0.1.0"), null);
  assert.equal(compareSemver("0.1.0", "bad"), null);
  assert.equal(compareSemver("", ""), null);
});

async function decide(cliVersion, latest) {
  return runSelfUpdate({
    packageName: "@kal-elsam/kairo-runtime",
    cliVersion,
    json: true,
    fetchVersion: async () => latest,
    detectManager: () => "npm",
    runCommand: async () => ({ status: 0, stdout: "", stderr: "" })
  });
}

test("runSelfUpdate decisions around a prerelease", async () => {
  const behind = await decide("0.37.0-beta.1", "0.37.0");
  assert.equal(behind.state, "behind");
  assert.match(behind.nextAction, /Update available/);
  const current = await decide("0.37.0-beta.1", "0.37.0-beta.1");
  assert.equal(current.state, "current");
  assert.equal(current.nextAction, "Already up to date.");
  const ahead = await decide("0.37.0", "0.37.0-beta.1");
  assert.equal(ahead.state, "ahead");
  assert.doesNotMatch(ahead.nextAction, /Update available/);
});
