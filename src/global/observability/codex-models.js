import { spawn as defaultSpawn } from "node:child_process";
import { createProviderSpawn } from "../runtime/provider-env.js";

// Real per-account model catalog via Codex's app-server JSON-RPC protocol
// (`model/list`, confirmed present in `codex app-server generate-json-schema`
// output and verified live) — never the static, possibly-stale documented
// list. Same fail-closed shape as codex-usage.js: any error yields
// `unknown`, never a fabricated model.
const DEFAULT_TIMEOUT_MS = 2500;
const SOURCE = "codex app-server model/list";

function unknown(error = null) {
  return { status: "unknown", source: SOURCE, models: [], error: error ? String(error) : null };
}

function writeRequest(child, id, method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
}

const EFFORT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
// Bounds the cursor loop: a real account catalog is a handful of pages.
const MAX_PAGES = 20;

const effortName = (value) => (typeof value === "string" && EFFORT_NAME.test(value.trim().toLowerCase()) ? value.trim().toLowerCase() : null);

/** Effort names from `supportedReasoningEfforts`: plain strings or `{reasoningEffort}` objects. Null when none is usable. */
function supportedEffortsOf(raw) {
  if (!Array.isArray(raw)) return null;
  const names = [...new Set(raw.map((item) => effortName(typeof item === "string" ? item : item?.reasoningEffort)).filter(Boolean))];
  return names.length ? names : null;
}

/** Successor id from `upgrade`: a string, or an object naming the model. */
function upgradeOf(raw) {
  const id = typeof raw === "string" ? raw : raw && typeof raw === "object" ? (raw.model ?? raw.id) : null;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

function contextWindowOf(entry) {
  const value = entry.contextWindow ?? entry.context_window;
  return Number.isInteger(value) && value > 0 ? value : null;
}

// Slice 4: the wider fields are kept only when the row carries them, so a row
// without them reads exactly as before and older readers of the last-good cache
// (which stores these rows as they are) ignore the extra keys.
function normalizeModel(entry) {
  const model = {
    id: entry.id,
    displayName: entry.displayName ?? entry.id,
    isDefault: entry.isDefault === true,
    hidden: entry.hidden === true
  };
  const upgrade = upgradeOf(entry.upgrade);
  if (upgrade) model.upgrade = upgrade;
  const efforts = supportedEffortsOf(entry.supportedReasoningEfforts);
  if (efforts) model.supportedReasoningEfforts = efforts;
  const defaultEffort = effortName(entry.defaultReasoningEffort);
  if (defaultEffort) model.defaultReasoningEffort = defaultEffort;
  const contextWindow = contextWindowOf(entry);
  if (contextWindow) model.contextWindow = contextWindow;
  return model;
}

/**
 * Reads Codex's real, currently-available model catalog for this
 * authenticated account — not a static documented list. Excludes hidden
 * models by default (mirrors what Codex's own picker would offer).
 */
export async function readCodexModels({
  spawn = defaultSpawn,
  cwd = process.cwd(),
  env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  includeHidden = false
} = {}) {
  let child;
  try {
    // Launch boundary: the environment is rebuilt from env (default: a copy of process.env) through the codex/models allowlist.
    child = createProviderSpawn({ provider: "codex", kind: "models", spawnImpl: spawn })("codex", ["app-server", "--listen", "stdio://"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
  } catch (error) {
    return unknown(error?.message ?? error);
  }

  return new Promise((resolve) => {
    let buffer = "";
    let listRequestId = null;
    let finished = false;
    const collected = [];
    const cursorsSeen = new Set();
    const timer = setTimeout(() => finish(unknown("codex app-server timeout")), timeoutMs);

    function finish(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { child.kill?.(); } catch { /* best effort */ }
      resolve(result);
    }

    function onLine(line) {
      let message;
      try { message = JSON.parse(line); } catch { return finish(unknown("malformed codex app-server output")); }
      if (!message || typeof message !== "object" || message.id == null) return;
      if (message.error) return finish(unknown(`codex app-server error: ${message.error.message ?? "request failed"}`));
      if (message.id === 1) {
        listRequestId = 2;
        writeRequest(child, listRequestId, "model/list", { includeHidden });
        return;
      }
      if (message.id === listRequestId) {
        const data = Array.isArray(message.result?.data) ? message.result.data : null;
        if (!data) return finish(unknown("codex returned no model list"));
        collected.push(...data);
        // Follow nextCursor; any paging anomaly fails closed rather than return a partial catalog.
        const next = message.result?.nextCursor;
        if (typeof next === "string" && next) {
          if (cursorsSeen.has(next)) return finish(unknown("codex model/list repeated a page cursor"));
          if (cursorsSeen.size + 1 >= MAX_PAGES) return finish(unknown("codex model/list exceeded the page cursor limit"));
          cursorsSeen.add(next);
          listRequestId += 1;
          writeRequest(child, listRequestId, "model/list", { includeHidden, cursor: next });
          return;
        }
        finish({ status: "measured", source: SOURCE, models: collected.map(normalizeModel), error: null });
      }
    }

    child.stdout?.on("data", (chunk) => {
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) onLine(line.trim());
    });
    child.once?.("error", (error) => finish(unknown(error?.message ?? error)));
    child.once?.("close", () => { if (!finished) finish(unknown("codex app-server closed before model list")); });

    writeRequest(child, 1, "initialize", {
      clientInfo: { name: "kairo", title: "Kairo", version: "0.35.1" },
      capabilities: {}
    });
  });
}
