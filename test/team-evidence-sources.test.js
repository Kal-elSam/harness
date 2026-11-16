import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The production evidence assembly in the team service is too heavy to run
// in isolation; pin that the independent source is wired next to the vendor one.
test("team service ingests the independent benchmark source right after the vendor snapshots", () => {
  const source = readFileSync(new URL("../src/global/team/service.js", import.meta.url), "utf8");
  assert.match(source, /import \{ ingestIndependentBenchmarkEvidence \} from "\.\.\/intelligence\/independent-benchmark-snapshots\.js"/);
  assert.match(source, /ingestOfficialSnapshotEvidence\(registry\);\s*ingestIndependentBenchmarkEvidence\(registry\);/);
});
