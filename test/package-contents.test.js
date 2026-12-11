import test from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { SDD_SKILL_IDS } from "../src/global/integrations/sdd-destinations.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const SDD_PREFIX = "package/global-template/components/sdd-core";

test("registry smoke script exists in the repository", () => {
  assert.ok(existsSync(join(packageRoot, "scripts/registry-smoke-test.sh")));
});

test("installer smoke script exists in the repository", () => {
  assert.ok(existsSync(join(packageRoot, "scripts/installer-smoke-test.sh")));
});

test("packed tarball includes release scripts and full SDD skill packs", () => {
  assert.equal(SDD_SKILL_IDS.length, 9);

  const tarballName = execSync("npm pack --silent", {
    cwd: packageRoot,
    encoding: "utf8"
  }).trim();
  const tarballPath = join(packageRoot, tarballName);

  try {
    const listing = execSync(`tar -tzf ${tarballPath}`, { encoding: "utf8" });

    assert.ok(listing.includes("package/scripts/check-release-commit.mjs"));
    assert.ok(listing.includes("package/scripts/smoke-test.sh"));
    assert.ok(listing.includes("package/scripts/registry-smoke-test.sh"));
    assert.ok(listing.includes("package/scripts/installer-smoke-test.sh"));
    assert.ok(listing.includes("package/scripts/install.sh"));
    assert.ok(listing.includes("package/scripts/check-published-release.mjs"));
    assert.ok(listing.includes("package/scripts/lib/attribution-guard.mjs"));
    assert.ok(!listing.includes("package/scripts/effort-eval/"), "offline effort evaluation tooling must not ship");
    assert.ok(listing.includes("package/src/global/team/service.js"));
    assert.ok(listing.includes("package/global-template/components/catalog.json"));
    assert.ok(listing.includes(`${SDD_PREFIX}/personas/teaching.md`));

    for (const skillId of SDD_SKILL_IDS) {
      assert.ok(
        listing.includes(`${SDD_PREFIX}/skills/${skillId}/SKILL.md`),
        `missing ${skillId}/SKILL.md in tarball`
      );
      assert.ok(
        listing.includes(`${SDD_PREFIX}/skills/${skillId}/references/contract.md`),
        `missing ${skillId}/references/contract.md in tarball`
      );
    }
  } finally {
    if (existsSync(tarballPath)) unlinkSync(tarballPath);
  }
});

test("packed tarball excludes the vendored third_party/ Pi fork source", () => {
  const dryRunOutput = execSync("npm pack --dry-run --json", {
    cwd: packageRoot,
    encoding: "utf8"
  });
  const [{ files }] = JSON.parse(dryRunOutput);
  const thirdPartyEntries = files
    .map((entry) => entry.path)
    .filter((path) => path.startsWith("third_party/") || path === "third_party" || path.startsWith("scripts/effort-eval/"));

  assert.deepEqual(
    thirdPartyEntries,
    [],
    `expected no third_party/ or scripts/effort-eval/ paths in the packed Kairo package, found: ${thirdPartyEntries.join(", ")}`
  );
});

const PUBLISHED_DOCS = [
  "docs/cli-reference.md",
  "docs/install.md",
  "docs/getting-started.md",
  "docs/existing-setups.md",
  "docs/context-diagnosis.md",
  "docs/artificial-analysis.md",
  "docs/openrouter-benchmarks.md",
  "docs/intelligence.md",
  "docs/gentle-companion.md",
  "docs/mcp-per-project.md",
  "docs/kairo-pane.md",
  "docs/context-budget.md",
  "docs/mcp.md",
  "docs/public-preview/README.md",
  "docs/public-preview/quickstart.md",
  "docs/public-preview/supported-providers.md",
  "docs/public-preview/known-limitations.md"
];

const SECRET_STORE_NAME = /^(\.env(\..*)?|\.npmrc|\.netrc|id_rsa.*|id_ed25519.*|credentials(\..*)?|secrets?\.(json|ya?ml|env|txt|toml)|.*secret-store.*)$/i;

function packedPaths() {
  const output = execSync("npm pack --dry-run --json", { cwd: packageRoot, encoding: "utf8" });
  const [{ files }] = JSON.parse(output);
  return files.map((entry) => entry.path);
}

test("packed tarball publishes exactly the seventeen linked guides under docs/", () => {
  const paths = packedPaths();
  const docsEntries = paths.filter((path) => path.startsWith("docs/")).sort();

  for (const doc of PUBLISHED_DOCS) {
    assert.ok(paths.includes(doc), `missing ${doc} in the packed package`);
  }
  assert.deepEqual(docsEntries, [...PUBLISHED_DOCS].sort(), "docs/ must contain only the seventeen published guides");
});

test("packed tarball excludes internal, private and secret-shaped paths", () => {
  const paths = packedPaths();
  const forbiddenTop = ["odd", "test", "tests", "integrations", ".claude-plugin", ".claude", "worktrees"];
  const offenders = paths.filter((path) => {
    const top = path.split("/")[0];
    const base = path.split("/").pop();
    return (
      forbiddenTop.includes(top) ||
      path.startsWith("odd/t4") ||
      /\.(log|key|pem)$/i.test(path) ||
      SECRET_STORE_NAME.test(base)
    );
  });

  assert.deepEqual(offenders, [], `forbidden paths in the packed package: ${offenders.join(", ")}`);
});

test("packed tarball excludes scripts/fixtures and test files", () => {
  const offenders = packedPaths().filter((path) => path.startsWith("scripts/fixtures") || path.startsWith("test/"));

  assert.deepEqual(offenders, [], `scripts/fixtures and test files must not ship: ${offenders.join(", ")}`);
});

test("every relative link in every published markdown file resolves to a published file", () => {
  const paths = packedPaths();
  const published = new Set(paths);
  const unresolved = [];

  for (const file of paths.filter((path) => path.endsWith(".md"))) {
    const text = readFileSync(join(packageRoot, file), "utf8").replace(/```[\s\S]*?```/g, "");
    const linkPattern = /\]\(([^)\s]+)\)|^\[[^\]]+\]:\s*(\S+)/gm;
    let match;
    while ((match = linkPattern.exec(text))) {
      const link = match[1] ?? match[2];
      if (/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(link)) continue;
      const target = normalize(join(dirname(file), link.split("#")[0]));
      if (!published.has(target)) unresolved.push(`${file} -> ${link}`);
    }
  }

  assert.deepEqual(unresolved, [], `unpublished relative link targets:\n${unresolved.join("\n")}`);
});

test("every declared dependency is imported by shipped code", () => {
  const { dependencies } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const sources = packedPaths()
    .filter((path) => /^(bin|src)\/.*\.(js|mjs|cjs)$/.test(path))
    .map((path) => readFileSync(join(packageRoot, path), "utf8"))
    .join("\n");
  const unused = Object.keys(dependencies).filter((name) => !sources.includes(`"${name}`) && !sources.includes(`'${name}`));

  assert.deepEqual(unused, [], `declared but never imported: ${unused.join(", ")}`);
});
