import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { listAdapters } from "./registry.js";

// Static context diagnosis. Reads a bounded set of files from disk, never runs a
// process, never writes, never contacts a network or a model. See docs/context-diagnosis.md.
export const CONTEXT_DIAGNOSIS_CAPS = Object.freeze({
  maxFiles: 20,
  maxFileBytes: 256 * 1024,
  maxMcpFiles: 6,
  maxMcpFileBytes: 2 * 1024 * 1024,
  minDuplicateBlockBytes: 200,
  largeFileBytes: 20 * 1024,
  manyMcpServers: 5
});

export const CONTEXT_DIAGNOSIS_NOTE =
  "Static estimate from files on disk. It does not know the real processed tokens nor the tools actually loaded.";

const IMPORT_PATTERN = /(?:^|\s)@((?:~\/|\.{1,2}\/|\/)?[A-Za-z0-9_.\-/]+\.(?:md|mdc|txt))(?=$|[\s.,;:)])/g;
const CREDENTIAL_PATH = /(^|\/)(\.ssh|\.aws|\.gnupg|\.config\/gh)(\/|$)|(^|\/)(\.netrc|\.npmrc)$|credential|secret|token|\.env|\.pem|\.key|id_rsa|auth\.json/i;
const DEFAULT_FS = { readFile, realpath, stat };

export async function diagnoseContext({ homeDir, workspaceRoot = null, caps = CONTEXT_DIAGNOSIS_CAPS, fs = {} } = {}) {
  const io = { ...DEFAULT_FS, ...fs };
  const canonicalHome = await canonical(io, homeDir);
  const canonicalWorkspace = workspaceRoot ? await canonical(io, workspaceRoot) : null;
  // Instruction files and imports are read only from the workspace and the host config directories.
  const instructionRoots = [
    canonicalWorkspace,
    ...listAdapters().map((adapter) => adapter.assets?.configFile).filter(Boolean)
      .map((file) => join(canonicalHome ?? homeDir, dirname(file)))
  ].filter(Boolean);
  const mcpRoots = [canonicalHome, canonicalWorkspace].filter(Boolean);
  const display = (path) => (homeDir && (path === homeDir || path.startsWith(`${homeDir}/`)) ? `~${path.slice(homeDir.length)}` : path);
  const unreadable = [];
  const files = [];
  const seen = new Set();

  const addFile = async (path, extra = {}) => {
    const shown = display(resolve(path));
    const real = await checkedPath(io, path, instructionRoots);
    if (real.absent) return null;
    if (real.skip) {
      unreadable.push({ path: shown, reason: `skipped: ${real.skip}` });
      return null;
    }
    const key = real.path;
    if (seen.has(key) || files.length >= caps.maxFiles) return null;
    const size = await statSize(io, key);
    if (size === null) return null;
    seen.add(key);
    const entry = { path: shown, bytes: size, ...extra };
    if (size > caps.maxFileBytes) {
      entry.skipped = "too-large";
      files.push(entry);
      return null;
    }
    const text = await readText(io, key);
    if (text === null) {
      unreadable.push({ path: entry.path, reason: "unreadable" });
      return null;
    }
    files.push(entry);
    return { entry, key, text };
  };

  const candidates = [
    ...listAdapters().map((adapter) => adapter.assets?.configFile).filter(Boolean).map((file) => join(homeDir, file)),
    ...(workspaceRoot ? [join(workspaceRoot, "AGENTS.md"), join(workspaceRoot, "CLAUDE.md")] : [])
  ];
  const texts = [];
  for (const path of candidates) {
    const loaded = await addFile(path);
    if (!loaded) continue;
    texts.push(loaded);
    if (!path.endsWith("CLAUDE.md")) continue;
    for (const importPath of findImports(loaded.text, dirname(resolve(path)), homeDir)) {
      const imported = await addFile(importPath, { importedFrom: loaded.entry.path });
      if (imported) texts.push(imported);
      else if (files.length < caps.maxFiles && !unreadable.some((item) => item.path === display(resolve(importPath))) && !files.some((file) => file.path === display(resolve(importPath)))) {
        unreadable.push({ path: display(resolve(importPath)), reason: "missing import" });
      }
    }
  }

  const duplications = findDuplications(texts, caps.minDuplicateBlockBytes);
  const mcpServers = await findMcpServers({ io, homeDir, workspaceRoot, caps, display, unreadable, mcpRoots });
  const diagnosis = {
    static: true,
    note: CONTEXT_DIAGNOSIS_NOTE,
    caps: { ...caps },
    files,
    duplications,
    mcpServers,
    unreadable
  };
  diagnosis.recommendations = recommend(diagnosis, caps);
  return diagnosis;
}

export function renderContextDiagnosis(diagnosis) {
  const lines = ["Context diagnosis (informational, never changes the doctor status)", `  ${diagnosis.note}`];
  const total = diagnosis.files.reduce((sum, file) => sum + file.bytes, 0);
  lines.push(`  Instruction files potentially loaded: ${diagnosis.files.length} (${total} bytes in total)`);
  for (const file of diagnosis.files) {
    const via = file.importedFrom ? ` (imported from ${file.importedFrom})` : "";
    const skipped = file.skipped ? ` [not read: ${file.skipped}]` : "";
    lines.push(`    ${file.path} — ${file.bytes} bytes${via}${skipped}`);
  }
  lines.push(`  Duplications: ${diagnosis.duplications.length}`);
  for (const dup of diagnosis.duplications) {
    lines.push(`    ${dup.blocks} block(s), ${dup.bytes} bytes in ${dup.files.join(", ")}`);
  }
  lines.push(`  MCP servers configured (name and scope only): ${diagnosis.mcpServers.length}`);
  for (const server of diagnosis.mcpServers) lines.push(`    ${server.name} (${server.scope}) — ${server.source}`);
  if (diagnosis.unreadable.length > 0) {
    lines.push(`  Absent or unreadable: ${diagnosis.unreadable.length}`);
    for (const item of diagnosis.unreadable) lines.push(`    ${item.path} — ${item.reason}`);
  }
  lines.push("  Recommendations:");
  for (const line of diagnosis.recommendations) lines.push(`    - ${line}`);
  return lines;
}

function recommend(diagnosis, caps) {
  const out = [];
  for (const file of diagnosis.files) {
    if (file.bytes > caps.largeFileBytes) {
      out.push(`${file.path} is ${file.bytes} bytes. Trim it or move rarely needed rules to content that loads on demand.`);
    }
  }
  for (const dup of diagnosis.duplications) {
    out.push(`${dup.bytes} bytes are duplicated in ${dup.files.join(" and ")}. Keep one copy and reference it from the other.`);
  }
  if (diagnosis.mcpServers.length >= caps.manyMcpServers) {
    out.push(`${diagnosis.mcpServers.length} MCP servers are configured. Each enabled server can add tool definitions to the session; disable those a project does not use.`);
  }
  if (diagnosis.unreadable.length > 0) {
    out.push("Fix or remove the absent or unreadable entries listed above, so the diagnosis and the host agree.");
  }
  if (out.length === 0) out.push("No findings.");
  return out;
}

function findImports(text, baseDir, homeDir) {
  const found = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const match of line.matchAll(IMPORT_PATTERN)) {
      const raw = match[1];
      const path = raw.startsWith("~/") ? join(homeDir, raw.slice(2)) : resolve(baseDir, raw);
      if (!CREDENTIAL_PATH.test(path) && !found.includes(path)) found.push(path);
    }
  }
  return found;
}

function findDuplications(texts, minBytes) {
  const byBlock = new Map();
  for (const { entry, text } of texts) {
    for (const block of text.split(/\n\s*\n/)) {
      const normalized = block.toLowerCase().replace(/\s+/g, " ").trim();
      const bytes = Buffer.byteLength(normalized);
      if (bytes < minBytes) continue;
      if (!byBlock.has(normalized)) byBlock.set(normalized, { bytes, files: new Set() });
      byBlock.get(normalized).files.add(entry.path);
    }
  }
  const groups = new Map();
  for (const { bytes, files } of byBlock.values()) {
    if (files.size < 2) continue;
    const list = [...files].sort();
    const key = list.join("\n");
    const group = groups.get(key) ?? { files: list, blocks: 0, bytes: 0 };
    group.blocks += 1;
    group.bytes += bytes;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.bytes - a.bytes);
}

async function findMcpServers({ io, homeDir, workspaceRoot, caps, display, unreadable, mcpRoots }) {
  const servers = [];
  const add = (name, scope, source) => {
    const clean = String(name).replace(/[^\x20-\x7e]/g, "").slice(0, 80);
    if (clean && !servers.some((s) => s.name === clean && s.scope === scope && s.source === source)) {
      servers.push({ name: clean, scope, source });
    }
  };
  const sources = [
    { path: join(homeDir, ".claude.json"), kind: "json-claude" },
    ...(workspaceRoot ? [{ path: join(workspaceRoot, ".mcp.json"), kind: "json-project" }] : []),
    { path: join(homeDir, ".cursor", "mcp.json"), kind: "json-user" },
    { path: join(homeDir, ".codex", "config.toml"), kind: "toml" }
  ].slice(0, caps.maxMcpFiles);

  for (const { path, kind } of sources) {
    const shown = display(path);
    const real = await checkedPath(io, path, mcpRoots);
    if (real.absent) continue;
    if (real.skip) {
      unreadable.push({ path: shown, reason: `skipped: ${real.skip}` });
      continue;
    }
    const size = await statSize(io, real.path);
    if (size === null) continue;
    if (size > caps.maxMcpFileBytes) {
      unreadable.push({ path: shown, reason: "too large to inspect" });
      continue;
    }
    const text = await readText(io, real.path);
    if (text === null) {
      unreadable.push({ path: shown, reason: "unreadable" });
      continue;
    }
    if (kind === "toml") {
      const names = tomlServerNames(text);
      if (names === null) unreadable.push({ path: shown, reason: "TOML not parsed with confidence" });
      else for (const name of names) add(name, "user", shown);
      continue;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      unreadable.push({ path: shown, reason: "malformed JSON" });
      continue;
    }
    // Only the keys of mcpServers are read. No server entry value is ever copied out.
    const names = (table) => (table && typeof table === "object" && !Array.isArray(table) ? Object.keys(table) : []);
    if (kind === "json-claude") {
      for (const name of names(data?.mcpServers)) add(name, "user", shown);
      for (const name of names(workspaceRoot ? data?.projects?.[workspaceRoot]?.mcpServers : null)) add(name, "local", shown);
    } else {
      for (const name of names(data?.mcpServers)) add(name, kind === "json-project" ? "project" : "user", shown);
    }
  }
  return servers;
}

async function canonical(io, path) {
  try {
    return await io.realpath(path);
  } catch {
    return null;
  }
}

// Resolves symlinks first, then applies the root and credential checks to the canonical path.
async function checkedPath(io, path, roots) {
  let real;
  try {
    real = await io.realpath(path);
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR" ? { absent: true } : { skip: "path cannot be resolved" };
  }
  for (const root of roots) {
    if (real === root || !real.startsWith(`${root}/`)) continue;
    if (CREDENTIAL_PATH.test(real.slice(root.length + 1))) return { skip: "resolves to a credential location" };
    return { path: real };
  }
  return { skip: "resolves outside the workspace and the host configuration directories" };
}

// Returns the server names of real [mcp_servers.NAME...] tables, or null when the file
// cannot be scanned with confidence. Text inside strings and comments is never a header.
function tomlServerNames(text) {
  const names = [];
  const n = text.length;
  let i = 0;
  let lineStart = true;
  let depth = 0;
  let seenHeader = false;
  const skipString = (from, quote) => {
    const multi = text.startsWith(quote.repeat(3), from);
    let j = from + (multi ? 3 : 1);
    while (j < n) {
      const c = text[j];
      if (quote === '"' && c === "\\") { j += 2; continue; }
      if (!multi && c === "\n") return -1;
      if (c === quote && (!multi || text.startsWith(quote.repeat(3), j))) {
        if (!multi) return j + 1;
        j += 3;
        while (j < n && text[j] === quote) j += 1;
        return j;
      }
      j += 1;
    }
    return -1;
  };
  const parseKeyPath = (from) => {
    const parts = [];
    let j = from;
    for (;;) {
      while (text[j] === " " || text[j] === "\t") j += 1;
      if (text[j] === '"' || text[j] === "'") {
        const end = text.indexOf(text[j], j + 1);
        const part = end < 0 ? "" : text.slice(j + 1, end);
        if (end < 0 || part.includes("\n") || part.includes("\\")) return null;
        parts.push(part);
        j = end + 1;
      } else {
        const match = /^[A-Za-z0-9_-]+/.exec(text.slice(j, j + 200));
        if (!match) return null;
        parts.push(match[0]);
        j += match[0].length;
      }
      while (text[j] === " " || text[j] === "\t") j += 1;
      if (text[j] !== ".") return { parts, next: j };
      j += 1;
    }
  };
  while (i < n) {
    if (lineStart) {
      while (text[i] === " " || text[i] === "\t") i += 1;
      lineStart = false;
      if (depth === 0 && text[i] === "[") {
        const array = text[i + 1] === "[";
        const parsed = parseKeyPath(i + (array ? 2 : 1));
        if (!parsed || text[parsed.next] !== "]" || (array && text[parsed.next + 1] !== "]")) return null;
        seenHeader = true;
        if (parsed.parts[0] === "mcp_servers") {
          if (parsed.parts.length === 1) return null;
          if (!array) names.push(parsed.parts[1]);
        }
        i = parsed.next + (array ? 2 : 1);
        continue;
      }
      if (depth === 0 && !seenHeader && /^"?mcp_servers"?\s*[.=]/.test(text.slice(i, i + 40))) return null;
    }
    const c = text[i];
    if (c === "\n") { lineStart = true; i += 1; continue; }
    if (c === "#") { while (i < n && text[i] !== "\n") i += 1; continue; }
    if (c === '"' || c === "'") {
      i = skipString(i, c);
      if (i < 0) return null;
      continue;
    }
    if (c === "[" || c === "{") depth += 1;
    if ((c === "]" || c === "}") && depth > 0) depth -= 1;
    i += 1;
  }
  return depth === 0 ? names : null;
}

async function statSize(io, path) {
  try {
    const info = await io.stat(path);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

async function readText(io, path) {
  try {
    return await io.readFile(path, "utf8");
  } catch {
    return null;
  }
}
