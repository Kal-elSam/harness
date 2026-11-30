// Claude side of a managed installation (Runtime Convergence S6, S7, S9):
// - owned transport wrappers (.claude/agents/kairo-PROVIDER.md carrying the Kairo ownership marker) are pinned to the bound
//   runtime instead of a `kairo` on PATH; an update re-pins them, so none stays on a previous runtime;
// - the kairo-router plugin comes from the verified runtime itself, registered as the separate `kairo-managed`
//   marketplace. The legacy `kairo` marketplace is never modified or removed; the legacy plugin is only disabled in the
//   project's local scope, so other projects keep their setup and one session is never governed by both plugins.
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeAtomicText } from "../runtime/write-atomic-json.js";
import { LEGACY_MARKETPLACE, MANAGED_MARKETPLACE, ROUTER_PLUGIN } from "../runtime/managed-runtime.js";
import { WRAPPER_COMMANDS, renderWrapperAgent } from "./claude-code.js";
import { markerText } from "./render.js";

export const MANAGED_PLUGIN_ID = `${ROUTER_PLUGIN}@${MANAGED_MARKETPLACE}`;
export const LEGACY_PLUGIN_ID = `${ROUTER_PLUGIN}@${LEGACY_MARKETPLACE}`;

// The wrapper's sh -c body is single-quoted, so a bound path is written double-quoted and must not need escaping.
const SAFE_PATH = /^[A-Za-z0-9_./@+:-]+$/;

/** A wrapper agent whose Kairo commands run the bound runtime: `"NODE" "CLI" team ...` instead of `kairo team ...`. */
export function renderBoundWrapper(provider, runtime) {
  for (const path of [runtime.nodePath, runtime.cliPath]) {
    if (!SAFE_PATH.test(path)) throw new Error(`The bound runtime path cannot be written into a wrapper safely: ${path}`);
  }
  const { path, content } = renderWrapperAgent(provider);
  return { path, content: content.replaceAll("kairo team ", `"${runtime.nodePath}" "${runtime.cliPath}" team `) };
}

/** Plans the owned wrappers of `projectDir`; agent files without the ownership marker are never touched. */
export function planOwnedWrappers({ projectDir, runtime }) {
  const plans = [];
  for (const provider of Object.keys(WRAPPER_COMMANDS)) {
    const name = `kairo-${provider}`;
    const target = join(projectDir, ".claude", "agents", `${name}.md`);
    if (!existsSync(target)) continue;
    const current = readFileSync(target, "utf8");
    if (!current.includes(markerText("claude-code", name))) continue;
    const next = renderBoundWrapper(provider, runtime).content;
    plans.push({ path: target, current, next, changed: next !== current });
  }
  return plans;
}

export async function applyOwnedWrappers(plans) {
  for (const plan of plans.filter((entry) => entry.changed)) {
    // Re-read before mutation: never overwrite a change made after planning.
    if (readFileSync(plan.path, "utf8") !== plan.current) throw new Error(`${plan.path} changed after planning; retry.`);
    await mkdir(dirname(plan.path), { recursive: true });
    await writeAtomicText(plan.path, plan.next);
  }
}
