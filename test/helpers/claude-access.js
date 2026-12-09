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

// Real-flow suites seed access the way production does: the entitlement store's own writer persists allowed entries in the
// sandbox home, and the routing-cache map is what the store resolves for those models (never hand-built evidence).
export async function seedClaudeAccess(homeDir, modelIds, { status = "allowed", now = Date.now(), subscriptionType = "pro" } = {}) {
  const store = await import("../../src/global/observability/claude-entitlement-store.js");
  const probedAt = new Date(now).toISOString();
  const doc = store.mergeEntitlementResults(await store.readClaudeEntitlementCache(homeDir), {
    subscriptionType, results: modelIds.map(modelId => ({ modelId, status, reason: null, probedAt }))
  });
  await store.writeClaudeEntitlementCache(homeDir, doc);
  const resolved = store.resolveClaudeEntitlements({ cache: doc, subscriptionType, catalogIds: modelIds, now });
  return { claude: { ...resolved } };
}
