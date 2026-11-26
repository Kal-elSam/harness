// Preload for a spawned CLI (node --import): replaces globalThis.fetch with a fixture fetch (Official Team Readiness T16). The routes
// come from the JSON file named by KAIRO_FIXTURE_FETCH_ROUTES: `[{ prefix, type: 'text' | 'json' | 'lmarena', file, status? }]`; the
// first route whose prefix starts the URL answers. `lmarena` serves the datasets-server rows of the fixture (keyed by `config`) with
// its offset and length. Every URL is appended to KAIRO_FIXTURE_FETCH_LOG; a URL no route names is recorded and refused, so the
// process never reaches the network. The native fetch is registered as the isolation guard's reference, so src/global/paths.js
// accepts this replacement as an injected fetch.
import { appendFileSync, readFileSync } from "node:fs";

const NATIVE_FETCH_KEY = Symbol.for("kairo.testIsolation.nativeFetch");
if (!globalThis[NATIVE_FETCH_KEY]) globalThis[NATIVE_FETCH_KEY] = globalThis.fetch;

const routes = JSON.parse(readFileSync(process.env.KAIRO_FIXTURE_FETCH_ROUTES, "utf8"));
const log = process.env.KAIRO_FIXTURE_FETCH_LOG;
const note = (url, outcome) => { if (log) appendFileSync(log, `${JSON.stringify({ url, outcome })}\n`); };

globalThis.fetch = async (input) => {
  const url = String(input?.url ?? input);
  const route = routes.find((entry) => url.startsWith(entry.prefix));
  if (!route) { note(url, "refused"); throw new Error(`fixture fetch: no route for ${url}`); }
  const status = route.status ?? 200;
  note(url, status);
  const body = readFileSync(route.file, "utf8");
  if (status !== 200) return { ok: false, status, type: "basic", headers: new Headers(), text: async () => "", json: async () => ({}) };
  if (route.type === "lmarena") {
    const parsed = new URL(url);
    const doc = JSON.parse(body)[parsed.searchParams.get("config")];
    const offset = Number(parsed.searchParams.get("offset")), length = Number(parsed.searchParams.get("length"));
    const payload = doc ? { rows: doc.rows.slice(offset, offset + length), num_rows_total: doc.num_rows_total } : { rows: [], num_rows_total: 0 };
    return { ok: true, status, type: "basic", headers: new Headers(), json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  return { ok: true, status, type: "basic", headers: new Headers(), text: async () => body, json: async () => JSON.parse(body) };
};
