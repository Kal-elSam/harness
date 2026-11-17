import { resolveProjectRoute as routeWithEvidence } from "../../src/global/team/project-router.js";

// Access policy: an absent Claude entitlement entry is no access evidence, so routing fixtures that do not exercise
// access confirm it (allowed) for every Claude model they mention. An entry a test sets explicitly always wins.
export function claudeAccessFor(value) {
  const granted = {};
  const seen = new Set();
  const scan = node => {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (node.adapterId === "claude" && typeof node.modelId === "string") granted[node.modelId] = { status: "allowed", reason: null };
    for (const [key, child] of Object.entries(node)) if (key !== "modelEntitlement") scan(child);
  };
  scan(value);
  return granted;
}

export function withClaudeAccess(args) {
  const explicit = args?.modelEntitlement ?? {};
  return { ...args, modelEntitlement: { ...explicit, claude: { ...claudeAccessFor(args), ...explicit.claude } } };
}

export function resolveProjectRoute(args) {
  return routeWithEvidence(withClaudeAccess(args));
}
