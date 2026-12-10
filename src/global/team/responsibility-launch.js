// The launch state of one responsibility (L2 U3, spec S4), read from the responsibility registry and the hook launch evaluation. The team tree
// (`kairo team default`, launchability rows) shows exactly this state, so it never judges a role by its own name derivation.
import { roleAgentName } from '../intelligence/role-catalog.js';
import { listResponsibilities } from '../intelligence/responsibility-registry.js';
import { DELIVERY_PERMISSION, TRANSPORT_DELIVERY_REFUSAL, fallbackTransportFor } from '../hosts/transport-agents.js';
import { evaluateAgentLaunch, resolveRoleLaunch } from './claude-hooks.js';

/**
 * `known` = every agent file present. States:
 * - `launchable`: an installed agent under an accepted name (canonical, legacy alias, registered, team-*) runs it; `launchAgent` names it.
 * - `registered`: the router knows an agent for it, but no agent file is installed.
 * - `unregistered`: no agent is registered for the canonical name (run `kairo team roles sync`).
 * - `not-a-responsibility`: the registry lists no such responsibility (a legacy id, a gentle-ai actor or a transport-named role).
 * `agent` stays the canonical name of the role (the row name); a transport wrapper is never the responsibility. `provider` is the provider the
 * role's route picks (the seat), when known: a Claude route with no installed agent for the role launches through the contained transport
 * `kairo-claude` when that wrapper is installed (L2 U4). The row then carries `transport` beside `launchAgent`; it carries no such field otherwise.
 */
export function responsibilityLaunchState({ role, catalog, known = new Set(), provider = null }) {
  const entry = listResponsibilities(catalog).find(item => item.role === role);
  const agent = entry?.agent ?? roleAgentName(role);
  if (!entry) return { role, agent, state: 'not-a-responsibility', launchable: false, launchAgent: null, reason: `${role}: not a responsibility in the registry; no agent launches it.` };
  const launchAgent = resolveRoleLaunch({ role, catalog, known });
  if (launchAgent !== null) return { role, agent, state: 'launchable', launchable: true, launchAgent, reason: null };
  const permission = catalog?.registry?.[role]?.permission ?? null;
  const transport = fallbackTransportFor(provider, permission);
  const installed = name => name && known.has(name) && evaluateAgentLaunch(name, catalog, known).allowed === true;
  if (installed(transport)) return { role, agent, state: 'launchable', launchable: true, launchAgent: transport, transport, reason: null };
  // A delivering role never launches through the transport (L2 T6, MA55); say so when the transport is installed.
  const refused = permission === DELIVERY_PERMISSION && installed(fallbackTransportFor(provider)) ? ` ${TRANSPORT_DELIVERY_REFUSAL(fallbackTransportFor(provider))}` : '';
  const verdict = evaluateAgentLaunch(agent, catalog, known);
  return verdict.allowed === true
    ? { role, agent, state: 'registered', launchable: false, launchAgent: null,
      reason: `${role}: no installed agent runs it ('${agent}' is registered but no agent file is installed). Run kairo team roles sync to install agents.${refused}` }
    : { role, agent, state: 'unregistered', launchable: false, launchAgent: null, reason: `${verdict.reason}${refused}` };
}
