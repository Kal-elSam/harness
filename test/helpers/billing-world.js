// Scratch homes for billing tests: a HOME with optional Claude settings and Codex config, and a Kairo home holding the
// last good Codex account catalog. Local files only; nothing here runs a provider.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CODEX_CATALOG = Object.freeze([
  { id: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", isDefault: true, hidden: false },
  { id: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", isDefault: false, hidden: false },
  { id: "gpt-reserve", displayName: "Reserve", isDefault: false, hidden: true }
]);

/**
 * @param {{claudeSettings?: object|string, projectSettings?: object, localSettings?: object, codexConfig?: string,
 *   projectCodexConfig?: string, codexCatalog?: object[]|null|string, env?: object}} [world]
 * @returns {{home: string, project: string, env: object, cleanup: () => void}}
 */
export function billingWorld(world = {}) {
  const home = mkdtempSync(join(tmpdir(), "kairo-billing-world-"));
  const project = join(home, "project");
  mkdirSync(join(project, ".claude"), { recursive: true });
  const write = (path, value) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value)); };
  if (world.claudeSettings !== undefined) write(join(home, ".claude", "settings.json"), world.claudeSettings);
  if (world.projectSettings !== undefined) write(join(project, ".claude", "settings.json"), world.projectSettings);
  if (world.localSettings !== undefined) write(join(project, ".claude", "settings.local.json"), world.localSettings);
  if (world.codexConfig !== undefined) write(join(home, ".codex", "config.toml"), world.codexConfig);
  if (world.projectCodexConfig !== undefined) write(join(project, ".codex", "config.toml"), world.projectCodexConfig);
  const catalog = world.codexCatalog === undefined ? CODEX_CATALOG : world.codexCatalog;
  if (catalog !== null) write(join(home, ".harness", "codex-models-last-good.json"), typeof catalog === "string" ? catalog : { savedAt: Date.now(), models: catalog });
  const env = { HOME: home, HARNESS_HOME: home, PATH: process.env.PATH ?? "", ...(world.env ?? {}) };
  return { home, project, env, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}
