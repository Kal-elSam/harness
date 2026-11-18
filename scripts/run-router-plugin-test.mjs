#!/usr/bin/env node
// `npm run test:router-plugin`: runs `claude plugin test` on the kairo-router plugin. It validates the plugin locally: no model run
// and no billing route. It used to run with the caller's whole environment; now the child is launched through the canonical
// provider environment policy (src/global/runtime/provider-env.js), so it receives a minimal allowlisted environment and never an
// API key, a billing route or a source-host, registry or cloud token.
//
// Kind "version": the least privileged claude kind. It keeps the baseline variables (PATH, HOME, XDG_*, proxy and certificate
// variables, locale) and CLAUDE_CONFIG_DIR, and no subscription token (CLAUDE_CODE_OAUTH_TOKEN is kept only for exec, auth-status,
// usage and probe). No real `claude plugin test` was run to prove that it needs no login: if it ever does, change PLUGIN_TEST_KIND
// here (and its test) on purpose, never pass the caller's environment around the policy.
//
// Pass/fail behavior is the one of `claude plugin test`: the exit code and the output pass through. `--print-env` also prints the
// safe record of the launch (provider, kind, modality and variable NAMES; never a value) to stderr.
import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createProviderSpawn, ProviderEnvPolicyError } from "../src/global/runtime/provider-env.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ROUTER_PLUGIN_DIR = "integrations/claude-code/kairo-router";
export const PLUGIN_TEST_PROVIDER = "claude";
export const PLUGIN_TEST_KIND = "version";
const EXECUTABLE = "claude";

/**
 * Runs `claude plugin test` on the router plugin through the provider environment policy.
 * @returns {Promise<number>} the exit code of the child (128 + signal number when it was killed by a signal; 127 when claude is missing)
 */
export function runRouterPluginTest({ sourceEnv = process.env, spawnImpl = spawn, cwd = ROOT, stdio = "inherit", onRecord, stderr = process.stderr } = {}) {
  return new Promise((resolveCode) => {
    let child;
    try {
      const launch = createProviderSpawn({ provider: PLUGIN_TEST_PROVIDER, kind: PLUGIN_TEST_KIND, spawnImpl, onRecord });
      child = launch(EXECUTABLE, ["plugin", "test", ROUTER_PLUGIN_DIR], { cwd, env: sourceEnv, stdio });
    } catch (error) {
      // Names only: a policy error never carries a value.
      stderr.write(`router plugin test not started: ${error instanceof ProviderEnvPolicyError ? error.message : String(error?.message ?? error)}\n`);
      resolveCode(1);
      return;
    }
    child.once("error", (error) => {
      stderr.write(error?.code === "ENOENT" ? `router plugin test not started: the "${EXECUTABLE}" CLI is not on PATH.\n` : `router plugin test failed to start: ${String(error?.code ?? error?.message ?? error)}\n`);
      resolveCode(error?.code === "ENOENT" ? 127 : 1);
    });
    child.once("close", (code, signal) => resolveCode(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1)));
  });
}

async function main(argv) {
  const printEnv = argv.includes("--print-env");
  return runRouterPluginTest({
    onRecord: printEnv ? (record) => process.stderr.write(`router-plugin test environment ${JSON.stringify(record)}\n`) : undefined
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
