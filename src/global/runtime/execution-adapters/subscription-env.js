import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveCodexHomeDir } from "./codex-trust.js";

// Single home of the subscription-only child environment rules. A provider CLI started by Kairo must run on the
// owner's subscription login, never on a pay-per-token API key or a billing route that an ambient variable could
// switch on. Strategy per provider: Claude keeps its exact allowlist (claude.js) and Codex keeps the caller's
// environment minus this denylist, so HOME, PATH, CODEX_HOME, XDG_*, TMPDIR, proxy and locale variables survive.

export const CODEX_BILLING_ENV_KEYS = Object.freeze([
  "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN",
  "OPENAI_BASE_URL", "OPENAI_API_BASE", "OPENAI_API_TYPE", "OPENAI_API_VERSION",
  "OPENAI_ORG_ID", "OPENAI_ORGANIZATION", "OPENAI_PROJECT", "OPENAI_PROJECT_ID",
  "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_AD_TOKEN"
]);
// Anything else in these families also reaches an API account or endpoint.
const CODEX_BILLING_ENV_PATTERN = /^(?:OPENAI_|AZURE_OPENAI_|CODEX_API_)/i;

export const CLAUDE_BILLING_ENV_KEYS = Object.freeze([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"
]);
const CLAUDE_BILLING_ENV_PATTERN = /^(?:ANTHROPIC_|CLAUDE_CODE_USE_)/i;

const upper = (key) => String(key).toUpperCase();
const CODEX_KEYS = new Set(CODEX_BILLING_ENV_KEYS);
const CLAUDE_KEYS = new Set(CLAUDE_BILLING_ENV_KEYS);

export const isCodexBillingEnvKey = (key) => CODEX_KEYS.has(upper(key)) || CODEX_BILLING_ENV_PATTERN.test(String(key));
export const isClaudeBillingEnvKey = (key) => CLAUDE_KEYS.has(upper(key)) || CLAUDE_BILLING_ENV_PATTERN.test(String(key));

/**
 * Environment without any Codex billing variable. Everything else is preserved as is. The caller's object is never
 * mutated; when it holds no billing variable it is returned itself, so the finalized-environment identity the trust
 * lookup and the spawn share is kept.
 */
export function scrubCodexBillingEnv(sourceEnv = process.env) {
  if (!Object.keys(sourceEnv ?? {}).some(isCodexBillingEnvKey)) return sourceEnv ?? {};
  const env = {};
  for (const [key, value] of Object.entries(sourceEnv ?? {})) {
    if (!isCodexBillingEnvKey(key)) env[key] = value;
  }
  return env;
}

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
