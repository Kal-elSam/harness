// Anthropic published-model source for the Claude catalog (slice 5).
//
// Reads two public documentation pages, located through the `llms.txt` page index by
// their page identity (link title, else path shape; never a fixed path), following a
// same-origin redirect only (no key, no inference):
//   models overview      id, alias, context window, max output, default effort, and effort
//                        levels only when the page has that row (the live page of
//                        2026-11-26 has none: no effort list is declared, never invented)
//   model deprecations   lifecycle state (active | legacy | deprecated | retired),
//                        retirement date, recommended replacement
//
// Network runs only on an explicit refresh (`refresh: true`). Every other read uses
// the last good result stored next to the Claude catalog snapshot, never fetches
// and never writes. A page whose tables no longer have the expected labels yields
// no entries and the reason `published_layout_changed`; a refresh that fails keeps
// the last good result, marked `cached`, with the reason.
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { assertNetworkAllowed } from "../../paths.js";
import { writeAtomicJson } from "../../runtime/write-atomic-json.js";
import { safeId, safeIso, safeText } from "../contract.js";
import { catalogProviderPaths } from "../store.js";

export const PUBLISHED_SOURCE = "anthropic-docs";
export const PUBLISHED_SCHEMA = "kairo.anthropic-docs/v1";
export const LLMS_INDEX_URL = "https://platform.claude.com/llms.txt";

export const PUBLISHED_REASON = Object.freeze({
  LAYOUT_CHANGED: "published_layout_changed",
  PAGE_UNINDEXED: "published_page_unindexed",
  FETCH_FAILED: "published_fetch_failed",
  NOT_REFRESHED: "published_not_refreshed"
});

export const LIFECYCLE_STATES = Object.freeze(["active", "legacy", "deprecated", "retired"]);
// Effort words a documentation cell may list; anything else is ignored, never guessed.
const EFFORT_WORDS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const CLAUDE_ID = /^claude-[a-z0-9-]+$/;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** Cell text without markdown decoration: links keep their text, code ticks, emphasis and html tags are dropped. */
function cleanCell(raw) {
  return String(raw ?? "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const labelOf = (cell) => cleanCell(cell).toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

function splitRow(line) {
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return body.split("|").map((cell) => cell.trim());
}

const isDivider = (cells) => cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s/g, "")));

/** Markdown tables with the nearest preceding heading: [{heading, header: string[], rows: string[][]}]. */
export function markdownTables(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const tables = [];
  let heading = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const title = line.match(/^#{1,6}\s+(.*)$/);
    if (title) { heading = cleanCell(title[1]); continue; }
    if (!line.trim().startsWith("|") || !lines[i + 1]?.trim().startsWith("|")) continue;
    const divider = splitRow(lines[i + 1]);
    if (!isDivider(divider)) continue;
    const header = splitRow(line);
    const rows = [];
    let j = i + 2;
    for (; j < lines.length && lines[j].trim().startsWith("|"); j++) rows.push(splitRow(lines[j]));
    tables.push({ heading, header, rows });
    i = j - 1;
  }
  return tables;
}

const ID_LABELS = new Set(["claude api id", "claude api model name", "api model name", "model id"]);
const FIELD_LABELS = Object.freeze({
  alias: ["claude api alias", "api alias", "alias"],
  contextWindow: ["context window"],
  maxOutput: ["max output", "max output tokens"],
  efforts: ["effort levels", "supported effort levels", "reasoning effort", "effort"],
  defaultEffort: ["default effort", "default effort level"]
});

/** One record per model: label -> raw cell. Accepts a feature-per-row table (models are columns) or a model-per-row table. */
function tableRecords(table) {
  const headerLabels = table.header.map(labelOf);
  const idColumn = headerLabels.findIndex((label) => ID_LABELS.has(label));
  if (idColumn >= 0) {
    return table.rows.map((row) => ({
      displayName: null,
      cells: Object.fromEntries(headerLabels.map((label, index) => [label, row[index] ?? ""]))
    }));
  }
  const idRow = table.rows.find((row) => ID_LABELS.has(labelOf(row[0])));
  if (!idRow) return [];
  const records = [];
  for (let column = 1; column < table.header.length; column++) {
    const cells = {};
    for (const row of table.rows) cells[labelOf(row[0])] = row[column] ?? "";
    records.push({ displayName: safeText(cleanCell(table.header[column]), 120), cells });
  }
  return records;
}

const pick = (cells, labels) => { for (const label of labels) if (label in cells) return cells[label]; return null; };

/** First id-shaped token of a cell, or null. */
function claudeIdIn(raw) {
  for (const token of cleanCell(raw).toLowerCase().split(/[\s,;/]+/)) {
    const id = safeId(token);
    if (id && CLAUDE_ID.test(id)) return id;
  }
  return null;
}

/** "1M tokens" -> 1000000, "200K tokens" -> 200000, "64,000 tokens" -> 64000; the first figure of the cell. */
export function tokenCount(raw) {
  const match = cleanCell(raw).match(/(\d+(?:[.,]\d+)*)\s*([kKmM])?\b/);
  if (!match) return null;
  const scale = { k: 1_000, m: 1_000_000 }[match[2]?.toLowerCase()] ?? 1;
  const number = match[2] ? Number(match[1].replace(/,/g, "")) : Number(match[1].replace(/[.,]/g, ""));
  const value = Math.round(number * scale);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function effortList(raw) {
  const words = cleanCell(raw).toLowerCase().split(/[\s,;/]+|\band\b/).map((word) => word.trim()).filter(Boolean);
  const efforts = [...new Set(words.filter((word) => EFFORT_WORDS.has(word)))];
  return efforts.length ? efforts : null;
}

const effortWord = (raw) => { const word = cleanCell(raw).toLowerCase().split(/\s+/)[0]; return EFFORT_WORDS.has(word) ? word : null; };

/**
 * "January 15, 2027" or "2027-01-15" -> "2027-01-15"; anything else (N/A, TBD) -> null. A floor such as
 * "Not sooner than November 9, 2027" (the live status table's value for active models) is a commitment, not a
 * retirement date, so it reads null.
 */
export function publishedDate(raw) {
  const text = cleanCell(raw).toLowerCase();
  if (/^not sooner than\b/.test(text)) return null;
  const iso = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const named = text.match(/\b([a-z]+)\s+(\d{1,2}),?\s+(\d{4})\b/);
  const month = named ? MONTHS.indexOf(named[1]) : -1;
  if (month < 0) return null;
  return `${named[3]}-${String(month + 1).padStart(2, "0")}-${named[2].padStart(2, "0")}`;
}

function lifecycleWord(raw) {
  const word = cleanCell(raw).toLowerCase().split(/\s+/)[0];
  return LIFECYCLE_STATES.includes(word) ? word : null;
}

/** Overview entries, or null when no table carries the expected id label (layout changed). */
function parseOverview(text) {
  const byId = new Map();
  let recognized = false;
  for (const table of markdownTables(text)) {
    const records = tableRecords(table);
    if (!records.length) continue;
    recognized = true;
    const legacyTable = /legacy/i.test(table.heading);
    for (const { displayName, cells } of records) {
      const id = claudeIdIn(pick(cells, [...ID_LABELS]));
      if (!id || byId.has(id)) continue;
      const alias = claudeIdIn(pick(cells, FIELD_LABELS.alias));
      byId.set(id, {
        id,
        displayName,
        alias: alias && alias !== id ? alias : null,
        contextWindow: tokenCount(pick(cells, FIELD_LABELS.contextWindow)),
        maxOutput: tokenCount(pick(cells, FIELD_LABELS.maxOutput)),
        efforts: effortList(pick(cells, FIELD_LABELS.efforts)),
        defaultEffort: effortWord(pick(cells, FIELD_LABELS.defaultEffort)),
        lifecycleState: legacyTable ? "legacy" : "active",
        retirementDate: null,
        replacement: null
      });
    }
  }
  return recognized ? [...byId.values()] : null;
}

/** Lifecycle records by id, or null when neither the status table nor a replacement table is present. */
function parseDeprecations(text) {
  const byId = new Map();
  const record = (id) => {
    if (!byId.has(id)) byId.set(id, { id, lifecycleState: null, retirementDate: null, replacement: null });
    return byId.get(id);
  };
  let recognized = false;
  for (const table of markdownTables(text)) {
    const labels = table.header.map(labelOf);
    const idAt = labels.findIndex((label) => label === "api model name" || label === "deprecated model");
    if (idAt < 0) continue;
    const stateAt = labels.indexOf("current state");
    const replacementAt = labels.findIndex((label) => label.includes("replacement"));
    const retirementAt = labels.findIndex((label) => label.includes("retirement date"));
    if (stateAt < 0 && replacementAt < 0) continue;
    recognized = true;
    for (const row of table.rows) {
      const id = claudeIdIn(row[idAt]);
      if (!id) continue;
      const entry = record(id);
      if (stateAt >= 0) entry.lifecycleState = lifecycleWord(row[stateAt]) ?? entry.lifecycleState;
      if (retirementAt >= 0) entry.retirementDate = publishedDate(row[retirementAt]) ?? entry.retirementDate;
      if (replacementAt >= 0) entry.replacement = claudeIdIn(row[replacementAt]) ?? entry.replacement;
      // A replacement table is a deprecation announcement: without a status row the model is at least deprecated.
      if (stateAt < 0 && !entry.lifecycleState) entry.lifecycleState = "deprecated";
    }
  }
  return recognized ? byId : null;
}

/**
 * Pure parser of the two pages. Every overview id gets its lifecycle from the
 * deprecations page when it is listed there; `lifecycle` holds every id of the
 * deprecations page (also ids the overview no longer lists).
 * @returns {{status: "parsed", entries: Array, lifecycle: Array, reason: null} | {status: "layout_changed", entries: [], lifecycle: [], reason: string, page: string}}
 */
export function parseAnthropicDocs({ overview, deprecations } = {}) {
  const changed = (page) => ({ status: "layout_changed", entries: [], lifecycle: [], reason: PUBLISHED_REASON.LAYOUT_CHANGED, page });
  const entries = parseOverview(overview);
  if (!entries || !entries.length) return changed("overview");
  const lifecycle = parseDeprecations(deprecations);
  if (!lifecycle) return changed("deprecations");
  for (const entry of entries) {
    const known = lifecycle.get(entry.id);
    if (!known) continue;
    entry.lifecycleState = known.lifecycleState ?? entry.lifecycleState;
    entry.retirementDate = known.retirementDate;
    entry.replacement = known.replacement;
  }
  return { status: "parsed", entries, lifecycle: [...lifecycle.values()].sort((a, b) => a.id.localeCompare(b.id)), reason: null };
}

// Page identity in the index: the link title first, then the path shape. The pages move (the overview went from
// /docs/en/about-claude/models/overview.md to /docs/en/models/overview.md), so no fixed path is required. The path shape
// needs `models/overview.md` right after the language or a section, so a per-model page (`models/opus-5-5/overview.md`)
// or another overview (`release-notes/system-prompts/overview.md`) never matches.
const PAGE_IDENTITY = Object.freeze({
  overview: { title: "models overview", path: /^\/docs\/[a-z]{2}(?:-[a-z]{2})?\/(?:[a-z-]+\/)?models\/overview\.md$/ },
  deprecations: { title: "model deprecations", path: /^\/docs\/[a-z]{2}(?:-[a-z]{2})?\/(?:[a-z-]+\/)?model-deprecations\.md$/ }
});

/**
 * Page URLs from the `llms.txt` index, restricted to the index's own origin. A page is found by its link title
 * ("Models overview", "Model deprecations"), else by its path shape when exactly one distinct URL has it; two different
 * untitled matches are ambiguous and give null (the caller reports the page as unindexed).
 */
export function parseLlmsIndex(text, indexUrl = LLMS_INDEX_URL) {
  const origin = new URL(indexUrl).origin;
  const byTitle = { overview: null, deprecations: null };
  const byPath = { overview: new Set(), deprecations: new Set() };
  for (const match of String(text ?? "").matchAll(/(?:\[([^\]]*)\]\()?(https?:\/\/[^\s)\]>"']+)/g)) {
    let url;
    try { url = new URL(match[2]); } catch { continue; }
    if (url.origin !== origin) continue;
    const title = cleanCell(match[1] ?? "").toLowerCase();
    for (const [page, identity] of Object.entries(PAGE_IDENTITY)) {
      if (title === identity.title) byTitle[page] ??= url.href;
      if (identity.path.test(url.pathname)) byPath[page].add(url.href);
    }
  }
  const pick = (page) => byTitle[page] ?? (byPath[page].size === 1 ? [...byPath[page]][0] : null);
  return { overview: pick("overview"), deprecations: pick("deprecations") };
}

export function publishedDocsPath(homeDir) {
  return join(catalogProviderPaths(homeDir, "claude").dir, "published-docs.json");
}

function sanitizeEntry(raw) {
  const id = safeId(raw?.id);
  if (!id || !CLAUDE_ID.test(id)) return null;
  const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
  const efforts = Array.isArray(raw.efforts) ? raw.efforts.filter((word) => EFFORT_WORDS.has(word)) : [];
  return {
    id,
    displayName: safeText(raw.displayName, 120),
    alias: safeId(raw.alias),
    contextWindow: count(raw.contextWindow),
    maxOutput: count(raw.maxOutput),
    efforts: efforts.length ? efforts : null,
    defaultEffort: EFFORT_WORDS.has(raw.defaultEffort) ? raw.defaultEffort : null,
    lifecycleState: LIFECYCLE_STATES.includes(raw.lifecycleState) ? raw.lifecycleState : null,
    retirementDate: typeof raw.retirementDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.retirementDate) ? raw.retirementDate : null,
    replacement: safeId(raw.replacement)
  };
}

async function readStored(homeDir) {
  if (!homeDir) return null;
  try {
    const raw = JSON.parse(await readFile(publishedDocsPath(homeDir), "utf8"));
    if (raw?.schema !== PUBLISHED_SCHEMA || !safeIso(raw.fetchedAt) || !Array.isArray(raw.entries)) return null;
    const entries = raw.entries.map(sanitizeEntry).filter(Boolean);
    const lifecycle = (Array.isArray(raw.lifecycle) ? raw.lifecycle : []).map(sanitizeEntry).filter(Boolean)
      .map(({ id, lifecycleState, retirementDate, replacement }) => ({ id, lifecycleState, retirementDate, replacement }));
    return entries.length ? { fetchedAt: raw.fetchedAt, entries, lifecycle } : null;
  } catch {
    return null;
  }
}

const result = (status, stored, reason) => ({
  status, source: PUBLISHED_SOURCE, fetchedAt: stored?.fetchedAt ?? null,
  entries: stored?.entries ?? [], lifecycle: stored?.lifecycle ?? [], reason
});

/**
 * @param {object} [options]
 * @param {string} [options.homeDir] harness home; without it nothing is read or stored
 * @param {boolean} [options.refresh] true only for an explicit refresh: the only path that fetches and writes
 * @param {Function} [options.fetchImpl] injected fetch (default: the global fetch, refused under test isolation)
 * @param {() => number} [options.now]
 * @returns {Promise<{status: "live"|"cached"|"unavailable", source: string, fetchedAt: string|null, entries: Array, lifecycle: Array, reason: string|null}>}
 */
export async function readAnthropicDocs({ homeDir, refresh = false, fetchImpl, now = Date.now, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const stored = await readStored(homeDir);
  const fallback = (reason) => result(stored ? "cached" : "unavailable", stored, reason);
  if (!refresh) return stored ? result("cached", stored, null) : fallback(PUBLISHED_REASON.NOT_REFRESHED);
  const fetcher = fetchImpl ?? ((url, init) => { assertNetworkAllowed(url); return globalThis.fetch(url, init); });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const origin = new URL(LLMS_INDEX_URL).origin;
  // Redirects are followed here, not by the transport: only to the index's own origin, at most MAX_REDIRECTS hops.
  const get = async (url) => {
    let target = url;
    let response;
    for (let hop = 0; ; hop++) {
      response = await fetcher(target, { signal: controller.signal, redirect: "manual", headers: { accept: "text/markdown, text/plain" } });
      const status = response?.status;
      if (!(status >= 300 && status < 400)) break;
      const location = response?.headers?.get?.("location");
      if (!location || hop >= MAX_REDIRECTS) throw new Error(`redirect ${status} not followed`);
      const next = new URL(location, target);
      if (next.origin !== origin) throw new Error("redirect to another origin refused");
      target = next.href;
    }
    if (!response?.ok) throw new Error(`status ${response?.status}`);
    const text = await response.text();
    if (typeof text !== "string" || Buffer.byteLength(text) > MAX_PAGE_BYTES) throw new Error("page too large");
    return text;
  };
  let parsed;
  try {
    const pages = parseLlmsIndex(await get(LLMS_INDEX_URL));
    if (!pages.overview || !pages.deprecations) return fallback(PUBLISHED_REASON.PAGE_UNINDEXED);
    const [overview, deprecations] = await Promise.all([get(pages.overview), get(pages.deprecations)]);
    parsed = parseAnthropicDocs({ overview, deprecations });
  } catch {
    return fallback(PUBLISHED_REASON.FETCH_FAILED);
  } finally {
    clearTimeout(timer);
  }
  if (parsed.status !== "parsed") return fallback(parsed.reason);
  const fresh = { fetchedAt: new Date(now()).toISOString(), entries: parsed.entries.map(sanitizeEntry).filter(Boolean), lifecycle: parsed.lifecycle };
  if (homeDir) {
    try {
      await mkdir(catalogProviderPaths(homeDir, "claude").dir, { recursive: true });
      await writeAtomicJson(publishedDocsPath(homeDir), { schema: PUBLISHED_SCHEMA, ...fresh });
    } catch { /* the result is still returned; the next refresh retries the write */ }
  }
  return result("live", fresh, null);
}
