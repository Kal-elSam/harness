// Personal benchmark credential only; never used for inference.
import { createKeyStore } from "./key-store.js";

export const OPENROUTER_KEY_ENV = "OPENROUTER_BENCHMARKS_API_KEY";
export const OPENROUTER_BENCHMARKS_URL = "https://openrouter.ai/api/v1/benchmarks";
export const DISPLAY_KEY_PATH = "~/.harness/secrets/openrouter.key";
export const ATTRIBUTION = "Source: OpenRouter Benchmarks, openrouter.ai/rankings";

export const {
  AaKeyError: OpenRouterKeyError,
  aaKeyPaths: openRouterKeyPaths,
  resolveArtificialAnalysisKey: resolveOpenRouterKey,
  runAaKeyCli: runKeyCli,
  redact, isWellFormedKey, describeKeyStatus, formatKeyStatusLines,
  formatSetupKeyLine, storedKeyKeptNotice, storeKey, removeKey, checkKey, readKeyFromInput
} = createKeyStore({
  envName: OPENROUTER_KEY_ENV, fileName: "openrouter.key", displayPath: DISPLAY_KEY_PATH,
  checkUrl: OPENROUTER_BENCHMARKS_URL + "?max_results=1",
  providerName: "OpenRouter", command: "openrouter-key", errorName: "OpenRouterKeyError",
  headers: key => ({ Authorization: `Bearer ${key}` }), method: "GET",
  attribution: ATTRIBUTION, safeTransportErrors: true,
  rateLimitedMessage: "The service rate limited the request (HTTP 429). OpenRouter Benchmarks limits are 30 requests per minute per key and 500 requests per day per account. Try again later."
});

/** Status adds snapshot visibility without refreshing or writing the cache. */
export async function runOpenRouterKeyCli(options = {}) {
  if ((options.action ?? "status") !== "status") return runKeyCli(options);
  let status;
  const result = await runKeyCli({ ...options, json: true, out: line => { status = JSON.parse(line); } });
  const { readOpenRouterBenchmarks } = await import("./openrouter-benchmarks.js");
  const { snapshot } = await readOpenRouterBenchmarks({ ...options, cacheOnly: true });
  const out = options.out ?? (line => console.log(line));
  if (options.json) out(JSON.stringify({ ...status, snapshot }));
  else {
    for (const line of formatKeyStatusLines(status)) out(line);
    out(`Benchmark snapshot: ${snapshot.state}; age: ${snapshot.ageMs === null ? "unknown" : snapshot.ageMs + " ms"}; rows: ${snapshot.rowCount}${snapshot.lastError ? "; last error: " + snapshot.lastError : ""}`);
  }
  return result;
}
