// A fake npm registry for CLI tests that run `kairo upgrade` (or any command that asks the registry for the latest published version).
// The CLI's own injection point is HARNESS_TEST_LATEST_VERSION (src/global/npm-registry.js `fetchPublishedVersion`): when it is set, the
// registry is never contacted. Without it the test isolation guard refuses the fetch (KAIRO_TEST_ISOLATION / NODE_TEST_CONTEXT), and
// before that guard existed these tests fetched registry.npmjs.org for real. The guard itself is untouched.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The version this checkout runs: the registry answer that makes `upgrade` treat the running package as the latest one. */
export const RUNNING_VERSION = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;

/**
 * Environment entries that answer the latest-version query from a fixture instead of the network.
 * @param {string} [latestVersion] the version the fake registry reports (default: the running version)
 * @returns {{HARNESS_TEST_LATEST_VERSION: string}}
 */
export function fakeRegistryEnv(latestVersion = RUNNING_VERSION) {
  return { HARNESS_TEST_LATEST_VERSION: latestVersion };
}
