import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { ProviderEnvPolicyError, createProviderSpawnSync } from "./runtime/provider-env.js";

const DEFAULT_TIMEOUT_MS = 5000;

// Provider CLIs that probeCommand can be asked to run, by executable name. Anything else is not a provider launch.
const PROVIDER_BINARIES = Object.freeze({
  claude: "claude", codex: "codex", "cursor-agent": "cursor", cursor: "cursor", opencode: "opencode", pi: "pi", gemini: "gemini"
});
const VERSION_ARG = /^(?:--version|-V|-v|version)$/;
const GENERIC_DENYLIST_REASON = "probeCommand also runs commands that are not provider CLIs (sysctl, git, graphify, hermes, gentle-ai); "
  + "their environment needs cannot be enumerated, so the billing and API-credential variables and the known secrets are removed "
  + "(GH_TOKEN, NPM_TOKEN, AWS_*, CLAUDE_CODE_OAUTH_TOKEN, ssh agent channels). Probes only read versions and status: nothing is kept.";

// The launch boundary of every probe. The provider and kind come from the caller or from the command: a provider CLI
// gets its allowlist (a version query is kind "version", any other probe is kind "probe"), a command that is not a
// provider CLI gets the denylist of provider "generic". The environment is rebuilt from env (a copy of process.env by
// default) and asserted here, whatever the caller passed.
function launcher({ command, args, provider, kind, spawnImpl, allowlistOnly = false }) {
  const inferred = PROVIDER_BINARIES[basename(String(command))];
  const resolvedProvider = provider ?? inferred ?? "generic";
  const resolvedKind = kind ?? (args.some((arg) => VERSION_ARG.test(String(arg))) ? "version" : "probe");
  const denylist = resolvedProvider === "generic" && !allowlistOnly;
  return createProviderSpawnSync({
    provider: resolvedProvider, kind: resolvedKind, spawnImpl,
    ...(denylist ? { denylistReason: GENERIC_DENYLIST_REASON } : {})
  });
}

export function isExecutableAvailable(command, { env, spawnImpl = spawnSync } = {}) {
  let result;
  try {
    // which only needs PATH: the allowlist of provider "generic" is enough and drops everything else.
    result = launcher({ command: "which", args: [], provider: "generic", kind: "probe", spawnImpl, allowlistOnly: true })("which", [command], { encoding: "utf8", env });
  } catch (error) {
    if (error instanceof ProviderEnvPolicyError) return false;
    throw error;
  }
  return result.status === 0 && result.stdout.trim().length > 0;
}

export function probeCommand(command, args = [], {
  cwd = process.cwd(),
  env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  provider,
  kind,
  spawnImpl = spawnSync
} = {}) {
  let result;
  try {
    result = launcher({ command, args, provider, kind, spawnImpl })(command, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: timeoutMs
    });
  } catch (error) {
    // A refused launch is a failed probe, never a spawn; the message names variables or ids only.
    if (!(error instanceof ProviderEnvPolicyError)) throw error;
    return { ok: false, status: null, stdout: "", stderr: "", error: error.message, timedOut: false };
  }

  return {
    ok: result.status === 0,
    status: result.status,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
    error: result.error?.message ?? null,
    timedOut: result.error?.code === "ETIMEDOUT"
  };
}

export function parseVersionFromOutput(output) {
  if (!output) return null;

  const match = output.match(/(\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?)/);
  return match?.[1] ?? null;
}

export function resolveProbeState({ detected, cliAvailable, authReady, probeError, opaque = false }) {
  if (probeError) return "error";
  if (opaque) return "unknown";
  if (!detected && !cliAvailable) return "unknown";
  if (cliAvailable && authReady) return "available";
  if (authReady) return "authenticated";
  if (detected || cliAvailable) return "detected";
  return "unknown";
}
