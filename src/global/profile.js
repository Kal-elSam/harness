import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { harnessHomePaths } from "./paths.js";
import { AGENT_CAPABILITY_IDS } from "./agent-capabilities/index.js";
import { classifyCustomBaseUrl, isValidEnvironmentName } from "./intelligence/custom-url.js";
import { validateRuntimeProfile, RUNTIME_PROFILE_KEYS } from "./runtime/run-profile.js";
import { EXECUTION_ADAPTER_IDS } from "./runtime/execution-adapters/index.js";
import { writeAtomicJson } from "./runtime/write-atomic-json.js";
import { TEAM_PROVIDERS } from "./intelligence/role-demand.js";

/** Providers that may hold team roles when the profile does not say otherwise (one constant, shared with role-demand). */
export const DEFAULT_TEAM_PROVIDERS = TEAM_PROVIDERS;
/** Provider ids that carry team models and may be listed in teamProviders. */
export const KNOWN_TEAM_PROVIDER_IDS = Object.freeze(["claude", "codex", "cursor", "opencode-go"]);

export const PROFILE_KEYS = new Set([
  "coordinator",
  "defaultAgents",
  "defaultComponents",
  "applyMode",
  "preferredBackend",
  "preferredModel",
  "cloudConsent",
  "tokenBudget",
  "stableContextBudget",
  "requestContextBudget",
  "providerTokenBudgets",
  "customProviders",
  "teamProviders",
  ...RUNTIME_PROFILE_KEYS
]);

export const DEFAULT_PROFILE = {
  coordinator: null,
  defaultAgents: "detected",
  defaultComponents: null,
  applyMode: "prompt",
  preferredBackend: null,
  preferredModel: null,
  cloudConsent: false,
  tokenBudget: null,
  stableContextBudget: null,
  requestContextBudget: null,
  providerTokenBudgets: {},
  customProviders: [],
  teamProviders: [...DEFAULT_TEAM_PROVIDERS],
  agentAliases: {},
  modelAliases: {},
  defaultPermissions: [],
  defaultRuntimeAgent: null,
  defaultRuntimeModel: null,
  captureTranscript: false
};

const APPLY_MODES = new Set(["prompt", "confirm"]);

export function getGlobalProfilePath(homeDir) {
  return join(harnessHomePaths(homeDir).root, "profile.json");
}

export function getProjectProfilePath(workspaceRoot) {
  return join(workspaceRoot, ".harness", "kairo.json");
}

/**
 * Reads one profile file directly. There is no existsSync and no separate stat: the read is the one filesystem question. ONLY an ENOENT raised by that read means
 * the file is genuinely absent (null, the existing contract). Every other read error (EACCES, EPERM, ENOTDIR, EIO, EISDIR, ...) propagates as an Error whose message
 * names the path and the code, with the code kept on `error.code` and the original as the `cause`: a profile that may exist and cannot be read is never read as absent.
 * A parse failure or a non-object is never absence either. This removes the window between a stat or existsSync and the read; it does not make the read atomic against every
 * concurrent filesystem change (a profile replaced or a path swapped after the read is out of its reach).
 * `options.readFile` is the one injectable read (default fs.promises.readFile), used by tests to simulate operating-system errors; no production caller passes it.
 * @param {string} filePath
 * @param {{readFile?: (path: string, encoding: string) => Promise<string>}} [options]
 */
export async function loadProfileFile(filePath, { readFile: read = readFile } = {}) {
  let text;
  try {
    text = await read(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    const code = error?.code ?? "unknown error";
    throw Object.assign(new Error(`Invalid profile file at ${filePath}: cannot be read (${code}): ${error?.message ?? error}`, { cause: error }), { code: error?.code });
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid profile file at ${filePath}: ${error.message}`);
  }

  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid profile file at ${filePath}: expected a JSON object.`);
  }

  return parsed;
}

export async function loadGlobalProfile(homeDir, options) {
  return loadProfileFile(getGlobalProfilePath(homeDir), options);
}

export async function loadProjectProfile(workspaceRoot, options) {
  return loadProfileFile(getProjectProfilePath(workspaceRoot), options);
}

export async function resolveProfile({ homeDir, workspaceRoot }) {
  const globalRaw = await loadGlobalProfile(homeDir);
  const projectRaw = await loadProjectProfile(workspaceRoot);

  const merged = {
    ...DEFAULT_PROFILE,
    ...(globalRaw ?? {}),
    ...(projectRaw ?? {})
  };

  validateProfile(merged);
  merged.customProviders = sanitizeCustomProviders(merged.customProviders);

  return {
    profile: merged,
    sources: {
      global: globalRaw ? getGlobalProfilePath(homeDir) : null,
      project: projectRaw ? getProjectProfilePath(workspaceRoot) : null
    }
  };
}

export function buildProfileJson(resolved) {
  const { profile, sources } = resolved;

  return {
    coordinator: profile.coordinator,
    defaultAgents: profile.defaultAgents,
    defaultComponents: profile.defaultComponents,
    applyMode: profile.applyMode,
    preferredBackend: profile.preferredBackend,
    preferredModel: profile.preferredModel,
    cloudConsent: profile.cloudConsent,
    tokenBudget: profile.tokenBudget,
    stableContextBudget: profile.stableContextBudget,
    requestContextBudget: profile.requestContextBudget,
    providerTokenBudgets: profile.providerTokenBudgets ?? {},
    customProviders: sanitizeCustomProviders(profile.customProviders),
    teamProviders: profile.teamProviders ?? [...DEFAULT_TEAM_PROVIDERS],
    agentAliases: profile.agentAliases ?? {},
    modelAliases: profile.modelAliases ?? {},
    defaultPermissions: profile.defaultPermissions ?? [],
    defaultRuntimeAgent: profile.defaultRuntimeAgent ?? null,
    defaultRuntimeModel: profile.defaultRuntimeModel ?? null,
    captureTranscript: profile.captureTranscript ?? false,
    sources: {
      global: sources.global,
      project: sources.project,
      precedence: "project overrides global overrides defaults"
    }
  };
}

export async function saveGlobalProfile(homeDir, profile) {
  validateProfile(profile);
  const { root } = harnessHomePaths(homeDir);
  const profilePath = getGlobalProfilePath(homeDir);
  await mkdir(root, { recursive: true });
  await writeFile(profilePath, `${JSON.stringify(profile, null, 2)}\n`, "utf8");
  return profilePath;
}

export function resolveProfileAgents(profile, detectedAgentIds) {
  if (profile.defaultAgents === "detected") {
    return detectedAgentIds.length > 0 ? [...detectedAgentIds] : [...AGENT_CAPABILITY_IDS];
  }

  if (profile.defaultAgents === "all") {
    return [...AGENT_CAPABILITY_IDS];
  }

  if (Array.isArray(profile.defaultAgents)) {
    return profile.defaultAgents.filter((id) => AGENT_CAPABILITY_IDS.includes(id));
  }

  return [...AGENT_CAPABILITY_IDS];
}

function validateProfile(profile) {
  if (profile.coordinator != null && !AGENT_CAPABILITY_IDS.includes(profile.coordinator)) {
    throw new Error(`Unknown coordinator "${profile.coordinator}". Use ${AGENT_CAPABILITY_IDS.join(", ")} or null.`);
  }

  if (!APPLY_MODES.has(profile.applyMode)) {
    throw new Error(`Invalid applyMode "${profile.applyMode}". Use prompt or confirm.`);
  }

  if (
    profile.defaultAgents !== "detected"
    && profile.defaultAgents !== "all"
    && !Array.isArray(profile.defaultAgents)
  ) {
    throw new Error('Profile defaultAgents must be "detected", "all", or an agent list.');
  }

  if (Array.isArray(profile.defaultAgents)) {
    for (const agent of profile.defaultAgents) {
      if (!AGENT_CAPABILITY_IDS.includes(agent)) {
        throw new Error(`Unknown agent "${agent}" in profile.`);
      }
    }
  }

  if (profile.defaultComponents != null && !Array.isArray(profile.defaultComponents)) {
    throw new Error("Profile defaultComponents must be an array or null.");
  }

  if (profile.cloudConsent != null && typeof profile.cloudConsent !== "boolean") {
    throw new Error("Profile cloudConsent must be a boolean.");
  }

  for (const key of ["tokenBudget", "stableContextBudget", "requestContextBudget"]) {
    if (profile[key] != null && (!Number.isFinite(profile[key]) || profile[key] < 1)) {
      throw new Error(`Profile ${key} must be a positive number or null.`);
    }
  }

  validateProviderTokenBudgets(profile.providerTokenBudgets);
  validateTeamProviders(profile.teamProviders);

  if (profile.preferredBackend != null && typeof profile.preferredBackend !== "string") {
    throw new Error("Profile preferredBackend must be a string or null.");
  }

  if (profile.preferredModel != null && typeof profile.preferredModel !== "string") {
    throw new Error("Profile preferredModel must be a string or null.");
  }

  validateNoSecrets(profile);
  validateCustomProviders(profile.customProviders);
  validateRuntimeProfile(profile);
}

/**
 * Secret-looking key segments after camelCase → snake_case normalization.
 * `api_key_env` is the only credential-related key allowed (env var name, not a secret).
 */
const SECRET_KEY_PATTERN = /(^|_)(api_?key|api_?token|access_?token|auth_?token|client_?secret|private_?key|authorization(_header)?|password|secrets?|credentials?|bearer|token)(_|$)/;
const SECRET_KEY_ALLOWLIST = new Set([
  "api_key_env",
  "token_budget",
  "stable_context_budget",
  "request_context_budget",
  "provider_token_budgets"
]);
const SECRET_VALUE_PATTERN = /^(sk-[A-Za-z0-9]|sk-or-|gh[pousr]_|xox[baprs]-|AKIA[0-9A-Z]{16}\b|Bearer\s+\S+|eyJ[A-Za-z0-9_-]+\.)|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;

export function normalizeProfileKey(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toLowerCase();
}

export function isForbiddenSecretKey(key) {
  const normalized = normalizeProfileKey(key);
  if (SECRET_KEY_ALLOWLIST.has(normalized)) return false;
  return SECRET_KEY_PATTERN.test(normalized);
}

function validateNoSecrets(profile) {
  walkForSecrets(profile);
}

function walkForSecrets(value) {
  if (typeof value === "string") {
    if (SECRET_VALUE_PATTERN.test(value)) {
      throw new Error("Profile must not store credential-like values. Use environment variables.");
    }
    return;
  }
  if (value == null || typeof value !== "object") return;

  for (const [key, nested] of Object.entries(value)) {
    const normalizedKey = normalizeProfileKey(key);

    // apiKeyEnv is the only allowed credential-related key: it names an env var.
    if (normalizedKey === "api_key_env") {
      if (typeof nested === "string" && SECRET_VALUE_PATTERN.test(nested)) {
        throw new Error("Profile must not store credential-like values. Use environment variables.");
      }
      continue;
    }

    if (isForbiddenSecretKey(key)) {
      throw new Error(`Profile must not store credentials (rejected key "${key}"). Use environment variables.`);
    }
    if (typeof nested === "string" && SECRET_VALUE_PATTERN.test(nested)) {
      throw new Error("Profile must not store credential-like values. Use environment variables.");
    }
    walkForSecrets(nested);
  }
}

/** Throws unless value is absent or a non-empty array of known provider ids. */
export function validateTeamProviders(value) {
  if (value == null) return;
  const allowed = KNOWN_TEAM_PROVIDER_IDS.join(", ");
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Profile teamProviders must be a non-empty array of provider ids. Use ${allowed}.`);
  }
  for (const id of value) {
    if (id === "opencode") {
      throw new Error(`Unknown provider "opencode" in teamProviders. Use "opencode-go" for OpenCode Go models. Use ${allowed}.`);
    }
    if (!KNOWN_TEAM_PROVIDER_IDS.includes(id)) {
      throw new Error(`Unknown provider "${id}" in teamProviders. Use ${allowed}.`);
    }
  }
}

/**
 * Effective team providers and where they came from: the project profile wins
 * over the global profile, which wins over the default. Only an invalid
 * teamProviders value throws; an unreadable profile falls back to the default
 * so team commands keep working.
 * @returns {Promise<{teamProviders: string[], source: "project"|"global"|"default", path: string|null}>}
 */
export async function resolveTeamProvidersWithSource({ homeDir, workspaceRoot } = {}) {
  const sources = [
    ["project", workspaceRoot ? getProjectProfilePath(workspaceRoot) : null, async () => (workspaceRoot ? loadProjectProfile(workspaceRoot) : null)],
    ["global", homeDir ? getGlobalProfilePath(homeDir) : null, async () => (homeDir ? loadGlobalProfile(homeDir) : null)]
  ];
  for (const [source, path, load] of sources) {
    const raw = await load().catch(() => null);
    if (raw?.teamProviders == null) continue;
    validateTeamProviders(raw.teamProviders);
    return { teamProviders: [...new Set(raw.teamProviders)], source, path };
  }
  return { teamProviders: [...DEFAULT_TEAM_PROVIDERS], source: "default", path: null };
}

export async function resolveTeamProviders(args = {}) {
  return (await resolveTeamProvidersWithSource(args)).teamProviders;
}

/** Writes teamProviders into the global profile, keeping every other field. */
export async function saveGlobalTeamProviders(homeDir, teamProviders) {
  validateTeamProviders(teamProviders);
  const current = (await loadGlobalProfile(homeDir)) ?? {};
  const { root } = harnessHomePaths(homeDir);
  const profilePath = getGlobalProfilePath(homeDir);
  await mkdir(root, { recursive: true });
  await writeAtomicJson(profilePath, { ...current, teamProviders: [...new Set(teamProviders)] });
  return profilePath;
}

function validateProviderTokenBudgets(budgets) {
  if (budgets == null) return;
  if (typeof budgets !== "object" || Array.isArray(budgets)) {
    throw new Error("Profile providerTokenBudgets must be an object mapping provider id to a positive number.");
  }
  for (const [provider, budget] of Object.entries(budgets)) {
    if (!EXECUTION_ADAPTER_IDS.includes(provider)) {
      throw new Error(`Unknown provider "${provider}" in providerTokenBudgets. Use ${EXECUTION_ADAPTER_IDS.join(", ")}.`);
    }
    if (!Number.isFinite(budget) || budget < 1) {
      throw new Error(`Profile providerTokenBudgets.${provider} must be a positive number.`);
    }
  }
}

function validateCustomProviders(providers) {
  if (providers == null) return;
  if (!Array.isArray(providers)) {
    throw new Error("Profile customProviders must be an array.");
  }

  for (const provider of providers) {
    if (provider == null || typeof provider !== "object" || Array.isArray(provider)) {
      throw new Error("Each customProviders entry must be an object.");
    }
    if (!provider.baseUrl || typeof provider.baseUrl !== "string") {
      throw new Error("customProviders entries require baseUrl.");
    }
    for (const key of Object.keys(provider)) {
      if (normalizeProfileKey(key) === "api_key_env") continue;
      if (isForbiddenSecretKey(key)) {
        throw new Error(`customProviders must not include "${key}". Use apiKeyEnv to name an environment variable.`);
      }
    }
    if (provider.apiKey != null || provider.token != null || provider.secret != null) {
      throw new Error("customProviders must not embed secrets. Set apiKeyEnv to an environment variable name.");
    }
    if (provider.apiKeyEnv != null && !isValidEnvironmentName(provider.apiKeyEnv)) {
      throw new Error("customProviders apiKeyEnv must be a valid uppercase environment variable name.");
    }
    const location = classifyCustomBaseUrl(provider.baseUrl);
    if (provider.apiKeyEnv && !location.local) {
      throw new Error(
        "Remote custom providers cannot use apiKeyEnv in 0.2.0; use a built-in provider or a local endpoint."
      );
    }
  }
}

function sanitizeCustomProviders(providers) {
  if (!Array.isArray(providers)) return [];
  return providers.map((provider) => ({
    id: provider.id ?? "custom",
    label: provider.label ?? "Custom provider",
    baseUrl: provider.baseUrl,
    modelId: provider.modelId ?? null,
    apiKeyEnv: provider.apiKeyEnv ?? null,
    local: classifyCustomBaseUrl(provider.baseUrl).local
  }));
}
