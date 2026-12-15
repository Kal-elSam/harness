// Launch path of a default-team seat through the agents that are really installed (`~/.claude/agents`), verified and honest.
//
// Pure except `readInstalledAgents` (one directory read): the installed agents and their parsed frontmatter are passed in, so a test never
// reads the real ~/.claude. It adds no routing policy: the seat (provider, model) is decided by the selector and is never changed to fit an
// agent. A mismatch is reported, not repaired.
//
// Resolution per seat, strictest first:
//   1. `kairo-<role slug>` installed and accepted by the launch policy (evaluateAgentLaunch): launches as before (source `kairo-role`).
//   2. Otherwise a native mapping (NATIVE_AGENT_FOR_SEAT). It is launchable only when ALL hold: the agent file is installed, the launch
//      policy accepts the name, and the agent is MODEL-FAITHFUL: the model it pins is the seat's provider and model.
//      Reviewer on Claude and Test Repro Runner on Codex have no native agent (`no_native_agent`); the RDD-only review-* and jd-* agents are never mapped.
//      A seat named with a legacy role id (for example `Test Runner`) is looked up under its registry name (`Test Repro Runner`).
//
// Coverage of the nine official seats (OFFICIAL_SEAT_ROLES): a role gets a mapping only for an existing agent that the launch
// policy accepts for that role and whose pinned model was verified; every other role and provider reports `no_native_agent`.
//
// How the pinned model of an agent file is read (an assumption, stated): a Codex wrapper names its executing model in its body as
// `codex exec ... -m <model>`: that is the pin (provider codex, exact), and the frontmatter `model` (haiku) is the wrapper's own Claude model,
// never the executing one. Any other agent pins its frontmatter `model`: a family alias (`sonnet`, `opus`, `haiku`) pins that family only
// (granularity `family`, so it matches claude-sonnet-* but says nothing about which release the alias resolves to), a full id pins exactly.
// No `model`, or `inherit`, pins nothing.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFrontmatterModel } from '../observability/fleet-platforms.js';
import { roleAgentName } from '../intelligence/role-catalog.js';
import { DEFAULT_CATALOG_ROLES, roleIdsOnRead } from '../intelligence/role-registry.js';
import { evaluateAgentLaunch } from './claude-hooks.js';
import { DELIVERY_PERMISSION, TRANSPORT_DELIVERY_REFUSAL, fallbackTransportFor } from '../hosts/transport-agents.js';

// G1 correction: a seat on Codex never launches through a hand-built wrapper that runs `codex exec` with a model and an effort of its own (the
// 2026-12-03 consumption incident: team-builder-codex and team-researcher-codex fixed gpt-6.2-sol at medium whatever the route said). It launches
// through the governed bridge `kairo-codex`, which holds no model or effort: the hook hands it the route's model, provider, effort, role and
// execution id and `kairo team exec` binds them again. The coverage (which role runs on which provider) is unchanged; only the agent is.
// The hand-installed global wrappers and Codex agent files that still pinned a model (team-*-codex, ~/.codex/agents/*.toml) have a pin-free
// replacement in integrations/global-wrappers (route at launch, then `kairo team exec`; no model or effort in the file), guarded by
// test/static-pin-wrappers.test.js. Until it is applied, the pinned copies stay out of the mapping above: only `kairo-codex` is mapped for Codex.
export const GOVERNED_BRIDGE_FOR_PROVIDER = Object.freeze({ codex: 'kairo-codex' });
export const NATIVE_AGENT_FOR_SEAT = Object.freeze({
  Builder: Object.freeze({ claude: 'team-builder', codex: GOVERNED_BRIDGE_FOR_PROVIDER.codex }),
  'Test Repro Runner': Object.freeze({ claude: 'team-test-runner' }),
  Reviewer: Object.freeze({ codex: GOVERNED_BRIDGE_FOR_PROVIDER.codex })
});
const isGovernedBridge = (agent) => Object.values(GOVERNED_BRIDGE_FOR_PROVIDER).includes(agent);

// D-A1: the default catalog roles that are capabilities, not permanent seats of the official team.
const NON_SEAT_ROLES = new Set(['Frontier Authority', 'Execution Coordinator', 'Delivery Coordinator']);
/** The nine official seats (S3 cells), in registry order, by registry name. */
export const OFFICIAL_SEAT_ROLES = Object.freeze(DEFAULT_CATALOG_ROLES.filter((role) => !NON_SEAT_ROLES.has(role)));
const COVERED_PROVIDERS = Object.freeze(['claude', 'codex']);

/** The registry name a seat role is mapped under: a legacy id with exactly one registry name resolves to it. */
function mappedRole(role) {
  const ids = roleIdsOnRead(role);
  return ids.length === 1 ? ids[0] : role;
}
const noNativeAgentReason = (role, provider) => `${LAUNCH_REASON.NO_NATIVE_AGENT}: no existing native agent maps to ${role} on ${provider}`;

export const LAUNCH_REASON = Object.freeze({
  NO_SEAT: 'no_seat', NO_NATIVE_AGENT: 'no_native_agent', NOT_INSTALLED: 'agent_not_installed', REJECTED: 'agent_launch_rejected',
  UNPINNED: 'agent_model_unpinned', MISMATCH: 'agent_model_mismatch'
});

const FAMILY_ALIASES = new Set(['opus', 'sonnet', 'haiku']);
const FRONTMATTER_END = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
const CODEX_EXEC_MODEL = /\bcodex\s+exec\b[^\n]*?\s-m\s+["']?([\w.\-]+)["']?/;

/** One agent file: its name, the frontmatter `model`, and the model a Codex wrapper pins in its body (null for any other agent). */
export function parseAgentFile(text, fileName = '') {
  const { model, name } = parseFrontmatterModel(text);
  const body = String(text ?? '').replace(FRONTMATTER_END, '');
  return { name: name ?? String(fileName).replace(/\.md$/, ''), file: fileName, model, codexModel: CODEX_EXEC_MODEL.exec(body)?.[1] ?? null };
}

/** The agents defined in one directory, keyed by name; an unreadable entry or a missing directory is skipped, never fatal. */
export async function readInstalledAgents(dir) {
  const agents = new Map();
  let files = [];
  try { files = (await readdir(dir)).filter((file) => file.endsWith('.md')); } catch { return agents; }
  for (const file of files) {
    try {
      const info = parseAgentFile(await readFile(join(dir, file), 'utf8'), file);
      agents.set(info.name, info);
    } catch { /* skipped */ }
  }
  return agents;
}

/** What an agent file pins, or null: `{ provider, model, granularity }`. */
export function pinnedModelOf(info) {
  if (!info) return null;
  if (info.codexModel) return { provider: 'codex', model: info.codexModel, granularity: 'exact' };
  if (info.model && info.model !== 'inherit') return { provider: 'claude', model: info.model, granularity: FAMILY_ALIASES.has(info.model) ? 'family' : 'exact' };
  return null;
}

function pinMatchesSeat(pin, seat) {
  if (pin.provider !== seat.provider) return false;
  if (pin.granularity === 'family') return new RegExp(`^claude-${pin.model}(-|$)`).test(seat.modelId);
  return pin.model === seat.modelId;
}

const seatText = (seat) => `${seat.provider}/${seat.modelId}`;

/**
 * The launch verdict of one seat: `{ agent, source, launchable, modelPinned, pinnedModel, reasonCode, reason }`.
 * `strictAgent` is the canonical agent name of the role (roleAgentName). Neither the seat nor the agent is ever changed.
 */
export function resolveSeatLaunch({ seat, strictAgent, installedAgents = new Map(), userAgents = new Set(), roleCatalog }) {
  // M2 S1: a seat on a provider with a governed bridge (Codex) launches through that bridge for every role the launch policy lets it serve, whether or not a
  // role-named kairo-<role> agent is installed: that agent is a Claude agent definition and cannot run a Codex seat, and the route hands the hook the bridge.
  // A delivering role never launches through a bridge (MA55); it keeps the verdict it had.
  const bridge = GOVERNED_BRIDGE_FOR_PROVIDER[seat.provider] ?? null;
  const seatPermission = roleCatalog?.registry?.[mappedRole(seat.role)]?.permission ?? roleCatalog?.registry?.[seat.role]?.permission ?? null;
  if (bridge && seatPermission !== DELIVERY_PERMISSION) {
    const known = new Set([...userAgents, ...installedAgents.keys()]);
    // A bridge that pins a Codex model (`codex exec -m`) carries only a seat on that model; a mismatch keeps the verdict it had. A pin-free bridge carries any.
    const found = pinnedModelOf(installedAgents.get(bridge));
    const pin = found?.provider === 'codex' ? found : null;
    if (known.has(bridge) && evaluateAgentLaunch(bridge, roleCatalog, known).allowed === true && (!pin || pinMatchesSeat(pin, seat))) {
      return { agent: bridge, source: 'governed-bridge', launchable: true, modelPinned: Boolean(pin), pinnedModel: pin?.model ?? null, reasonCode: null, reason: null };
    }
  }
  const launch = resolveSeatLaunchOwn({ seat, strictAgent, installedAgents, userAgents, roleCatalog });
  if (launch.launchable || ![LAUNCH_REASON.NO_NATIVE_AGENT, LAUNCH_REASON.NOT_INSTALLED].includes(launch.reasonCode)) return launch;
  // L2 U4: no agent exists for this role on the seat's provider. A Claude seat then runs through the contained transport `kairo-claude`, which
  // holds no model or effort (the route hands them over), when it is installed; it is a transport, never the role's agent. Every other seat,
  // and a Claude seat whose installed agent is wrong (mismatch, unpinned, rejected), keeps the verdict it had.
  const permission = roleCatalog?.registry?.[mappedRole(seat.role)]?.permission ?? roleCatalog?.registry?.[seat.role]?.permission ?? null;
  const transport = fallbackTransportFor(seat.provider, permission);
  const known = new Set([...userAgents, ...installedAgents.keys()]);
  // A delivering role is never launched through the transport (L2 T6, MA55): the seat stays unlaunchable, and says why when the transport is installed.
  if (!transport && permission === DELIVERY_PERMISSION && fallbackTransportFor(seat.provider) && known.has(fallbackTransportFor(seat.provider))) {
    return { ...launch, reason: `${launch.reason}; ${TRANSPORT_DELIVERY_REFUSAL(fallbackTransportFor(seat.provider))}` };
  }
  if (!transport || !known.has(transport) || evaluateAgentLaunch(transport, roleCatalog, known).allowed !== true) return launch;
  return { agent: transport, source: 'governed-transport', launchable: true, modelPinned: false, pinnedModel: null, reasonCode: null, reason: null };
}

function resolveSeatLaunchOwn({ seat, strictAgent, installedAgents, userAgents, roleCatalog }) {
  const known = new Set([...userAgents, ...installedAgents.keys()]);
  const verdictOf = (name) => evaluateAgentLaunch(name, roleCatalog, known);
  const pinOf = (name) => pinnedModelOf(installedAgents.get(name));
  const result = (fields) => ({ agent: null, source: null, launchable: false, modelPinned: false, pinnedModel: null, reasonCode: null, reason: null, ...fields });

  const strict = verdictOf(strictAgent);
  if (strict.allowed === true) {
    const pin = pinOf(strictAgent);
    return result({ agent: strictAgent, source: 'kairo-role', launchable: true, modelPinned: Boolean(pin), pinnedModel: pin?.model ?? null });
  }
  const agent = NATIVE_AGENT_FOR_SEAT[mappedRole(seat.role)]?.[seat.provider] ?? null;
  if (!agent) {
    return result({ agent: strictAgent, reasonCode: LAUNCH_REASON.NO_NATIVE_AGENT, reason: noNativeAgentReason(seat.role, seat.provider) });
  }
  if (!installedAgents.has(agent)) {
    return result({ agent, reasonCode: LAUNCH_REASON.NOT_INSTALLED, reason: `${LAUNCH_REASON.NOT_INSTALLED}: ${agent} is not installed under ~/.claude/agents` });
  }
  const accepted = verdictOf(agent);
  if (accepted.allowed !== true) return result({ agent, reasonCode: LAUNCH_REASON.REJECTED, reason: `${LAUNCH_REASON.REJECTED}: ${accepted.reason}` });
  // The governed bridge pins nothing on purpose: it runs exactly the model and effort the route hands it, so it is faithful by construction.
  if (isGovernedBridge(agent) && agent === GOVERNED_BRIDGE_FOR_PROVIDER[seat.provider]) {
    return result({ agent, source: 'governed-bridge', launchable: true, modelPinned: false, pinnedModel: null });
  }
  const pin = pinOf(agent);
  if (!pin) {
    return result({ agent, reasonCode: LAUNCH_REASON.UNPINNED,
      reason: `${LAUNCH_REASON.UNPINNED}: ${agent} pins no model of its own (no model, or inherit), the seat is ${seatText(seat)}` });
  }
  if (!pinMatchesSeat(pin, seat)) {
    return result({ agent, modelPinned: true, pinnedModel: pin.model, reasonCode: LAUNCH_REASON.MISMATCH,
      reason: `${LAUNCH_REASON.MISMATCH}: ${agent} pins ${pin.model} (${pin.provider}), the seat is ${seatText(seat)}` });
  }
  return result({ agent, source: 'native-mapping', launchable: true, modelPinned: true, pinnedModel: pin.model });
}

/**
 * The native agent of every official seat on each covered provider: `[{ role, providers: { claude, codex } }]`, each entry
 * `{ nativeAgent, reasonCode, reason }`. Static: it names the mapping, not whether the agent is installed or model-faithful
 * on this machine (resolveSeatLaunch decides that per seat).
 */
export function nativeAgentCoverage({ roles = OFFICIAL_SEAT_ROLES, providers = COVERED_PROVIDERS } = {}) {
  return roles.map((role) => ({ role, providers: Object.fromEntries(providers.map((provider) => {
    const nativeAgent = NATIVE_AGENT_FOR_SEAT[mappedRole(role)]?.[provider] ?? null;
    return [provider, nativeAgent ? { nativeAgent, reasonCode: null, reason: null }
      : { nativeAgent: null, reasonCode: LAUNCH_REASON.NO_NATIVE_AGENT, reason: noNativeAgentReason(role, provider) }];
  })) }));
}

/** The launch verdict of each seat `{ role, provider, modelId }`, pure and injectable. Opt-in building block; the preset calls it per seat. */
export function mapSeatsToNativeAgents({ seats, installedAgents = new Map(), userAgents = new Set(), roleCatalog }) {
  return seats.map((seat) => ({ role: seat.role, provider: seat.provider,
    ...resolveSeatLaunch({ seat, strictAgent: roleAgentName(seat.role), installedAgents, userAgents, roleCatalog }) }));
}
