import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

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
//    (execution-adapters/opencode.js, docs/intelligence.md). It follows the same consent model as pi, gemini and cursor: stripped
//    from every launch unless an authorization scoped to opencode and the kind names the tier ("go" or "zen"). The tier is never
//    inferred from the key or from the presence of the variable. Zen is metered pay as you go: its authorized key reports modality
//    "api-key-authorized". Go is a subscription plan, but nothing can prove that a given key is a Go key, so even an authorized Go key
//    reports "none-verified" and the record says tierVerified false: unattended metered consumption stays blocked because no call
//    site passes an authorization. opencode's own login store (auth.json under HOME and XDG_DATA_HOME, read as
//    ~/.local/share/opencode/auth.json by observability/opencode-usage.js) is never blocked: HOME and XDG_* survive for every kind. The
//    repo names no opencode config-home variable: OPENCODE_CONFIG_CONTENT is injected by quick-ask.js through extraEnv after the
//    allowlist and is not a credential, so no provider home is added.
//  - pi, gemini: their API keys are pay-per-token by nature. They are never passed because they exist in the source env:
//    they pass only with an explicit authorization scoped to exactly that provider and kind. The repo holds no evidence of
//    a subscription or OAuth login path for either (no adapter, probe or doc names a login store or a config-home variable
//    for Gemini, and Pi only has PI_CODING_AGENT_DIR as its config home), so only HOME/XDG and that Pi config home are kept
//    and both report modality "none-verified".
//
// Consent (billing credentials)
//  - A provider-owned billing or API-key variable (BILLING_CONSENT below) is stripped from every launch unless the caller passes
//    `authorization: { provider, kind, authorizedBy, reason }` (plus `tier` for opencode) whose provider and kind equal the launch exactly. An
//    authorization for pi/exec never admits gemini, nor pi/review. A key found in process.env or in any sourceEnv is never
//    consent. No call site passes an authorization today. A future explicit setting (owner choice, scoped per provider and
//    execution kind) plugs in at the call site by reading that setting and passing the object to createProviderSpawn,
//    spawnProvider, buildProviderEnv or assertProviderEnv; nothing else in this module changes.
//  - Use is recorded in the safe record as names only: provider, kind, authorizedBy, the admitted variable names and, for opencode,
//    the tier. Never the reason text and never a value.
//
// Source-host and registry tokens (AMBIENT_SECRET_KEYS: GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN, GITHUB_ENTERPRISE_TOKEN, NPM_TOKEN,
// NODE_AUTH_TOKEN)
//  - They never reach a provider process. Every provider and kind strips them, `keep` cannot name them (refused), `extraEnv` cannot
//    carry them (assertProviderEnv refuses) and a generic denylist `keep` cannot name them either.
//  - The only door is `setupSecret: { name, operation, reason }`, an explicit and bounded private-setup operation. It is accepted only
//    for provider generic, in denylist mode, and only for an entry of SETUP_SECRET_OPERATIONS (today: GH_TOKEN for the
//    "private-marketplace-clone" operation of generic/probe). Anything else throws. It admits that one variable and nothing else,
//    and the safe record names only the variable and the operation. Today NO call site passes one: team/setup-bootstrap.js has no
//    private-token flow and keeps GH_TOKEN stripped. The single place to enable it is that installRouter call: pass
//    `setupSecret` to its createProviderSpawnSync once an owner-approved private marketplace flow exists.
//
// Authentication modality (describeProviderEnv.modality)
//  - "subscription": the only credential route left in the launch is the provider's subscription or login session. It says
//    nothing about whether that session is valid (see the rule above on unverified sessions).
//  - "api-key-authorized": an authorized billing key is present in the launch (for opencode only a "zen" authorization).
//  - "none-verified": no verified subscription route exists for the provider (pi, gemini, opencode, generic), including an
//    authorized opencode "go" key: the tier cannot be proved from the key.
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

// The Kairo home a Claude or Codex child inherits (03A launch 1, A1). HARNESS_HOME is not a credential and opens no billing route; it
// tells anything Kairo-shaped the child runs (a hook, a status line, the kairo-router plugin) which Kairo home to read. Without it, a
// child of a candidate running under an isolated HARNESS_HOME would read the real ~/.harness. Unset stays unset (production unchanged).
const KAIRO_HOME_KEYS = Object.freeze({ claude: ["HARNESS_HOME"], codex: ["HARNESS_HOME"], pi: [], opencode: [], cursor: [], gemini: [], generic: [] });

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
// Every entry needs consent: stripped unless an authorization scoped to the exact provider and kind is given. `tiers` (opencode) says
// the authorization must also name one of those values.
const BILLING_CONSENT = Object.freeze({
  cursor: { keys: ["CURSOR_API_KEY", "CURSOR_API_ENDPOINT"], kinds: ["exec", "models", "usage", "auth-status", "probe"], consent: "required", payPerTokenByNature: false },
  opencode: { keys: ["OPENCODE_API_KEY"], kinds: ["exec", "models", "usage", "auth-status", "probe"], consent: "required", payPerTokenByNature: false, tiers: ["go", "zen"] },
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

// Source-host and registry tokens: a provider process never receives them (see the header). Only a setupSecret can admit one, and
// only for a private-setup operation listed here.
export const AMBIENT_SECRET_ENV_KEYS = Object.freeze([
  "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN"
]);
const AMBIENT_SECRET_KEYS = new Set(AMBIENT_SECRET_ENV_KEYS);
const isAmbientSecret = (key) => AMBIENT_SECRET_KEYS.has(upper(key));
// The explicit allow table of bounded private-setup operations: variable name -> the only operations, providers, kinds and mode that
// may carry it. Adding a row here is a security decision.
const SETUP_SECRET_OPERATIONS = Object.freeze({
  GH_TOKEN: Object.freeze([Object.freeze({ operation: "private-marketplace-clone", provider: "generic", kind: "probe", mode: "denylist" })])
});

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
  const tiers = BILLING_CONSENT[authorization.provider]?.tiers;
  if (tiers && !tiers.includes(authorization.tier)) {
    throw policyError(`An authorization for ${authorization.provider} must name its tier (${tiers.join(" or ")}): one key name serves both and the tier is never inferred. Nothing was launched.`,
      { provider, kind, code: "provider_env_authorization_invalid" });
  }
  return authorization;
}

/**
 * Validates an explicit private-setup secret request. Returns null when none was given. Malformed or outside the allow table throws
 * (names only): an operation that asks for a secret it may not have must fail loudly, never silently run without or with it.
 */
function checkSetupSecret(setupSecret, provider, kind, denylist) {
  if (setupSecret === undefined || setupSecret === null) return null;
  const valid = typeof setupSecret === "object" && !Array.isArray(setupSecret)
    && isNonEmptyString(setupSecret.name) && isNonEmptyString(setupSecret.operation) && isNonEmptyString(setupSecret.reason);
  if (!valid) {
    throw policyError("A setupSecret needs name, operation and reason, all non-empty strings. Nothing was launched.", { provider, kind, code: "provider_env_setup_secret_invalid" });
  }
  const allowed = (SETUP_SECRET_OPERATIONS[setupSecret.name] ?? []).some((row) => row.operation === setupSecret.operation
    && row.provider === provider && row.kind === kind && (row.mode !== "denylist" || denylist));
  if (!allowed) {
    throw policyError(`The setupSecret ${String(setupSecret.name)} for operation ${String(setupSecret.operation)} is not allowed for ${provider}/${kind}${denylist ? "" : " outside denylist mode"}: only an operation on the setup allow table may carry it. Nothing was launched.`,
      { provider, kind, variables: [String(setupSecret.name)], code: "provider_env_setup_secret_refused" });
  }
  return setupSecret;
}

const setupSecretNames = (setupSecret) => new Set(setupSecret ? [setupSecret.name] : []);

/** The authorization that applies to exactly this provider and kind, or null. Scope isolation lives here. */
function scopedAuthorization(provider, kind, authorization) {
  const checked = checkAuthorization(authorization, provider, kind);
  if (!checked || checked.provider !== provider || checked.kind !== kind) return null;
  const billing = billingFor(provider, kind);
  return billing && billing.consent === "required" ? checked : null;
}

/** Billing variable names a launch may carry: only the ones an authorization in scope admits. */
function admittedBillingKeys(provider, kind, authorization) {
  const billing = billingFor(provider, kind);
  if (!billing) return new Set();
  return new Set(scopedAuthorization(provider, kind, authorization) ? billing.keys : []);
}

// An authorized key is "api-key-authorized" except an opencode "go" key: Go is a subscription plan and the key cannot prove it is one.
const authorizedModality = (scoped) => (scoped.provider === "opencode" && scoped.tier === "go" ? "none-verified" : "api-key-authorized");

function resolveModality(provider, kind, env, authorization) {
  const scoped = scopedAuthorization(provider, kind, authorization);
  if (scoped) {
    const keys = billingFor(provider, kind).keys;
    if (Object.keys(env ?? {}).some((key) => keys.includes(key) && present(env[key]))) return authorizedModality(scoped);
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
    modality: authorized ? authorizedModality(scopedAuthorization(provider, kind, authorization)) : STATIC_MODALITY[provider],
    payPerTokenByNature: Boolean(billing?.payPerTokenByNature),
    ...(denylistReason && provider === "generic" ? { denylistReason: String(denylistReason) } : {})
  };
}

const present = (value) => value != null && value !== "";

function refusedKeepNames({ provider, keep, admitted }) {
  return [...keep].filter((key) => (isBillingEnvKey(key) && !admitted.has(key))
    // Source-host and registry tokens only travel as a setupSecret, never through keep.
    || isAmbientSecret(key)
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
 *   setupSecret: `{ name, operation, reason }`, an explicit bounded private-setup operation that admits one source-host token in
 *     generic denylist mode (see the header). Anything outside the SETUP_SECRET_OPERATIONS allow table throws.
 */
export function buildProviderEnv({ provider, kind, sourceEnv = process.env, keep = [], denylistReason, authorization, setupSecret } = {}) {
  requireKnown(provider, kind);
  const source = sourceEnv ?? {};
  const setup = checkSetupSecret(setupSecret, provider, kind, denylistReason !== undefined);
  const admitted = admittedBillingKeys(provider, kind, authorization);
  const refusedKeep = refusedKeepNames({ provider, keep, admitted });
  if (denylistReason !== undefined) {
    if (provider !== "generic") throw policyError(`Denylist mode is only available to provider generic, not ${provider}.`, { provider, kind, code: "provider_env_denylist_refused" });
    if (typeof denylistReason !== "string" || !denylistReason.trim()) throw policyError("Denylist mode needs a written reason.", { provider, kind, code: "provider_env_denylist_refused" });
    if (refusedKeep.length) throw policyError(`The keep list of ${provider}/${kind} names variables the policy refuses (billing without authorization, a source-host or registry token, or the Claude subscription token outside claude): ${refusedKeep.join(", ")}.`, { provider, kind, variables: refusedKeep });
    const kept = new Set(keep);
    const setupNames = setupSecretNames(setup);
    const env = {};
    for (const [key, value] of Object.entries(source)) {
      if (!present(value) || isBillingEnvKey(key)) continue;
      if (isSecretEnvKey(key) && !kept.has(key) && !setupNames.has(key)) continue;
      if (isAmbientSecret(key) && !setupNames.has(key)) continue;
      env[key] = value;
    }
    return env;
  }
  const allowed = new Set([...BASELINE_KEYS, ...PROVIDER_HOME_KEYS[provider], ...KAIRO_HOME_KEYS[provider], ...subscriptionAuthKeys(provider, kind), ...admitted]);
  if (refusedKeep.length) throw policyError(`The keep list of ${provider}/${kind} names variables the policy refuses (billing without authorization, a source-host or registry token, or the Claude subscription token outside claude): ${refusedKeep.join(", ")}.`, { provider, kind, variables: refusedKeep });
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
    allowKeys: Object.freeze([...new Set([...BASELINE_KEYS, ...PROVIDER_HOME_KEYS[provider], ...KAIRO_HOME_KEYS[provider], ...subscriptionAuthKeys(provider, kind)])]),
    localePattern: patternData(LOCALE_KEY),
    billingKeys: Object.freeze([...BILLING_ENV_KEYS]),
    billingPatterns: Object.freeze([patternData(CODEX_BILLING_ENV_PATTERN), patternData(CLAUDE_BILLING_ENV_PATTERN)]),
    secretKeys: Object.freeze([...SECRET_ENV_KEYS]),
    secretPatterns: Object.freeze([patternData(SECRET_FAMILY_PATTERN), patternData(SECRET_SUFFIX_PATTERN)])
  });
}

/**
 * Throws ProviderEnvPolicyError (variable names only) when a billing variable survives that the policy does not admit, or when a
 * source-host or registry token (AMBIENT_SECRET_ENV_KEYS) is present that no valid setupSecret admits.
 */
export function assertProviderEnv({ provider, kind, env, authorization, setupSecret, denylistReason } = {}) {
  requireKnown(provider, kind);
  const admitted = admittedBillingKeys(provider, kind, authorization);
  const setupNames = setupSecretNames(checkSetupSecret(setupSecret, provider, kind, provider === "generic" && denylistReason !== undefined));
  const offending = Object.keys(env ?? {}).filter((key) => isBillingEnvKey(key) && !admitted.has(key) && present(env[key]));
  if (offending.length) {
    throw policyError(
      `Provider environment policy for ${provider}/${kind} forbids billing variables: ${offending.sort().join(", ")}. `
      + "Nothing was launched and no API-key fallback is used; remove them from the launch environment.",
      { provider, kind, variables: offending }
    );
  }
  const tokens = Object.keys(env ?? {}).filter((key) => isAmbientSecret(key) && !setupNames.has(key) && present(env[key]));
  if (tokens.length) {
    throw policyError(
      `Provider environment policy for ${provider}/${kind} forbids source-host and registry tokens: ${tokens.sort().join(", ")}. `
      + "Nothing was launched; they only travel through an explicit setupSecret of a bounded private-setup operation.",
      { provider, kind, variables: tokens }
    );
  }
  return env;
}

/**
 * Safe record of a launch environment: provider, kind, mode, authentication modality and variable names. Values never appear.
 * When an explicit authorization admitted billing variables that are present, it adds `authorization` with names only
 * (provider, kind, authorizedBy and the admitted variable names, plus the tier for opencode; never the reason text). An
 * opencode record also says tierVerified false (the key cannot prove the tier) and consumption "metered" (zen) or "unverified" (go).
 * An admitted setupSecret that is present adds `setupSecret: { name, operation }`.
 */
export function describeProviderEnv({ provider, kind, env, denylistReason, authorization, setupSecret } = {}) {
  const { mode } = providerEnvPolicy(provider, kind, { denylistReason });
  const modality = resolveModality(provider, kind, env, authorization);
  const record = { provider, kind, mode, modality, variables: Object.keys(env ?? {}).sort() };
  const scoped = scopedAuthorization(provider, kind, authorization);
  const used = scoped ? billingFor(provider, kind).keys.filter((key) => present(env?.[key])).sort() : [];
  if (scoped && used.length) {
    record.authorization = { provider: scoped.provider, kind: scoped.kind, authorizedBy: scoped.authorizedBy, variables: used };
    if (scoped.provider === "opencode") {
      Object.assign(record.authorization, { tier: scoped.tier, tierVerified: false, consumption: scoped.tier === "zen" ? "metered" : "unverified" });
    }
  }
  const setup = checkSetupSecret(setupSecret, provider, kind, provider === "generic" && denylistReason !== undefined);
  if (setup && present(env?.[setup.name])) record.setupSecret = { name: setup.name, operation: setup.operation };
  return record;
}

function prepareLaunch({ provider, kind, sourceEnv, extraEnv, keep, denylistReason, authorization, setupSecret, onRecord }) {
  const env = { ...buildProviderEnv({ provider, kind, sourceEnv, keep, denylistReason, authorization, setupSecret }), ...(extraEnv ?? {}) };
  assertProviderEnv({ provider, kind, env, authorization, setupSecret, denylistReason });
  onRecord?.(describeProviderEnv({ provider, kind, env, denylistReason, authorization, setupSecret }));
  return env;
}

/**
 * Spawn-compatible function that is the launch boundary for one provider and kind: the environment of every call is
 * rebuilt from options.env (default process.env) through the allowlist and asserted before spawnImpl runs.
 */
export function createProviderSpawn({ provider, kind, spawnImpl = nodeSpawn, extraEnv, keep, denylistReason, authorization, setupSecret, onRecord } = {}) {
  requireKnown(provider, kind);
  checkAuthorization(authorization, provider, kind);
  checkSetupSecret(setupSecret, provider, kind, denylistReason !== undefined);
  return (command, args, options = {}) => {
    const env = prepareLaunch({ provider, kind, sourceEnv: options?.env ?? process.env, extraEnv, keep, denylistReason, authorization, setupSecret, onRecord });
    return spawnImpl(command, args, { ...options, env });
  };
}

export function createProviderSpawnSync({ provider, kind, spawnImpl = nodeSpawnSync, extraEnv, keep, denylistReason, authorization, setupSecret, onRecord } = {}) {
  return createProviderSpawn({ provider, kind, spawnImpl, extraEnv, keep, denylistReason, authorization, setupSecret, onRecord });
}

/** Starts a provider process. Same arguments as child_process.spawn plus the policy fields; sourceEnv replaces options.env. */
export function spawnProvider({ provider, kind, command, args = [], options = {}, sourceEnv, spawnImpl, extraEnv, keep, denylistReason, authorization, setupSecret, onRecord } = {}) {
  const launch = createProviderSpawn({ provider, kind, spawnImpl, extraEnv, keep, denylistReason, authorization, setupSecret, onRecord });
  return launch(command, args, sourceEnv === undefined ? options : { ...options, env: sourceEnv });
}

export function spawnProviderSync({ provider, kind, command, args = [], options = {}, sourceEnv, spawnImpl, extraEnv, keep, denylistReason, authorization, setupSecret, onRecord } = {}) {
  const launch = createProviderSpawnSync({ provider, kind, spawnImpl, extraEnv, keep, denylistReason, authorization, setupSecret, onRecord });
  return launch(command, args, sourceEnv === undefined ? options : { ...options, env: sourceEnv });
}

// ---- Controlled temporary directories (kairo team exec, Codex) ----
// A Codex child writes its scratch under TMPDIR/TMP/TEMP and Kairo may point Codex's own `-o` file there. The launch accepts only a
// real directory inside a system temporary tree, so a variable naming the work directory, the home directory or a link that escapes
// cannot widen where a sandboxed child writes. Passthrough stays: a valid value reaches the child unchanged.
const TEMP_ENV_KEYS = Object.freeze(["TMPDIR", "TMP", "TEMP"]);
// Shared, root-owned, sticky system roots: a TMPDIR that is exactly one of these is accepted without the ownership rule.
const SHARED_TEMP_ROOTS = Object.freeze(["/tmp", "/private/tmp"]);
const SYSTEM_TEMP_ROOTS = Object.freeze([...SHARED_TEMP_ROOTS, "/var/folders", "/private/var/folders"]);
const STICKY_BIT = 0o1000;

const tryRealpath = (path) => { try { return realpathSync(path); } catch { return null; } };
const isInsideOrEqual = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const currentUid = () => (typeof process.getuid === "function" ? process.getuid() : null);

/** Real paths of the allowed temporary roots: the real os.tmpdir() and the system temporary trees that exist on this machine. */
export function allowedTempRoots({ osTmpdir = tmpdir } = {}) {
  const roots = new Set();
  for (const candidate of [osTmpdir(), ...SYSTEM_TEMP_ROOTS]) {
    const real = typeof candidate === "string" && isAbsolute(candidate) ? tryRealpath(candidate) : null;
    if (real) roots.add(real);
  }
  return [...roots];
}

/**
 * Throws when TMPDIR, TMP or TEMP is set to anything but an absolute path to an existing directory, owned by the current user, whose
 * real path lies inside an allowed temporary root and is neither the home directory nor the work directory nor inside the work
 * directory. An unset variable is fine; other variables are ignored. `uid` and `roots` are injectable for tests.
 */
export function assertSafeTempEnv(env = {}, { workDir, uid = currentUid(), roots = allowedTempRoots() } = {}) {
  const source = env ?? {};
  const home = typeof source.HOME === "string" && isAbsolute(source.HOME) ? tryRealpath(source.HOME) : null;
  const work = typeof workDir === "string" && workDir ? (tryRealpath(workDir) ?? resolve(workDir)) : null;
  for (const key of TEMP_ENV_KEYS) {
    if (!Object.hasOwn(source, key) || source[key] === undefined) continue;
    const refuse = (reason) => policyError(`${key} ${reason}; nothing was launched. Use an existing directory inside a system temporary root.`, { provider: "codex", kind: "exec", variables: [key], code: "unsafe_temp_dir" });
    const value = source[key];
    if (typeof value !== "string" || !value || value.includes("\0") || !isAbsolute(value)) throw refuse("must be an absolute path");
    const real = tryRealpath(value);
    if (!real) throw refuse("does not exist");
    const info = statSync(real);
    if (!info.isDirectory()) throw refuse("is not a directory");
    if (!roots.some((root) => isInsideOrEqual(real, root))) throw refuse("is outside the allowed temporary roots");
    const shared = SHARED_TEMP_ROOTS.some((root) => tryRealpath(root) === real) && (info.mode & STICKY_BIT) !== 0;
    if (uid !== null && info.uid !== uid && !shared) throw refuse("is not owned by the current user");
    if (home && real === home) throw refuse("is the home directory");
    if (work && isInsideOrEqual(real, work)) throw refuse("is the work directory or inside it");
  }
}

/**
 * Validated real path for Codex's native `-o` file. The path must be absolute, without NUL or a `..` segment; its parent must be an
 * existing directory whose real path lies inside an allowed temporary root; an existing target must be a regular file owned by the
 * current user and never a symbolic link. Kairo never creates the file: Codex writes it, and the mode it uses is Codex's own.
 */
export function resolveScopedOutputFile(path, { uid = currentUid(), roots = allowedTempRoots() } = {}) {
  if (typeof path !== "string" || !path || !isAbsolute(path)) throw new Error("--output-file must be an absolute path.");
  if (path.includes("\0")) throw new Error("--output-file must not contain a NUL byte.");
  if (path.split(/[\\/]/).includes("..")) throw new Error("--output-file must not contain a .. segment.");
  const name = basename(path);
  if (!name || name === "." || path.endsWith("/")) throw new Error(`--output-file must name a file: ${path}`);
  const parent = tryRealpath(dirname(path));
  if (!parent) throw new Error(`--output-file parent directory does not exist: ${dirname(path)}`);
  if (!statSync(parent).isDirectory()) throw new Error(`--output-file parent is not a directory: ${dirname(path)}`);
  if (!roots.some((root) => isInsideOrEqual(parent, root))) throw new Error(`--output-file ${path} is outside the allowed temporary roots; nothing was launched.`);
  const target = join(parent, name);
  let info = null;
  try { info = lstatSync(target); } catch (error) { if (error?.code !== "ENOENT") throw new Error(`--output-file cannot be inspected: ${target}`); }
  if (info) {
    if (info.isSymbolicLink()) throw new Error(`--output-file is a symbolic link: ${target}`);
    if (!info.isFile()) throw new Error(`--output-file is not a regular file: ${target}`);
    if (uid !== null && info.uid !== uid) throw new Error(`--output-file is not owned by the current user: ${target}`);
  }
  return target;
}
