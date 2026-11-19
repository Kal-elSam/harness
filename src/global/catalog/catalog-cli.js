// kairo team catalog [--json] [--provider claude]
// Read-only: prints the merged catalog view. It never refreshes, fetches,
// probes or writes, and there is no command to clear a notice.
import { resolveHomeDir } from "../paths.js";
import { CATALOG_PROVIDERS, formatCatalogReport, readCatalogReport } from "./report.js";

export async function runTeamCatalogCli(options = {}, deps = {}) {
  const log = deps.log ?? console.log;
  const provider = options.provider ?? CATALOG_PROVIDERS[0];
  if (!CATALOG_PROVIDERS.includes(provider)) {
    log(`Unknown catalog provider "${provider}". Use ${CATALOG_PROVIDERS.join(", ")}.`);
    process.exitCode = 1;
    return null;
  }
  const report = await readCatalogReport({
    homeDir: deps.homeDir ?? resolveHomeDir(), provider, nowMs: deps.nowMs ?? Date.now(),
    deps: deps.catalogDeps ?? (deps.readModels ? { readModels: deps.readModels } : {})
  });
  if (options.json) log(JSON.stringify(report));
  else for (const line of formatCatalogReport(report)) log(line);
  return report;
}
