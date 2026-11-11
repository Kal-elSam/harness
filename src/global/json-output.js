/**
 * Stable control-plane JSON envelope for CI, tooling, and debugging.
 * Field order and names are part of the public contract.
 */
export function buildControlPlaneJson(report, { cliVersion, extras = {} } = {}) {
  const envelope = {
    ok: report.ok,
    overall: report.overall,
    agents: report.agents,
    components: report.components,
    componentHealth: report.componentHealth ?? report.components,
    checks: report.checks,
    backups: report.backups,
    nextAction: report.nextAction,
    policy: report.policy,
    cliVersion
  };
  // The envelope keys win: an extras key with the same name is ignored. The one deliberate override is `ok: false`
  // on a failed run, which keeps its place and value.
  const additions = Object.fromEntries(Object.entries(extras).filter(([key]) => !(key in envelope)));
  return { ...envelope, ...(extras.ok === false ? { ok: false } : {}), ...additions };
}

export function printJson(payload) {
  console.log(JSON.stringify(payload));
}
