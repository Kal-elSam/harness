#!/usr/bin/env node
// Packs one managed Kairo distribution candidate (Runtime Convergence S1, S6): the CLI and Core, the Claude router plugin,
// the Codex hooks and adapters and the managed profiles of ONE commit, as a reproducible archive, plus a detached integrity
// receipt written next to it. Nothing is installed and no host configuration is read or changed.
//
// - Bytes come from the git objects of the packed commit, never from the working tree, so the receipt's source commit
//   identifies exactly what was shipped. The file set reuses the npm package definition (package.json "files") plus the
//   router plugin without its tests.
// - Reproducible: sorted entries, fixed mtime, uid/gid 0, no owner names, no host paths, no gzip time or OS byte
//   (createReproducibleTarGz). Two packs of the same commit are byte-identical.
// - The archive carries its identity (kairo-managed.json at the root and next to the plugin) but never its own digest;
//   the digest lives only in the detached receipt, so there is no circular dependency.
//
// Usage: node scripts/pack-managed-distribution.mjs --out DIR [--ref REV] [--repo DIR]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createReproducibleTarGz } from "../src/global/component-distribution.js";
import {
  MANAGED_COMPATIBILITY, MANAGED_IDENTITY_FILE as IDENTITY_FILE, MANAGED_IDENTITY_SCHEMA as IDENTITY_SCHEMA, MANAGED_MARKETPLACE
} from "../src/global/runtime/managed-runtime.js";

export { MANAGED_COMPATIBILITY };
export const RECEIPT_SCHEMA = "kairo.managed-receipt/v1";
export const ARCHIVE_ROOT = "kairo-runtime";
export const PLUGIN_DIR = "integrations/claude-code/kairo-router";
const PROFILE_ROOTS = ["global-template", "repo-template", "prompts"];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function git(repoRoot, args, { input, binary = false } = {}) {
  const result = spawnSync("git", args, { cwd: repoRoot, input, ...(binary ? {} : { encoding: "utf8" }), maxBuffer: 512 * 1024 * 1024 });
  if (result.error) throw new Error(`git ${args[0]} failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${String(result.stderr).trim()}`);
  return result.stdout;
}

/** The blobs of one commit: path, mode and object id; symbolic links and submodules are not shipped. */
function commitTree(repoRoot, commit) {
  return git(repoRoot, ["ls-tree", "-r", "-z", "--full-tree", commit]).split("\0").filter(Boolean).map((line) => {
    const [meta, path] = line.split("\t");
    const [mode, type, oid] = meta.split(" ");
    return { mode, type, oid, path };
  }).filter((entry) => entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755"));
}

function readBlobs(repoRoot, oids) {
  const output = git(repoRoot, ["cat-file", "--batch"], { input: `${oids.join("\n")}\n`, binary: true });
  const blobs = new Map();
  let offset = 0;
  while (offset < output.length) {
    const newline = output.indexOf(0x0a, offset);
    const [oid, , size] = output.subarray(offset, newline).toString("latin1").split(" ");
    const start = newline + 1;
    const end = start + Number(size);
    blobs.set(oid, output.subarray(start, end));
    offset = end + 1;
  }
  return blobs;
}

/** package.json "files" semantics for plain paths and "!" exclusions (the forms this package uses). */
function selectedByFiles(path, files) {
  const under = (entry) => path === entry || path.startsWith(`${entry}/`);
  const included = path === "package.json" || files.some((entry) => !entry.startsWith("!") && under(entry));
  return included && !files.some((entry) => entry.startsWith("!") && under(entry.slice(1)));
}

const shippedPluginFile = (path) => path.startsWith(`${PLUGIN_DIR}/`) && !/\.test\.[cm]?[jt]s$/.test(path);

/**
 * Packs the managed distribution of `ref` into `outDir`. Returns the archive and receipt paths and the parsed receipt.
 * Only `outDir` is written.
 */
export async function packManagedDistribution({ repoRoot, ref = "HEAD", outDir }) {
  if (!outDir) throw new Error("Missing --out DIR.");
  const root = resolve(repoRoot);
  const sourceCommit = git(root, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  const tree = commitTree(root, sourceCommit);
  const blobs = readBlobs(root, [...new Set(tree.map((entry) => entry.oid))]);
  const blobAt = (path) => {
    const entry = tree.find((candidate) => candidate.path === path);
    if (!entry) throw new Error(`${path} is missing at ${sourceCommit}.`);
    return blobs.get(entry.oid);
  };
  const packageJson = JSON.parse(blobAt("package.json").toString("utf8"));
  const plugin = JSON.parse(blobAt(`${PLUGIN_DIR}/.claude-plugin/plugin.json`).toString("utf8"));
  const files = Array.isArray(packageJson.files) ? packageJson.files : [];
  const identity = {
    schema: IDENTITY_SCHEMA,
    compatibility: MANAGED_COMPATIBILITY,
    packageName: packageJson.name,
    packageVersion: packageJson.version,
    pluginName: plugin.name,
    pluginVersion: plugin.version,
    sourceCommit
  };
  const identityBytes = Buffer.from(`${JSON.stringify(identity, null, 2)}\n`);
  const entries = tree
    .filter((entry) => selectedByFiles(entry.path, files) || shippedPluginFile(entry.path))
    .map((entry) => ({ path: entry.path, content: blobs.get(entry.oid), executable: entry.mode === "100755" }));
  // The runtime root is the separate kairo-managed marketplace: the plugin is installed from these verified bytes.
  const marketplace = {
    name: MANAGED_MARKETPLACE,
    owner: { name: "Kal-elSam" },
    plugins: [{ name: plugin.name, source: `./${PLUGIN_DIR}`, description: "Kairo router bound to this managed runtime." }],
    description: `Kairo managed runtime ${packageJson.version} (${sourceCommit.slice(0, 12)}).`
  };
  entries.push({ path: IDENTITY_FILE, content: identityBytes }, { path: `${PLUGIN_DIR}/${IDENTITY_FILE}`, content: identityBytes },
    { path: ".claude-plugin/marketplace.json", content: Buffer.from(`${JSON.stringify(marketplace, null, 2)}\n`) });
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const archive = createReproducibleTarGz(entries.map((entry) => ({ ...entry, path: `${ARCHIVE_ROOT}/${entry.path}` })));
  const baseName = `kairo-managed-${packageJson.version}-${sourceCommit.slice(0, 12)}`;
  const archiveFile = `${baseName}.tar.gz`;
  const paths = entries.map((entry) => entry.path);
  const receipt = {
    schema: RECEIPT_SCHEMA,
    compatibility: MANAGED_COMPATIBILITY,
    sourceCommit,
    packageName: packageJson.name,
    packageVersion: packageJson.version,
    root: ARCHIVE_ROOT,
    cli: { entry: "bin/kairo.js", version: packageJson.version },
    plugin: { name: plugin.name, version: plugin.version, root: PLUGIN_DIR },
    hooks: { codex: paths.filter((path) => /^src\/global\/hosts\/codex-[a-z-]+\.js$/.test(path)) },
    adapters: paths.filter((path) => path.startsWith("src/global/adapters/")),
    profiles: PROFILE_ROOTS.filter((profile) => paths.some((path) => path.startsWith(`${profile}/`))),
    archive: { file: archiveFile, sha256: sha256(archive), bytes: archive.length },
    files: entries.map((entry) => ({ path: entry.path, sha256: sha256(entry.content), bytes: entry.content.length, ...(entry.executable ? { executable: true } : {}) }))
  };
  const outputDir = resolve(outDir);
  await mkdir(outputDir, { recursive: true });
  const archivePath = join(outputDir, archiveFile);
  const receiptPath = join(outputDir, `${baseName}.receipt.json`);
  await writeFile(archivePath, archive);
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return { archivePath, receiptPath, receipt };
}

function option(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${name}.`);
  return value;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const argv = process.argv.slice(2);
    const repoRoot = option(argv, "--repo") ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const result = await packManagedDistribution({ repoRoot, ref: option(argv, "--ref") ?? "HEAD", outDir: option(argv, "--out") });
    const { readFile } = await import("node:fs/promises");
    process.stdout.write(`${JSON.stringify({
      archive: result.archivePath,
      receipt: result.receiptPath,
      sourceCommit: result.receipt.sourceCommit,
      archiveSha256: result.receipt.archive.sha256,
      receiptSha256: sha256(await readFile(result.receiptPath))
    }, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`pack-managed-distribution: ${error.message}\n`);
    process.exitCode = 1;
  }
}
