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
// - Self-contained: the production dependency closure that the commit's pnpm-lock.yaml resolves is vendored under
//   node_modules/ as real files (pnpm symlinks dereferenced, one flat directory per package, no .bin links, no nested
//   node_modules, no development dependencies), read from an installed node_modules (default REPO/node_modules). Each
//   package is found where pnpm installed it (direct dependencies at the top level, transitive ones beside their dependent
//   in the virtual store), never through hoisting. The pack fails when a package is missing or an installed version differs
//   from the lockfile, so the packed commit's lockfile must be the one the node_modules was installed from. Nothing is
//   installed and nothing is fetched.
//
// Usage: node scripts/pack-managed-distribution.mjs --out DIR [--ref REV] [--repo DIR] [--node-modules DIR]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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

const unquote = (value) => value.trim().replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1");
// pnpm v9 keys and versions may carry a peer suffix, for example 1.2.3(react@18.0.0); the package version is before it.
const withoutPeers = (value) => value.replace(/\(.*$/, "");
const splitKey = (key) => { const at = key.lastIndexOf("@"); return { name: key.slice(0, at), version: key.slice(at + 1) }; };

/**
 * The production part of a pnpm v9 lockfile: the root importer's dependencies and optionalDependencies (resolved versions,
 * never devDependencies) and, per package, the dependencies its snapshot resolves. Only the YAML shapes pnpm writes are read.
 */
export function parsePnpmLockfile(text) {
  if (!/^lockfileVersion: '?9\./m.test(text)) throw new Error("pnpm-lock.yaml is not a lockfileVersion 9 file.");
  const direct = new Map();
  const snapshots = new Map();
  let section = null, importer = null, group = null, dependency = null, snapshot = null;
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    const colon = body.indexOf(": ");
    const key = unquote(body.endsWith(":") ? body.slice(0, -1) : colon === -1 ? body : body.slice(0, colon));
    const value = body.endsWith(":") ? null : colon === -1 ? null : unquote(body.slice(colon + 2));
    if (indent === 0) { section = key; importer = group = dependency = snapshot = null; continue; }
    if (section === "importers") {
      if (indent === 2) { importer = key; group = dependency = null; }
      else if (indent === 4) { group = key; dependency = null; }
      else if (importer === "." && ["dependencies", "optionalDependencies"].includes(group)) {
        if (indent === 6) dependency = key;
        else if (indent === 8 && key === "version" && dependency) {
          if (/^(link|file|workspace):/.test(value)) throw new Error(`${dependency} resolves to ${value}; only registry packages can be vendored.`);
          direct.set(dependency, withoutPeers(value));
        }
      }
    } else if (section === "snapshots") {
      if (indent === 2) {
        const { name, version } = splitKey(withoutPeers(key));
        snapshot = `${name}@${version}`;
        if (!snapshots.has(snapshot)) snapshots.set(snapshot, new Map());
        group = null;
      } else if (indent === 4) group = key;
      else if (indent === 6 && snapshot && ["dependencies", "optionalDependencies"].includes(group)) snapshots.get(snapshot).set(key, withoutPeers(value));
    }
  }
  return { direct, snapshots };
}

const isInside = (root, path) => { const rel = relative(root, path); return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)); };

const realInside = (storeRoot, candidate) => {
  let real;
  try { real = realpathSync(candidate); } catch { return null; }
  return isInside(storeRoot, real) ? real : null;
};

/**
 * Where `name` is installed: a direct dependency (fromDir null) directly under the node_modules root; a transitive one by
 * Node's lookup from its dependent's real directory, never above the node_modules root and never resolving outside it.
 */
function locatePackage(name, fromDir, storeRoot) {
  if (fromDir === null) return realInside(storeRoot, join(storeRoot, name));
  for (let dir = fromDir; isInside(storeRoot, dir); dir = dirname(dir)) {
    const real = realInside(storeRoot, join(dir, "node_modules", name));
    if (real) return real;
  }
  return realInside(storeRoot, join(storeRoot, name));
}

/** Regular files of one package directory, sorted; nested node_modules (and their .bin links) are dependencies, not files. */
function packageFiles(packageDir, base = packageDir) {
  const files = [];
  for (const name of readdirSync(packageDir).sort()) {
    const path = join(packageDir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) { if (name !== "node_modules") files.push(...packageFiles(path, base)); continue; }
    if (!stat.isFile()) throw new Error(`${relative(base, path)} in ${base} is not a regular file; only regular files are vendored.`);
    files.push({ path: relative(base, path).split(sep).join("/"), content: readFileSync(path), executable: (stat.mode & 0o111) !== 0 });
  }
  return files;
}

/**
 * The production dependency closure of `lockfileText`, read from the installed `nodeModulesDir` as real files.
 * Fails when a package is missing, when two versions of one package would need to coexist, or when an installed version
 * differs from the lockfile. Returns the archive entries and the vendored package list (sorted by name).
 */
export function vendorProductionDependencies({ lockfileText, nodeModulesDir }) {
  const { direct, snapshots } = parsePnpmLockfile(lockfileText);
  if (!direct.size) return { entries: [], dependencies: [] };
  let storeRoot;
  try { storeRoot = realpathSync(nodeModulesDir); } catch { throw new Error(`No installed node_modules at ${nodeModulesDir}; install the locked dependencies first.`); }
  const versions = new Map();
  const queue = [...direct].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, version]) => ({ name, version, from: null }));
  const located = new Map();
  while (queue.length) {
    const { name, version, from } = queue.shift();
    if (versions.has(name)) {
      if (versions.get(name) !== version) throw new Error(`${name} resolves to ${versions.get(name)} and ${version}; a flat vendored node_modules holds one version per package.`);
      continue;
    }
    const dir = locatePackage(name, from, storeRoot);
    if (!dir) throw new Error(`${name}@${version} from the lockfile is not installed under ${nodeModulesDir}.`);
    let manifest;
    try { manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")); } catch { throw new Error(`${name} has no readable package.json.`); }
    if (manifest.name !== name || manifest.version !== version) {
      throw new Error(`Installed ${name}@${manifest.version} differs from the lockfile version ${version}; reinstall from the lockfile before packing.`);
    }
    versions.set(name, version);
    located.set(name, { dir, manifest });
    const children = snapshots.get(`${name}@${version}`);
    if (!children) throw new Error(`${name}@${version} has no snapshot in pnpm-lock.yaml.`);
    for (const [child, childVersion] of [...children].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) queue.push({ name: child, version: childVersion, from: dir });
  }
  const storeBytes = Buffer.from(storeRoot);
  const entries = [];
  const dependencies = [];
  for (const name of [...located.keys()].sort()) {
    const { dir, manifest } = located.get(name);
    for (const file of packageFiles(dir)) {
      if (file.content.includes(storeBytes)) throw new Error(`node_modules/${name}/${file.path} holds the host path ${storeRoot}.`);
      entries.push({ ...file, path: `node_modules/${name}/${file.path}` });
    }
    const license = typeof manifest.license === "string" ? manifest.license : typeof manifest.license?.type === "string" ? manifest.license.type : null;
    dependencies.push({ name, version: manifest.version, license });
  }
  return { entries, dependencies };
}

/**
 * Packs the managed distribution of `ref` into `outDir`. Returns the archive and receipt paths and the parsed receipt.
 * Only `outDir` is written.
 */
export async function packManagedDistribution({ repoRoot, ref = "HEAD", outDir, nodeModulesDir }) {
  if (!outDir) throw new Error("Missing --out DIR.");
  const root = resolve(repoRoot);
  const modulesDir = resolve(nodeModulesDir ?? join(root, "node_modules"));
  const sourceCommit = git(root, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  const tree = commitTree(root, sourceCommit);
  const blobs = readBlobs(root, [...new Set(tree.map((entry) => entry.oid))]);
  const blobAt = (path) => {
    const entry = tree.find((candidate) => candidate.path === path);
    if (!entry) throw new Error(`${path} is missing at ${sourceCommit}.`);
    return blobs.get(entry.oid);
  };
  const packageJson = JSON.parse(blobAt("package.json").toString("utf8"));
  const declared = Object.keys({ ...packageJson.dependencies, ...packageJson.optionalDependencies });
  // Dependencies are read from one installed node_modules, so the packed commit's lockfile must be the one that tree was
  // installed from. A ref whose lockfile differs (an older commit, a merge parent) is refused, never packed from the wrong tree.
  let vendored = { entries: [], dependencies: [] };
  if (declared.length) {
    try {
      vendored = vendorProductionDependencies({ lockfileText: blobAt("pnpm-lock.yaml").toString("utf8"), nodeModulesDir: modulesDir });
    } catch (error) {
      error.message = `${error.message} The installed node_modules was not built from the lockfile of commit ${sourceCommit.slice(0, 12)}; install that commit's lockfile before packing it.`;
      throw error;
    }
  }
  const missing = declared.filter((name) => !vendored.dependencies.some((entry) => entry.name === name));
  if (missing.length) throw new Error(`pnpm-lock.yaml does not resolve ${missing.join(", ")} declared in package.json.`);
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
  entries.push(...vendored.entries);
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
    dependencies: vendored.dependencies,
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
    const result = await packManagedDistribution({ repoRoot, ref: option(argv, "--ref") ?? "HEAD", outDir: option(argv, "--out"), nodeModulesDir: option(argv, "--node-modules") });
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
