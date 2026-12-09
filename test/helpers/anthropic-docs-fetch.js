// Offline fetch for the Anthropic docs adapter: answers the page index and the
// two pages from test/fixtures/catalog/anthropic-docs, records every URL, and
// refuses any other URL. Never reaches the network.
import { readFileSync } from "node:fs";

const fixture = (name) => readFileSync(new URL(`../fixtures/catalog/anthropic-docs/${name}`, import.meta.url), "utf8");

export const DOCS_URLS = Object.freeze({
  index: "https://platform.claude.com/llms.txt",
  overview: "https://platform.claude.com/docs/en/about-claude/models/overview.md",
  deprecations: "https://platform.claude.com/docs/en/about-claude/model-deprecations.md"
});

/**
 * @param {{overview?: string, deprecations?: string, index?: string, failing?: string[]}} [files] fixture file names per page; `failing` lists pages answered with HTTP 503
 */
export function docsFetch({ overview = "overview.md", deprecations = "model-deprecations.md", index = "llms.txt", failing = [] } = {}) {
  const calls = [];
  const pages = { [DOCS_URLS.index]: ["index", index], [DOCS_URLS.overview]: ["overview", overview], [DOCS_URLS.deprecations]: ["deprecations", deprecations] };
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const page = pages[String(url)];
    if (!page) throw new Error(`unexpected fetch of ${url}`);
    if (failing.includes(page[0])) return { ok: false, status: 503, text: async () => "" };
    const body = fixture(page[1]);
    return { ok: true, status: 200, text: async () => body };
  };
  return { fetchImpl, calls };
}

export { fixture as docsFixture };
