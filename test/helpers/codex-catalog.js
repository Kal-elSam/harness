// The last good Codex account catalog (model/list) a Codex launch validates its model against (Model Intelligence slice 1, L8). A Codex
// launch without an explicit model runs the account catalog default; a test that launches the Codex adapter for another purpose seeds
// this catalog in the Kairo home the launch reads (HARNESS_HOME, else HOME: <home>/.harness), always a scratch home. Before the billing
// gate these launches passed only because the real home's catalog or Codex config was reachable.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CODEX_CATALOG } from "./billing-world.js";

/** The catalog default model: what a model-less Codex launch resolves to and passes as --model. */
export const CODEX_DEFAULT_MODEL = CODEX_CATALOG.find((row) => row.isDefault).id;

/**
 * Write the catalog under `<home>/.harness/codex-models-last-good.json`. Refuses an unset home so it never writes outside a scratch home.
 * @param {string} [home] defaults to this process's HOME (the isolation preload pins it to a scratch directory)
 * @returns {string} the catalog path
 */
export function seedCodexAccountCatalog(home = process.env.HOME) {
  if (typeof home !== "string" || !home) throw new Error("seedCodexAccountCatalog needs a scratch home");
  const dir = join(home, ".harness");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "codex-models-last-good.json");
  writeFileSync(path, JSON.stringify({ savedAt: Date.now(), models: CODEX_CATALOG }));
  return path;
}
