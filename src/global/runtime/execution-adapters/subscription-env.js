import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveCodexHomeDir } from "./codex-trust.js";

// Subscription-only child environment rules. The billing key sets, their family patterns and the scrubbing helper now
// live once in ../provider-env.js (the canonical provider environment policy); they are re-exported here so every
// existing import keeps working and no second list exists. This module keeps the offline session check below.
export {
  CODEX_BILLING_ENV_KEYS, CLAUDE_BILLING_ENV_KEYS, isCodexBillingEnvKey, isClaudeBillingEnvKey, scrubCodexBillingEnv
} from "../provider-env.js";

export const SUBSCRIPTION_SESSION_ERRORS = Object.freeze({
  CODEX_SESSION_MISSING: "codex_subscription_session_missing",
  CODEX_API_KEY_MODE: "codex_auth_api_key_mode"
});

export class SubscriptionSessionError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "SubscriptionSessionError";
    this.code = code;
  }
}

const nonEmptyString = (value) => typeof value === "string" && value.trim() !== "";

/**
 * Presence and mode check of the Codex auth store, offline. Never returns or logs a token value: only the
 * classification. Throws SubscriptionSessionError (explicit, secret-free message) unless the store holds a ChatGPT
 * subscription session and is not in API-key mode.
 */
export function assertCodexSubscriptionSession({
  env = process.env, cwd = process.cwd(), readFile = readFileSync, allowMissingStore = false
} = {}) {
  const home = resolveCodexHomeDir(env, cwd);
  let raw;
  try { raw = String(readFile(join(home, "auth.json"), "utf8")); }
  catch (error) {
    // A store that is absent may live in the OS keyring, which cannot be checked offline: callers that cannot require the
    // file (compatibility) pass allowMissingStore and still get every refusal for a store that exists but is not a session.
    if (allowMissingStore && error?.code === "ENOENT") return { mode: "unverified" };
    throw new SubscriptionSessionError(
      "Codex has no readable ChatGPT subscription session in its auth store; run `codex login` (ChatGPT). Nothing was launched and no API-key fallback is used.",
      SUBSCRIPTION_SESSION_ERRORS.CODEX_SESSION_MISSING
    );
  }
  let store;
  try { store = JSON.parse(raw); }
  catch {
    throw new SubscriptionSessionError(
      "Codex has no readable ChatGPT subscription session in its auth store; run `codex login` (ChatGPT). Nothing was launched and no API-key fallback is used.",
      SUBSCRIPTION_SESSION_ERRORS.CODEX_SESSION_MISSING
    );
  }
  const mode = typeof store?.auth_mode === "string" ? store.auth_mode.toLowerCase() : "";
  const apiKeyMode = mode === "apikey" || mode === "api_key" || mode === "api-key"
    || (mode === "" && nonEmptyString(store?.OPENAI_API_KEY));
  if (apiKeyMode) {
    throw new SubscriptionSessionError(
      "Codex auth store is in API-key mode (pay-per-token); ChatGPT subscription login is required. Nothing was launched and no API-key fallback is used.",
      SUBSCRIPTION_SESSION_ERRORS.CODEX_API_KEY_MODE
    );
  }
  const tokens = store?.tokens;
  if (!tokens || typeof tokens !== "object" || !nonEmptyString(tokens.access_token) || !nonEmptyString(tokens.refresh_token)) {
    throw new SubscriptionSessionError(
      "Codex auth store has no ChatGPT subscription session; run `codex login` (ChatGPT). Nothing was launched and no API-key fallback is used.",
      SUBSCRIPTION_SESSION_ERRORS.CODEX_SESSION_MISSING
    );
  }
  return { mode: "chatgpt" };
}
