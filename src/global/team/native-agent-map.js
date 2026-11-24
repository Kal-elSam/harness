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
//      Reviewer on Claude and Test Runner on Codex have no native agent (`no_native_agent`); the RDD-only review-* and jd-* agents are never mapped.
//
// How the pinned model of an agent file is read (an assumption, stated): a Codex wrapper names its executing model in its body as
// `codex exec ... -m <model>`: that is the pin (provider codex, exact), and the frontmatter `model` (haiku) is the wrapper's own Claude model,
// never the executing one. Any other agent pins its frontmatter `model`: a family alias (`sonnet`, `opus`, `haiku`) pins that family only
// (granularity `family`, so it matches claude-sonnet-* but says nothing about which release the alias resolves to), a full id pins exactly.
// No `model`, or `inherit`, pins nothing.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFrontmatterModel } from '../observability/fleet-platforms.js';
import { generatedAgentName } from '../intelligence/role-catalog.js';
import { evaluateAgentLaunch } from './claude-hooks.js';

export const NATIVE_AGENT_FOR_SEAT = Object.freeze({
  Builder: Object.freeze({ claude: 'team-builder', codex: 'team-builder-codex' }),
  'Test Repro Runner': Object.freeze({ claude: 'team-test-runner' }),
  Reviewer: Object.freeze({ codex: 'team-reviewer-codex' })
});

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
 * `strictAgent` is the `kairo-<slug>` name of the role. Neither the seat nor the agent is ever changed.
 */
export function resolveSeatLaunch({ seat, strictAgent, installedAgents = new Map(), userAgents = new Set(), roleCatalog }) {
  const known = new Set([...userAgents, ...installedAgents.keys()]);
  const verdictOf = (name) => evaluateAgentLaunch(name, roleCatalog, known);
  const pinOf = (name) => pinnedModelOf(installedAgents.get(name));
  const result = (fields) => ({ agent: null, source: null, launchable: false, modelPinned: false, pinnedModel: null, reasonCode: null, reason: null, ...fields });

  const strict = verdictOf(strictAgent);
  if (strict.allowed === true) {
    const pin = pinOf(strictAgent);
    return result({ agent: strictAgent, source: 'kairo-role', launchable: true, modelPinned: Boolean(pin), pinnedModel: pin?.model ?? null });
  }
  const agent = NATIVE_AGENT_FOR_SEAT[seat.role]?.[seat.provider] ?? null;
  if (!agent) {
    return result({ agent: strictAgent, reasonCode: LAUNCH_REASON.NO_NATIVE_AGENT,
      reason: `${LAUNCH_REASON.NO_NATIVE_AGENT}: no existing native agent maps to ${seat.role} on ${seat.provider}` });
  }
  if (!installedAgents.has(agent)) {
    return result({ agent, reasonCode: LAUNCH_REASON.NOT_INSTALLED, reason: `${LAUNCH_REASON.NOT_INSTALLED}: ${agent} is not installed under ~/.claude/agents` });
  }
  const accepted = verdictOf(agent);
  if (accepted.allowed !== true) return result({ agent, reasonCode: LAUNCH_REASON.REJECTED, reason: `${LAUNCH_REASON.REJECTED}: ${accepted.reason}` });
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

/** The launch verdict of each seat `{ role, provider, modelId }`, pure and injectable. Opt-in building block; the preset calls it per seat. */
export function mapSeatsToNativeAgents({ seats, installedAgents = new Map(), userAgents = new Set(), roleCatalog }) {
  return seats.map((seat) => ({ role: seat.role, provider: seat.provider,
    ...resolveSeatLaunch({ seat, strictAgent: `kairo-${generatedAgentName(seat.role)}`, installedAgents, userAgents, roleCatalog }) }));
}
