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
//    non-billing subscription variable is CLAUDE_CODE_OAUTH_TOKEN (`claude setup-token`). It is a SECRET even though it is not
//    billing: kept only for the claude kinds that talk to the subscription (exec, auth-status, usage, probe; SUBSCRIPTION_AUTH
//    below), never for version, models, login-status or sandbox, never for another provider and never for a generic script.
//  - cursor: cursor-agent documents CURSOR_API_KEY / CURSOR_API_ENDPOINT as its own auth variables ("Authentication
//    required. Please run 'agent login' first, or set CURSOR_API_KEY"), and its billing mode is not verified. They are
//    DISABLED by default for every automatic launch (exec, models, usage, auth-status, probe) and pass only with an explicit
//    authorization (below). The login session of cursor-agent (its own config home, reached through HOME and XDG_*, and the macOS
//    Keychain: cursor-sandbox.js) is not blocked: HOME/XDG survive for every kind.
//  - opencode: OPENCODE_API_KEY is opencode's own documented auth variable (intelligence/types.js) and the same variable keys
//    OpenCode Go (subscription plan) and OpenCode Zen (pay as you go); the key alone cannot tell which tier serves a request
//    (execution-adapters/opencode.js, docs/intelligence.md). The owner decision did not cover it, so it is kept as before
//    (no authorization asked) and its modality is "none-verified": see "Decisions needed" in the task report.
//  - pi, gemini: their API keys are pay-per-token by nature. They are never passed because they exist in the source env:
//    they pass only with an explicit authorization scoped to exactly that provider and kind. The repo holds no evidence of
//    a subscription or OAuth login path for either (no adapter, probe or doc names a login store or a config-home variable
//    for Gemini, and Pi only has PI_CODING_AGENT_DIR as its config home), so only HOME/XDG and that Pi config home are kept
//    and both report modality "none-verified".
//
// Consent (billing credentials)
//  - A provider-owned billing or API-key variable (BILLING_CONSENT below) is stripped from every launch unless the caller passes
//    `authorization: { provider, kind, authorizedBy, reason }` whose provider and kind equal the launch exactly. An
//    authorization for pi/exec never admits gemini, nor pi/review. A key found in process.env or in any sourceEnv is never
//    consent. No call site passes an authorization today. A future explicit setting (owner choice, scoped per provider and
//    execution kind) plugs in at the call site by reading that setting and passing the object to createProviderSpawn,
//    spawnProvider, buildProviderEnv or assertProviderEnv; nothing else in this module changes.
//  - Use is recorded in the safe record as names only: provider, kind, authorizedBy and the admitted variable names. Never
//    the reason text and never a value.
//
// Authentication modality (describeProviderEnv.modality)
//  - "subscription": the only credential route left in the launch is the provider's subscription or login session. It says
//    nothing about whether that session is valid (see the rule above on unverified sessions).
//  - "api-key-authorized": an authorized billing key is present in the launch.
//  - "none-verified": no verified subscription route exists for the provider (pi, gemini, opencode, generic).
//
// Secrets that are not billing (SECRET_ENV_KEYS, isSecretEnvKey)
//  - Denylist mode (generic) strips every billing variable and every known secret-bearing name (tokens, cloud credentials, ssh
//    agent channels, and any name ending in TOKEN, SECRET, PASSWORD, API_KEY, PRIVATE_KEY, ACCESS_KEY or CREDENTIALS) unless the
//    caller names it in `keep` with a reason. Billing variables can never be kept. See the trust-boundary table of generic
//    callers below and in docs/cli-reference.md.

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
// config home. CLAUDE_CODE_OAUTH_TOKEN is produced by `claude setup-token` for the headless subscription login. It is a SECRET
// (isSecretEnvKey) even though no billing pattern matches it, so it is kept only for Claude and only for the kinds that talk to
// the subscription:
//   exec         runs a model on the subscription (the headless login is this token)
//   auth-status  `claude auth status` must see the same login the exec will use (claude.js verifyClaudeSubscriptionAuth)
//   usage        `claude -p /usage` reports the subscription's own usage (observability/claude-usage.js)
//   probe        runs a model on the subscription (observability/claude-model-entitlement.js)
// Not kept for version (no login), models (no Claude call site launches it: model access is a probe), login-status
// (`claude auth login` stores a login, it never reads this variable) or sandbox. These per-kind choices are inferred from the call
// sites, not from a real Claude run: no real provider was run to prove that auth-status or usage cannot work without the token.
const SUBSCRIPTION_AUTH = Object.freeze({
  claude: { keys: ["CLAUDE_CODE_OAUTH_TOKEN"], kinds: ["exec", "auth-status", "usage", "probe"] }
});

function subscriptionAuthKeys(provider, kind) {
  const entry = SUBSCRIPTION_AUTH[provider];
  return entry && entry.kinds.includes(kind) ? entry.keys : [];
}

const ALL = PROVIDER_ENV_KINDS;
const SUBSCRIPTION_TOKEN_KEYS = new Set(Object.values(SUBSCRIPTION_AUTH).flatMap((entry) => entry.keys));

// Provider-owned billing or API-key variables, by provider and the kinds that could launch with them.
//  - consent "required": stripped unless an authorization scoped to the exact provider and kind is given (cursor, pi, gemini).
//  - consent "not-required": the owner decision did not cover it, kept as before and reported "none-verified" (opencode).
const BILLING_CONSENT = Object.freeze({
  cursor: { keys: ["CURSOR_API_KEY", "CURSOR_API_ENDPOINT"], kinds: ["exec", "models", "usage", "auth-status", "probe"], consent: "required", payPerTokenByNature: false },
  opencode: { keys: ["OPENCODE_API_KEY"], kinds: ["exec", "models", "usage", "auth-status", "probe"], consent: "not-required", payPerTokenByNature: false },
  pi: { keys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "GOOGLE_API_KEY", "GEMINI_API_KEY"], kinds: ["exec", "review"], consent: "required", payPerTokenByNature: true },
  gemini: { keys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], kinds: ["exec"], consent: "required", payPerTokenByNature: true }
});

// Credential route each provider is left with when no billing key is admitted (see "Authentication modality" above).
const STATIC_MODALITY = Object.freeze({
  claude: "subscription", codex: "subscription", cursor: "subscription",
  opencode: "none-verified", pi: "none-verified", gemini: "none-verified", generic: "none-verified"
});

// Secrets that are not billing. Exact names (case-insensitive) plus families and a suffix rule. A deliberate over-match: a
// generic child that really needs one names it in `keep`.
export const SECRET_ENV_KEYS = Object.freeze([
  "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_ACCESS_TOKEN",
  "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GITLAB_TOKEN", "BITBUCKET_TOKEN",
  "NPM_TOKEN", "NODE_AUTH_TOKEN", "YARN_NPM_AUTH_TOKEN", "PYPI_TOKEN", "HF_TOKEN", "HUGGING_FACE_HUB_TOKEN",
  "GOOGLE_APPLICATION_CREDENTIALS", "KUBECONFIG", "DOCKER_AUTH_CONFIG",
  "SSH_AUTH_SOCK", "SSH_AGENT_PID"
]);
const SECRET_KEYS = new Set(SECRET_ENV_KEYS);
const SECRET_FAMILY_PATTERN = /^(?:AWS_|AZURE_|GCP_|GCLOUD_|GOOGLE_CLOUD_)/i;
const SECRET_SUFFIX_PATTERN = /(?:^|_)(?:TOKEN|SECRET|SECRET_KEY|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?)$/i;
export const isSecretEnvKey = (key) => SECRET_KEYS.has(upper(key)) || SECRET_FAMILY_PATTERN.test(String(key)) || SECRET_SUFFIX_PATTERN.test(String(key));

// Trust boundaries of provider "generic" (denylist mode). Every generic caller, the commands it can run and the environment it
// receives. Default for generic: every billing variable and every secret-bearing name is stripped; a `keep` entry is explicit
// and carries the reason. The same table is in docs/cli-reference.md ("Trust boundaries of generic commands").
//
//   caller                              commands it can run                                 secrets kept (explicit `keep`)
//   session/continue.js                 the user's own host session: claude, codex          SSH_AUTH_SOCK, SSH_AGENT_PID (the session
//                                                                                          runs git over ssh for the user);
//                                                                                          CLAUDE_CODE_OAUTH_TOKEN only when the host
//                                                                                          is claude (it is a Claude process that may
//                                                                                          be authenticated by that token)
//   team/setup-bootstrap.js             `claude plugin marketplace add` / `plugin install`  SSH_AUTH_SOCK, SSH_AGENT_PID (the plugin
//                                                                                          repository is cloned over git/ssh);
//                                                                                          never the token: plugin management is not a
//                                                                                          model run
//   intelligence/kairobench-runner.js   verification commands chosen by a KairoBench task   none: a task-chosen command is untrusted
//                                                                                          input and receives no secret at all
//   cli-probe.js (non provider binary)  sysctl, git, graphify, hermes, gentle-ai,           none: probes only read versions/status
//                                       `which`
//   review/review-exec.js (no provider) a caller that names no provider: allowlist, not     none (allowlist mode: nothing outside the
//                                       denylist                                            baseline survives)

const policyError = (message, details) => new ProviderEnvPolicyError(message, details);

function requireKnown(provider, kind) {
  if (!PROVIDER_ENV_PROVIDERS.includes(provider)) throw policyError(`Unknown provider "${String(provider)}" for the provider environment policy.`, { code: "provider_env_unknown_provider" });
  if (!ALL.includes(kind)) throw policyError(`Unknown kind "${String(kind)}" for provider ${provider}.`, { provider, code: "provider_env_unknown_kind" });
}

function billingFor(provider, kind) {
  const entry = BILLING_CONSENT[provider];
  return entry && entry.kinds.includes(kind) ? entry : null;
}

const isNonEmptyString = (value) => typeof value === "string" && value.trim() !== "";

/**
 * Validates an explicit billing authorization object. Returns null when none was given. A malformed object throws (names only):
 * a half-formed consent must never be read as consent, nor silently as none.
 */
function checkAuthorization(authorization, provider, kind) {
  if (authorization === undefined || authorization === null) return null;
  const valid = typeof authorization === "object" && !Array.isArray(authorization)
    && isNonEmptyString(authorization.provider) && isNonEmptyString(authorization.kind)
    && isNonEmptyString(authorization.authorizedBy) && isNonEmptyString(authorization.reason);
  if (!valid) {
    throw policyError("A billing authorization needs provider, kind, authorizedBy and reason, all non-empty strings. Nothing was launched.",
      { provider, kind, code: "provider_env_authorization_invalid" });
  }
  return authorization;
}

/** The authorization that applies to exactly this provider and kind, or null. Scope isolation lives here. */
function scopedAuthorization(provider, kind, authorization) {
  const checked = checkAuthorization(authorization, provider, kind);
  if (!checked || checked.provider !== provider || checked.kind !== kind) return null;
  const billing = billingFor(provider, kind);
  return billing && billing.consent === "required" ? checked : null;
}

/** Billing variable names a launch may carry: the provider's own consent-free keys, plus the authorized ones in scope. */
function admittedBillingKeys(provider, kind, authorization) {
  const billing = billingFor(provider, kind);
  if (!billing) return new Set();
  if (billing.consent === "not-required") return new Set(billing.keys);
  return new Set(scopedAuthorization(provider, kind, authorization) ? billing.keys : []);
}

function resolveModality(provider, kind, env, authorization) {
  if (scopedAuthorization(provider, kind, authorization)) {
    const keys = billingFor(provider, kind).keys;
    if (Object.keys(env ?? {}).some((key) => keys.includes(key) && present(env[key]))) return "api-key-authorized";
  }
  return STATIC_MODALITY[provider];
}

/** Names-only description of the policy that applies to a provider and kind. */
export function providerEnvPolicy(provider, kind, { denylistReason, authorization } = {}) {
  requireKnown(provider, kind);
  const billing = billingFor(provider, kind);
  const authorized = Boolean(scopedAuthorization(provider, kind, authorization));
  return {
    provider, kind,
    mode: denylistReason && provider === "generic" ? "denylist" : "allowlist",
    // Names of the provider-owned billing variables this provider and kind could ever carry (consent decides whether they do).
    optIn: billing ? [...billing.keys] : [],
    authorizationRequired: billing?.consent === "required",
    authorized,
    modality: authorized ? "api-key-authorized" : STATIC_MODALITY[provider],
    payPerTokenByNature: Boolean(billing?.payPerTokenByNature),
    ...(denylistReason && provider === "generic" ? { denylistReason: String(denylistReason) } : {})
  };
}

const present = (value) => value != null && value !== "";

function refusedKeepNames({ provider, keep, admitted }) {
  return [...keep].filter((key) => (isBillingEnvKey(key) && !admitted.has(key))
    // The Claude subscription token is a secret: only Claude (and the generic host session of the claude CLI) may name it.
    || (SUBSCRIPTION_TOKEN_KEYS.has(upper(key)) && provider !== "claude" && provider !== "generic"));
}

/**
 * New environment for one provider launch. Never mutates sourceEnv or process.env.
 * @param {{provider: string, kind: string, sourceEnv?: object, keep?: string[], denylistReason?: string, authorization?: {provider: string, kind: string, authorizedBy: string, reason: string}}} args
 *   keep: extra variable names the caller needs carried from sourceEnv (never a billing key the policy does not admit, and the
 *     Claude subscription token only for claude and generic). In denylist mode it exempts a secret-bearing name from the strip.
 *   denylistReason: generic only; switches to "everything except billing keys and secrets" and must say why an allowlist is not viable.
 *   authorization: explicit consent for the provider-owned billing keys of exactly this provider and kind (see the header).
 */
export function buildProviderEnv({ provider, kind, sourceEnv = process.env, keep = [], denylistReason, authorization } = {}) {
  requireKnown(provider, kind);
  const source = sourceEnv ?? {};
  const admitted = admittedBillingKeys(provider, kind, authorization);
  const refusedKeep = refusedKeepNames({ provider, keep, admitted });
  if (denylistReason !== undefined) {
    if (provider !== "generic") throw policyError(`Denylist mode is only available to provider generic, not ${provider}.`, { provider, kind, code: "provider_env_denylist_refused" });
    if (typeof denylistReason !== "string" || !denylistReason.trim()) throw policyError("Denylist mode needs a written reason.", { provider, kind, code: "provider_env_denylist_refused" });
    if (refusedKeep.length) throw policyError(`The keep list of ${provider}/${kind} names variables the policy refuses (billing without authorization, or the Claude subscription token outside claude): ${refusedKeep.join(", ")}.`, { provider, kind, variables: refusedKeep });
    const kept = new Set(keep);
    const env = {};
    for (const [key, value] of Object.entries(source)) {
      if (!present(value) || isBillingEnvKey(key)) continue;
      if (isSecretEnvKey(key) && !kept.has(key)) continue;
      env[key] = value;
    }
    return env;
  }
  const allowed = new Set([...BASELINE_KEYS, ...PROVIDER_HOME_KEYS[provider], ...subscriptionAuthKeys(provider, kind), ...admitted]);
  if (refusedKeep.length) throw policyError(`The keep list of ${provider}/${kind} names variables the policy refuses (billing without authorization, or the Claude subscription token outside claude): ${refusedKeep.join(", ")}.`, { provider, kind, variables: refusedKeep });
  for (const key of keep) allowed.add(key);
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (!present(value)) continue;
    if (allowed.has(key) || LOCALE_KEY.test(key)) env[key] = value;
  }
  return env;
}

const patternData = (pattern) => Object.freeze({ source: pattern.source, flags: pattern.flags });

/**
 * Plain, frozen, JSON-safe data that describes the allowlist policy of one provider and kind WITHOUT any authorization: the allowed
 * names, the billing names and families, and the secret names and families. It is the single source the shipped Pi template is
 * generated from (scripts/gen-pi-portable-env.mjs), because that template is copied to a host as one file and cannot import this
 * module. Regular expressions travel as { source, flags } and the baseline is read from the same constants buildProviderEnv uses,
 * so no second list can exist. Denylist mode (provider generic) has no portable form.
 */
export function portableProviderEnvPolicy(provider = "pi", kind = "exec") {
  requireKnown(provider, kind);
  if (provider === "generic") throw policyError("The generic denylist policy has no portable allowlist form.", { provider, kind, code: "provider_env_denylist_refused" });
  return Object.freeze({
    provider, kind,
    allowKeys: Object.freeze([...new Set([...BASELINE_KEYS, ...PROVIDER_HOME_KEYS[provider], ...subscriptionAuthKeys(provider, kind)])]),
    localePattern: patternData(LOCALE_KEY),
    billingKeys: Object.freeze([...BILLING_ENV_KEYS]),
    billingPatterns: Object.freeze([patternData(CODEX_BILLING_ENV_PATTERN), patternData(CLAUDE_BILLING_ENV_PATTERN)]),
    secretKeys: Object.freeze([...SECRET_ENV_KEYS]),
    secretPatterns: Object.freeze([patternData(SECRET_FAMILY_PATTERN), patternData(SECRET_SUFFIX_PATTERN)])
  });
}

/** Throws ProviderEnvPolicyError (variable names only) when a billing variable survives that the policy does not admit. */
export function assertProviderEnv({ provider, kind, env, authorization } = {}) {
  requireKnown(provider, kind);
  const admitted = admittedBillingKeys(provider, kind, authorization);
  const offending = Object.keys(env ?? {}).filter((key) => isBillingEnvKey(key) && !admitted.has(key) && present(env[key]));
  if (offending.length) {
    throw policyError(
      `Provider environment policy for ${provider}/${kind} forbids billing variables: ${offending.sort().join(", ")}. `
      + "Nothing was launched and no API-key fallback is used; remove them from the launch environment.",
      { provider, kind, variables: offending }
    );
  }
  return env;
}

/**
 * Safe record of a launch environment: provider, kind, mode, authentication modality and variable names. Values never appear.
 * When an explicit authorization admitted billing variables that are present, it adds `authorization` with names only
 * (provider, kind, authorizedBy and the admitted variable names; never the reason text).
 */
export function describeProviderEnv({ provider, kind, env, denylistReason, authorization } = {}) {
  const { mode } = providerEnvPolicy(provider, kind, { denylistReason });
  const modality = resolveModality(provider, kind, env, authorization);
  const record = { provider, kind, mode, modality, variables: Object.keys(env ?? {}).sort() };
  if (modality === "api-key-authorized") {
    const scoped = scopedAuthorization(provider, kind, authorization);
    const used = billingFor(provider, kind).keys.filter((key) => present(env?.[key])).sort();
    record.authorization = { provider: scoped.provider, kind: scoped.kind, authorizedBy: scoped.authorizedBy, variables: used };
  }
  return record;
}

function prepareLaunch({ provider, kind, sourceEnv, extraEnv, keep, denylistReason, authorization, onRecord }) {
  const env = { ...buildProviderEnv({ provider, kind, sourceEnv, keep, denylistReason, authorization }), ...(extraEnv ?? {}) };
  assertProviderEnv({ provider, kind, env, authorization });
  onRecord?.(describeProviderEnv({ provider, kind, env, denylistReason, authorization }));
  return env;
}

/**
 * Spawn-compatible function that is the launch boundary for one provider and kind: the environment of every call is
 * rebuilt from options.env (default process.env) through the allowlist and asserted before spawnImpl runs.
 */
export function createProviderSpawn({ provider, kind, spawnImpl = nodeSpawn, extraEnv, keep, denylistReason, authorization, onRecord } = {}) {
  requireKnown(provider, kind);
  checkAuthorization(authorization, provider, kind);
  return (command, args, options = {}) => {
    const env = prepareLaunch({ provider, kind, sourceEnv: options?.env ?? process.env, extraEnv, keep, denylistReason, authorization, onRecord });
    return spawnImpl(command, args, { ...options, env });
  };
}

export function createProviderSpawnSync({ provider, kind, spawnImpl = nodeSpawnSync, extraEnv, keep, denylistReason, authorization, onRecord } = {}) {
  return createProviderSpawn({ provider, kind, spawnImpl, extraEnv, keep, denylistReason, authorization, onRecord });
}

/** Starts a provider process. Same arguments as child_process.spawn plus the policy fields; sourceEnv replaces options.env. */
export function spawnProvider({ provider, kind, command, args = [], options = {}, sourceEnv, spawnImpl, extraEnv, keep, denylistReason, authorization, onRecord } = {}) {
  const launch = createProviderSpawn({ provider, kind, spawnImpl, extraEnv, keep, denylistReason, authorization, onRecord });
  return launch(command, args, sourceEnv === undefined ? options : { ...options, env: sourceEnv });
}

export function spawnProviderSync({ provider, kind, command, args = [], options = {}, sourceEnv, spawnImpl, extraEnv, keep, denylistReason, authorization, onRecord } = {}) {
  const launch = createProviderSpawnSync({ provider, kind, spawnImpl, extraEnv, keep, denylistReason, authorization, onRecord });
  return launch(command, args, sourceEnv === undefined ? options : { ...options, env: sourceEnv });
}
