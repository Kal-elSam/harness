import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";

// Canonical home of the environment a provider CLI is started with. Four concerns stay separate:
//   1. Building the allowed environment      buildProviderEnv / providerEnvPolicy   (allowlist per provider and kind)
//   2. Validating the authentication policy  assertProviderEnv                      (no billing route may survive)
//   3. Running the process                   createProviderSpawn / spawnProvider    (the launch boundary: build, assert, call spawn)
//   4. Recording the result safely           describeProviderEnv / onRecord         (variable NAMES only, never values)
//
// Rules
//  - A provider CLI runs on the owner's subscription login, never on a pay-per-token API key or a billing route that an
//    ambient variable could switch on. No silent fallback to an API key exists: a violating environment throws.
//  - Strict allowlist per provider and kind. The caller's object and process.env are never mutated or reused. HOME, PATH,
//    XDG_*, locale, proxy and certificate variables survive (macOS Keychain sessions and each CLI's official login store
//    need them), plus the provider's own config home (CODEX_HOME, CLAUDE_CONFIG_DIR, PI_CODING_AGENT_DIR).
//  - Denylist mode is the exception, only for provider "generic" and only with a written reason (denylistReason): it is for
//    a command whose environment needs cannot be enumerated, such as a benchmark command chosen by the user.
//  - The policy says nothing about whether a login is valid: an "unverified" session is never treated as verified here.
//    Session verification stays in subscription-env.js (assertCodexSubscriptionSession) and in the claude auth status.
//
// Per-provider authentication contract (evidence in the module that spawns each CLI)
//  - claude, codex: subscription login only. No API credential is ever allowed (claude.js, codex.js). The one
//    non-billing subscription variable is CLAUDE_CODE_OAUTH_TOKEN (`claude setup-token`), kept for claude exec, auth-status,
//    usage, probe and models only (SUBSCRIPTION_AUTH below).
//  - cursor: cursor-agent documents CURSOR_API_KEY / CURSOR_API_ENDPOINT as its own auth variables ("Authentication
//    required. Please run 'agent login' first, or set CURSOR_API_KEY"). They stay an explicit opt-in for exec, models,
//    usage, auth-status and probe, as quick-ask.js already did, and are stripped for login-status, version and sandbox.
//  - opencode: OPENCODE_API_KEY is opencode's own documented auth variable (intelligence/types.js); OpenCode Go is keyed
//    that way. Opt-in for exec, models, usage, auth-status and probe only.
//  - pi, gemini: authenticate by provider API keys by design (review-pi.js already kept them), so they are
//    pay-per-token by nature. Their keys are an explicit opt-in only for pi exec/review and gemini exec, flagged
//    payPerTokenByNature, and are refused for every other provider and kind. Moving them to a subscription login
//    would change the authentication method and is a product decision, not made here.

export const PROVIDER_ENV_PROVIDERS = Object.freeze(["claude", "codex", "opencode", "pi", "cursor", "gemini", "generic"]);
export const PROVIDER_ENV_KINDS = Object.freeze(["exec", "review", "usage", "models", "auth-status", "login-status", "sandbox", "probe", "version"]);

// The single central set of variables that open a billing or API-credential route. Every other list of this kind
// (subscription-env.js, review-*.js CLI_ENV_KEYS, role-aptitude-invoke.js, provider-connections/allowlist.js) delegates here.
export const CODEX_BILLING_ENV_KEYS = Object.freeze([
  "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN",
  "OPENAI_BASE_URL", "OPENAI_API_BASE", "OPENAI_API_TYPE", "OPENAI_API_VERSION",
  "OPENAI_ORG_ID", "OPENAI_ORGANIZATION", "OPENAI_PROJECT", "OPENAI_PROJECT_ID",
  "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_AD_TOKEN"
]);
export const CLAUDE_BILLING_ENV_KEYS = Object.freeze([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"
]);
const OTHER_BILLING_ENV_KEYS = Object.freeze([
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "OPENROUTER_API_KEY",
  "CURSOR_API_KEY", "CURSOR_API_ENDPOINT", "OPENCODE_API_KEY"
]);
export const BILLING_ENV_KEYS = Object.freeze([...new Set([...CODEX_BILLING_ENV_KEYS, ...CLAUDE_BILLING_ENV_KEYS, ...OTHER_BILLING_ENV_KEYS])]);

// Anything else in these families also reaches an API account or endpoint.
const CODEX_BILLING_ENV_PATTERN = /^(?:OPENAI_|AZURE_OPENAI_|CODEX_API_)/i;
const CLAUDE_BILLING_ENV_PATTERN = /^(?:ANTHROPIC_|CLAUDE_CODE_USE_)/i;

const upper = (key) => String(key).toUpperCase();
const CODEX_KEYS = new Set(CODEX_BILLING_ENV_KEYS);
const CLAUDE_KEYS = new Set(CLAUDE_BILLING_ENV_KEYS);
const BILLING_KEYS = new Set(BILLING_ENV_KEYS);

export const isCodexBillingEnvKey = (key) => CODEX_KEYS.has(upper(key)) || CODEX_BILLING_ENV_PATTERN.test(String(key));
export const isClaudeBillingEnvKey = (key) => CLAUDE_KEYS.has(upper(key)) || CLAUDE_BILLING_ENV_PATTERN.test(String(key));
export const isBillingEnvKey = (key) => BILLING_KEYS.has(upper(key)) || isCodexBillingEnvKey(key) || isClaudeBillingEnvKey(key);

/**
 * Environment without any Codex billing variable, everything else kept as is (the caller object is never mutated; it is
 * returned itself when it holds no billing variable so the finalized-environment identity of the trust lookup is kept).
 */
export function scrubCodexBillingEnv(sourceEnv = process.env) {
  if (!Object.keys(sourceEnv ?? {}).some(isCodexBillingEnvKey)) return sourceEnv ?? {};
  const env = {};
  for (const [key, value] of Object.entries(sourceEnv ?? {})) {
    if (!isCodexBillingEnvKey(key)) env[key] = value;
  }
  return env;
}

export class ProviderEnvPolicyError extends Error {
  constructor(message, { provider = null, kind = null, variables = [], code = "provider_env_policy_violation" } = {}) {
    super(message);
    this.name = "ProviderEnvPolicyError";
    this.code = code;
    this.provider = provider;
    this.kind = kind;
    this.variables = Object.freeze([...variables]);
  }
}

const BASELINE_KEYS = Object.freeze([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM", "TMPDIR", "TMP", "TEMP",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"
]);
const BASELINE_SET = new Set(BASELINE_KEYS);
const LOCALE_KEY = /^LC_[A-Z_]+$/;

// Provider config homes, read from the adapters: claude.js, codex-trust.js, adapters/pi.js.
const PROVIDER_HOME_KEYS = Object.freeze({
  claude: ["CLAUDE_CONFIG_DIR"], codex: ["CODEX_HOME"], pi: ["PI_CODING_AGENT_DIR"],
  opencode: [], cursor: [], gemini: [], generic: []
});

// Subscription credentials that are not billing: variables of an official subscription login that is not stored in the provider's
// config home. CLAUDE_CODE_OAUTH_TOKEN is produced by `claude setup-token` for the headless subscription login. It is kept only
// for Claude and only for the kinds that talk to the subscription, and no billing pattern matches it.
const SUBSCRIPTION_AUTH = Object.freeze({
  claude: { keys: ["CLAUDE_CODE_OAUTH_TOKEN"], kinds: ["exec", "auth-status", "usage", "probe", "models"] }
});

function subscriptionAuthKeys(provider, kind) {
  const entry = SUBSCRIPTION_AUTH[provider];
  return entry && entry.kinds.includes(kind) ? entry.keys : [];
}

const ALL = PROVIDER_ENV_KINDS;
// Explicit, documented API-credential opt-ins per provider (see the contract in the header).
const OPT_INS = Object.freeze({
  cursor: { keys: ["CURSOR_API_KEY", "CURSOR_API_ENDPOINT"], kinds: ["exec", "models", "usage", "auth-status", "probe"], payPerTokenByNature: false },
  opencode: { keys: ["OPENCODE_API_KEY"], kinds: ["exec", "models", "usage", "auth-status", "probe"], payPerTokenByNature: false },
  pi: { keys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "GOOGLE_API_KEY", "GEMINI_API_KEY"], kinds: ["exec", "review"], payPerTokenByNature: true },
  gemini: { keys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], kinds: ["exec"], payPerTokenByNature: true }
});

const policyError = (message, details) => new ProviderEnvPolicyError(message, details);

function requireKnown(provider, kind) {
  if (!PROVIDER_ENV_PROVIDERS.includes(provider)) throw policyError(`Unknown provider "${String(provider)}" for the provider environment policy.`, { code: "provider_env_unknown_provider" });
  if (!ALL.includes(kind)) throw policyError(`Unknown kind "${String(kind)}" for provider ${provider}.`, { provider, code: "provider_env_unknown_kind" });
}

function optInFor(provider, kind) {
  const entry = OPT_INS[provider];
  return entry && entry.kinds.includes(kind) ? entry : null;
}

/** Names-only description of the policy that applies to a provider and kind. */
export function providerEnvPolicy(provider, kind, { denylistReason } = {}) {
  requireKnown(provider, kind);
  const optIn = optInFor(provider, kind);
  return {
    provider, kind,
    mode: denylistReason && provider === "generic" ? "denylist" : "allowlist",
    optIn: optIn ? [...optIn.keys] : [],
    payPerTokenByNature: Boolean(optIn?.payPerTokenByNature),
    ...(denylistReason && provider === "generic" ? { denylistReason: String(denylistReason) } : {})
  };
}

const present = (value) => value != null && value !== "";

/**
 * New environment for one provider launch. Never mutates sourceEnv or process.env.
 * @param {{provider: string, kind: string, sourceEnv?: object, keep?: string[], denylistReason?: string}} args
 *   keep: extra variable names the caller needs carried from sourceEnv (never a billing key the policy does not opt in).
 *   denylistReason: generic only; switches to "everything except billing keys" and must say why an allowlist is not viable.
 */
export function buildProviderEnv({ provider, kind, sourceEnv = process.env, keep = [], denylistReason } = {}) {
  requireKnown(provider, kind);
  const source = sourceEnv ?? {};
  const optIn = optInFor(provider, kind);
  const optInKeys = new Set(optIn?.keys ?? []);
  if (denylistReason !== undefined) {
    if (provider !== "generic") throw policyError(`Denylist mode is only available to provider generic, not ${provider}.`, { provider, kind, code: "provider_env_denylist_refused" });
    if (typeof denylistReason !== "string" || !denylistReason.trim()) throw policyError("Denylist mode needs a written reason.", { provider, kind, code: "provider_env_denylist_refused" });
    const env = {};
    for (const [key, value] of Object.entries(source)) if (present(value) && !isBillingEnvKey(key)) env[key] = value;
    return env;
  }
  const allowed = new Set([...BASELINE_KEYS, ...PROVIDER_HOME_KEYS[provider], ...subscriptionAuthKeys(provider, kind), ...optInKeys]);
  const refusedKeep = [...keep].filter((key) => isBillingEnvKey(key) && !optInKeys.has(key));
  if (refusedKeep.length) throw policyError(`The keep list of ${provider}/${kind} names billing variables: ${refusedKeep.join(", ")}.`, { provider, kind, variables: refusedKeep });
  for (const key of keep) allowed.add(key);
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (!present(value)) continue;
    if (allowed.has(key) || LOCALE_KEY.test(key)) env[key] = value;
  }
  return env;
}

/** Throws ProviderEnvPolicyError (variable names only) when a billing variable survives that the policy does not opt in. */
export function assertProviderEnv({ provider, kind, env } = {}) {
  requireKnown(provider, kind);
  const optInKeys = new Set(optInFor(provider, kind)?.keys ?? []);
  const offending = Object.keys(env ?? {}).filter((key) => isBillingEnvKey(key) && !optInKeys.has(key) && present(env[key]));
  if (offending.length) {
    throw policyError(
      `Provider environment policy for ${provider}/${kind} forbids billing variables: ${offending.sort().join(", ")}. `
      + "Nothing was launched and no API-key fallback is used; remove them from the launch environment.",
      { provider, kind, variables: offending }
    );
  }
  return env;
}

/** Safe record of a launch environment: provider, kind, mode and variable names. Values never appear. */
export function describeProviderEnv({ provider, kind, env, denylistReason } = {}) {
  const { mode } = providerEnvPolicy(provider, kind, { denylistReason });
  return { provider, kind, mode, variables: Object.keys(env ?? {}).sort() };
}

function prepareLaunch({ provider, kind, sourceEnv, extraEnv, keep, denylistReason, onRecord }) {
  const env = { ...buildProviderEnv({ provider, kind, sourceEnv, keep, denylistReason }), ...(extraEnv ?? {}) };
  assertProviderEnv({ provider, kind, env });
  onRecord?.(describeProviderEnv({ provider, kind, env, denylistReason }));
  return env;
}

/**
 * Spawn-compatible function that is the launch boundary for one provider and kind: the environment of every call is
 * rebuilt from options.env (default process.env) through the allowlist and asserted before spawnImpl runs.
 */
export function createProviderSpawn({ provider, kind, spawnImpl = nodeSpawn, extraEnv, keep, denylistReason, onRecord } = {}) {
  requireKnown(provider, kind);
  return (command, args, options = {}) => {
    const env = prepareLaunch({ provider, kind, sourceEnv: options?.env ?? process.env, extraEnv, keep, denylistReason, onRecord });
    return spawnImpl(command, args, { ...options, env });
  };
}

export function createProviderSpawnSync({ provider, kind, spawnImpl = nodeSpawnSync, extraEnv, keep, denylistReason, onRecord } = {}) {
  return createProviderSpawn({ provider, kind, spawnImpl, extraEnv, keep, denylistReason, onRecord });
}

/** Starts a provider process. Same arguments as child_process.spawn plus the policy fields; sourceEnv replaces options.env. */
export function spawnProvider({ provider, kind, command, args = [], options = {}, sourceEnv, spawnImpl, extraEnv, keep, denylistReason, onRecord } = {}) {
  const launch = createProviderSpawn({ provider, kind, spawnImpl, extraEnv, keep, denylistReason, onRecord });
  return launch(command, args, sourceEnv === undefined ? options : { ...options, env: sourceEnv });
}

export function spawnProviderSync({ provider, kind, command, args = [], options = {}, sourceEnv, spawnImpl, extraEnv, keep, denylistReason, onRecord } = {}) {
  const launch = createProviderSpawnSync({ provider, kind, spawnImpl, extraEnv, keep, denylistReason, onRecord });
  return launch(command, args, sourceEnv === undefined ? options : { ...options, env: sourceEnv });
}
