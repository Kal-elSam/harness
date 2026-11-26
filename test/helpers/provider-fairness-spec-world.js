import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAiTeam } from "../../src/global/intelligence/model-intelligence.js";
import { selectDistributedModel } from "../../src/global/intelligence/model-distribution.js";
import { capacity } from "./builder-quality-spec-world.js";

// World for the S23 provider fairness spec: reuses the T28 capacity builder and feeds
// team formation, per-task distribution and the launch ledger through their public interfaces.
export { capacity };
export const NOW = Date.parse("2026-10-22T12:00:00Z");
export const ROLE_IDS = ["Explorer", "Test Runner", "Builder", "Reviewer", "Debugger (fix)", "Architect"];
export const roles = Object.fromEntries(ROLE_IDS.map(role => [role, { required: ["reasoning"] }]));
export const open = { codex: { ok: true }, claude: { ok: true } };

// Two providers, near-equal aptitude, very different price (same shape as test/provider-balance.test.js).
export const fairRow = (adapterId, modelId, score, price) => ({
  adapterId, modelId, intelligenceIndex: score, gpqa: score / 62.5, hle: score / 62.5,
  priceInputPerMTok: price, priceOutputPerMTok: price
});
// L126: the hard model cap of two roles leaves one model per provider unable to seat six roles, so each provider holds two
// near-equal models (same aptitude band, same price band); the rows named "cheap" and "costly" keep their old values.
export const fairRows = () => [fairRow("codex", "cheap", 50, .01), fairRow("codex", "cheap-b", 50, .01), fairRow("claude", "claude-haiku-6-1", 49, 10), fairRow("claude", "claude-opus-6-2", 49, 10), fairRow("claude", "claude-sonnet-6-3", 49, 10)];
export const quota = (codex, claude, codexPace = 1, claudePace = 1) => ({ codex: capacity(codex, codexPace), claude: capacity(claude, claudePace) });

// buildAiTeam reports the capability leader as `primary` even when its provider is not eligible
// ("temporarily unavailable") and then names the executable choice in `fallback`. The seat is the
// choice that can really run: the leader when eligible, otherwise the available fallback.
export const team = (rows, providerCapacity, eligibility = open) => buildAiTeam(rows, eligibility, null, roles, { providerCapacity })
  .map(entry => ({ ...entry, seat: eligibility[entry.primary?.adapterId]?.ok === true ? entry.primary : entry.fallback?.available ? entry.fallback : null }));
export const seatCounts = built => built.reduce((result, entry) => {
  if (entry.seat) result[entry.seat.adapterId] = (result[entry.seat.adapterId] ?? 0) + 1;
  return result;
}, {});
export const providerOf = (built, role) => built.find(entry => entry.role === role).seat?.adapterId ?? null;

export const candidate = (adapterId, modelId, extra = {}) => ({ adapterId, modelId, utility: 1, ...extra });
export const ledgerRun = (adapterId, modelId, status = "completed") => ({ adapterId, modelId, at: NOW - 1000, status });
export const repeat = (count, make) => Array.from({ length: count }, make);
export const pickFor = ({ candidates, providerCapacity, ledger = [], policy = "equal" }) =>
  selectDistributedModel({ role: "Builder", candidates, capacity: providerCapacity, ledger, now: NOW, policy });
// pickFor keeps the S1 equal split (explicit policy) for the "today" characterization; pickCapacity is the S23 default.
export const pickCapacity = args => pickFor({ ...args, policy: "capacity" });

// Real ledger in a scratch directory outside the worktree; removed when the test ends.
export async function ledgerWorld(t) {
  const home = await mkdtemp(join(tmpdir(), "kairo-fairness-home-"));
  const project = await mkdtemp(join(tmpdir(), "kairo-fairness-project-"));
  t.after(() => Promise.all([rm(home, { recursive: true, force: true }), rm(project, { recursive: true, force: true })]));
  let clock = Date.now();
  return { home, project, deps: { now: () => clock }, tick: ms => { clock += ms; } };
}
export const builderRun = { role: "Builder", agent: "team-builder", adapterId: "codex", modelId: "gpt-a" };
