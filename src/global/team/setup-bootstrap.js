import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createProviderSpawnSync } from '../runtime/provider-env.js';
import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { readProjectStrategy } from './project-strategy-store.js';
import { runTeamCli, describeEmptyAnalysts } from './team-cli.js';
import { runTeamProvidersCli } from './providers-cli.js';
import { runTeamRolesInitCli } from './roles-init.js';
import { runTeamRolesCli } from '../hosts/roles-cli.js';
import { listHosts } from '../hosts/registry.js';
import { routedItems } from '../hosts/claude-kit.js';
import { AaKeyError, describeKeyStatus, formatSetupKeyLine, readKeyFromInput } from '../observability/artificial-analysis-key.js';
import { createReadlinePrompt } from '../apply-confirmation.js';
import { InstallFailedError, collectInstallFailures, describeInstallEffects, findHarnessLinkConflicts, installGlobalHarness, installRecoveryLines } from '../global-installer.js';
import { GLOBAL_AGENT_IDS, isAllAgentsSelection, validateAdapterIds } from '../registry.js';
import { buildStatusReport } from '../status.js';
import { buildSetupPreview } from '../clack/setup-preview.js';
import { collectArtificialAnalysisKey, storePendingKey } from '../setup.js';
import { HOST_ADAPTER, detectSetupFacts, findOnPath, formatDetectLines, hostReadiness, usableAdapters } from './setup-detect.js';
import { STATUS_ARGV } from '../provider-connections/allowlist.js';
import { buildSetupChangePreview, changeSummary, confirmationQuestion, formatChangePreview, managedRouterSetupReason, routerInstalled } from './setup-change-preview.js';

const chooseAnalyst = 'Choose an analyst: kairo setup --analyst MODEL --yes';
const afterAnalyst = 'kairo setup --analyst MODEL --yes';
const providersHint = 'Run kairo team providers to see what is missing';

/**
 * The analyst list is empty: the cause and the step that works in that state, from the read-only analysts discovery.
 * Setup only names the verification step and what it consumes; it never runs it.
 */
async function emptyAnalystGuidance(discovered) {
  if (!discovered?.ok || (discovered.analysts ?? []).length > 0 || !discovered.emptyReason) return null;
  const { cause, verify } = await describeEmptyAnalysts(discovered);
  return { cause, verify };
}

/**
 * Local reads only (no network, no probe, no model call): the cause when no analyst can run. No usable provider means no usable analyst;
 * Claude as the only usable provider with every model unverified in the cached access display means unverified access.
 * `usable` is a list of provider ids: the guided flow passes the hosts that detection found ready, the confirmed run without an
 * analyst passes the executables found on PATH (it runs no host command at all).
 */
async function localEmptyGuidance({ usable, runTeam, options, cwd, quiet }) {
  if (usable.length === 0) return emptyAnalystGuidance({ ok: true, analysts: [], emptyReason: 'no_usable_provider', unverified: [] });
  if (usable.length !== 1 || usable[0] !== 'claude') return null;
  const exitCode = process.exitCode;
  try {
    const cached = await runTeam({ ...options, cwd, teamAction: 'verify-access', refresh: false, json: true }, { ...quiet, teamProviders: ['claude'] });
    const row = cached?.providers?.find(entry => entry.providerId === 'claude');
    const models = row && !row.error ? row.models ?? [] : [];
    if (models.length > 0 && models.every(model => model.status !== 'allowed') && models.some(model => model.status === 'unverified')) {
      return await emptyAnalystGuidance({ ok: true, analysts: [], emptyReason: 'access_unverified',
        unverified: models.filter(model => model.status === 'unverified').map(model => ({ modelId: model.modelId, provider: 'claude' })) });
    }
  } catch { /* the plain instruction stands */ } finally {
    process.exitCode = exitCode; // the cached display reports a partial result through the exit code; setup does not
  }
  return null;
}

const guidedEmptyGuidance = ({ facts, ...rest }) => localEmptyGuidance({ ...rest,
  usable: facts.hosts.filter(fact => hostReadiness(fact).state === 'ready').map(fact => HOST_ADAPTER[fact.id]).filter(Boolean) });

/** Installs the kairo-router plugin through the claude CLI. Exported so the launch environment is testable. */
export async function installRouter({ homeDir, cwd, env }) {
  const managed = managedRouterSetupReason(homeDir);
  if (managed) return `skipped (${managed})`;
  const cli = findOnPath('claude', env);
  if (!cli) return 'skipped (claude CLI not on PATH)';
  if (await routerInstalled({ homeDir, cwd, env })) return 'already installed';
  // `claude plugin ...` is a plugin-management command, not a model run, and it clones a repository, so it needs the user's git
  // and proxy variables: denylist mode of the canonical provider environment policy. No billing or API-credential variable and no
  // other known secret (GH_TOKEN, NPM_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, ...) reaches it, whatever the caller's environment holds;
  // the check runs at the point the process is created. SSH_AUTH_SOCK and SSH_AGENT_PID are kept explicitly: the plugin
  // repository is cloned over git/ssh. A private marketplace that needs a token variable would have to be kept explicitly too.
  const run = createProviderSpawnSync({ provider: 'generic', kind: 'probe', spawnImpl: execFileSync, keep: ['SSH_AUTH_SOCK', 'SSH_AGENT_PID'],
    denylistReason: 'claude plugin management needs the git, ssh and proxy environment of the user; billing variables and secrets are removed' });
  for (const args of [['plugin', 'marketplace', 'add', 'Kal-elSam/harness'], ['plugin', 'install', 'kairo-router@kairo']]) {
    run(cli, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
  }
  return 'installed';
}

const HARNESS = 'managed harness configuration';

/** Content hash per path (null when it cannot be read), taken before an apply to tell afterwards what it really wrote. */
async function fingerprint(paths) {
  const out = new Map();
  for (const path of paths) {
    try { out.set(path, createHash('sha256').update(await readFile(path)).digest('hex')); } catch { out.set(path, null); }
  }
  return out;
}

function reviewLines({ agents, components }, steps, changes, { full }) {
  return [
    `  Agents: ${agents.join(', ')}`,
    `  Steps that will run: ${steps.join(', ')}`,
    `  Components: ${components.join(', ') || 'none (core plumbing only)'}`,
    ...formatChangePreview(changes, { full })
  ];
}

/** The change list for a selection, from the same planners the apply steps use. Read-only; a step that cannot be planned is listed in the result, not thrown. */
async function planChanges({ homeDir, projectRoot, cwd, deps, options, env, agents, decision, approved, keyPending, filterHosts }) {
  return buildSetupChangePreview({
    homeDir, projectRoot, packageRoot: deps.packageRoot, packageName: deps.manifest?.name, agents, components: options.components ?? null,
    noDefaultComponents: options.noDefaultComponents === true, workspaceRoot: cwd, claudeEligible: decision.claudeEligible,
    hostIds: decision.hosts.map(host => host.id), approved: Boolean(approved), analyst: options.analyst ?? null, keyPending, env,
    hostAdapters: filterHosts ? decision.hosts.map(host => HOST_ADAPTER[host.id]).filter(Boolean) : null
  });
}

const INTERRUPTS = new Set(['cancelled', 'input_closed']);

function nextCommand({ overall, projectRoot, approved }) {
  if (overall !== 'ok') return 'kairo doctor';
  if (!projectRoot) return 'kairo status';
  return approved ? 'kairo team show' : 'kairo team onboarding';
}

/**
 * Plain `kairo setup` on a terminal: Detect, Configure, Review and apply, Verify.
 * Every step reuses an existing operation; the only new logic is the order and
 * the deferral of the key until the apply succeeded.
 */
async function runGuidedSetup({ options, deps, homeDir, env, projectRoot, cwd, approved, say, apply, reportLinkConflict, decide, stepsFor, runTeam, quiet }) {
  const detect = () => detectSetupFacts({ homeDir, projectRoot, env, ...deps.detect });
  const cancel = (code = 0) => {
    say('Setup cancelled. Nothing was applied or stored.');
    if (code) process.exitCode = code;
  };
  // Ctrl-C or Ctrl-D at a line prompt closes the terminal input and the process ends with the question unanswered.
  // Nothing has been applied before the confirmation, so only say so and use the interrupt exit code.
  let finished = false;
  const onExit = () => {
    if (finished) return;
    say('Setup interrupted before it was confirmed. Nothing was applied or stored.');
    process.exitCode = 130;
  };
  process.once('exit', onExit);
  try {
    await guidedSteps();
  } finally {
    finished = true;
    process.removeListener('exit', onExit);
  }
  async function guidedSteps() {
    say('Step 1 of 4: Detect');
    const facts = await detect();
    for (const line of formatDetectLines(facts)) say(line);

    say('');
    say('Step 2 of 4: Configure');
    const usable = usableAdapters(facts);
    // A configuration directory proves nothing about the executable: such hosts are never preselected.
    const configurationOnly = [...new Set(facts.hosts
      .filter(fact => fact.configuration.state === 'detected' && fact.executable.state === 'not-found')
      .map(fact => HOST_ADAPTER[fact.id]).filter(Boolean))];
    if (usable.length > 0) say(`Integrations to set up: ${usable.join(', ')} (hosts whose executable was found on PATH).`);
    else say('No supported host executable was found on PATH, so no host integration is selected by default. Install a host (Kairo does not install the AI apps) and run kairo setup again, or type an explicit list below.');
    if (configurationOnly.length > 0) say(`Not preselected (configuration detected, executable not found): ${configurationOnly.join(', ')}. Install the host, or type it in the list below to select it.`);
    let adapters = usable;
    const label = usable.join(',') || 'none';
    for (let attempt = 0; ; attempt += 1) {
      const prompt = deps.createPrompt();
      let answer;
      try {
        answer = (await prompt(`Integrations to set up [${label}] (Enter to ${usable.length > 0 ? 'accept' : 'select none'}, or a comma list of ${GLOBAL_AGENT_IDS.join(', ')}): `)).trim().toLowerCase();
      } finally { await prompt.close?.(); }
      if (answer.length === 0) break;
      try {
        const chosen = [...new Set(answer.split(',').map(item => item.trim()).filter(Boolean))];
        adapters = isAllAgentsSelection(chosen) ? [...GLOBAL_AGENT_IDS] : validateAdapterIds(chosen);
        break;
      } catch (error) {
        say(error.message);
        if (attempt >= 2) { cancel(); return; }
      }
    }
    if (adapters.length === 0) {
      say('No integration selected. Nothing was applied or stored. Install a host and run kairo setup again, or run it again and select one explicitly.');
      return;
    }
    const selected = adapters;
    let pendingKey = null;
    try {
      ({ key: pendingKey } = await collectArtificialAnalysisKey({
        homeDir, env, fetchImpl: deps.fetchImpl, createPrompt: deps.createPrompt, readKey: deps.readKey, out: say
      }));
    } catch (error) {
      if (error instanceof AaKeyError && INTERRUPTS.has(error.code)) { cancel(130); return; }
      throw error;
    }

    say('');
    say('Step 3 of 4: Review and apply');
    const runOptions = { ...options, adapters, interactive: false };
    // Every later step is decided from the confirmed selection, before the apply can create any host directory.
    const decision = decide(runOptions, selected);
    // The same read-only preview the wizard shows: it supplies the configuration files whose content is compared after a failed apply.
    const dryPreview = await buildSetupPreview({
      homeDir, workspaceRoot: cwd, packageRoot: deps.packageRoot, packageName: deps.manifest?.name, cliVersion: deps.manifest?.version,
      agents: selected, components: options.components ?? undefined, noDefaultComponents: options.noDefaultComponents === true
    });
    // Without an explicit selection the plan of the installer holds the components that will be applied: the saved
    // selection of an existing install, or the catalog defaults.
    const explicitSelection = options.components != null || options.noDefaultComponents === true;
    const preview = explicitSelection ? dryPreview : { ...dryPreview, components: dryPreview.plan.components };
    const changes = await planChanges({
      homeDir, projectRoot, cwd, deps, options, env, agents: selected, decision, approved, keyPending: Boolean(pendingKey), filterHosts: true
    });
    for (const line of reviewLines(preview, stepsFor(runOptions, decision), changes, { full: options.verbose === true })) say(line);
    // A component link conflict means the apply writes nothing, and a skipped question is never consent: the conflict
    // is reported as a failed result and the apply is never called.
    const linkConflicts = await findHarnessLinkConflicts({
      packageRoot: deps.packageRoot, workspaceRoot: cwd, homeDir,
      components: options.components ?? null, noDefaultComponents: options.noDefaultComponents === true
    });
    if (linkConflicts.length > 0) {
      finished = true; // reported as a failure below, not as an interrupt
      await reportLinkConflict(runOptions, decision, {
        packageRoot: deps.packageRoot, packageName: deps.manifest?.name, cliVersion: deps.manifest?.version, homeDir,
        workspaceRoot: cwd, agents: selected, components: options.components ?? undefined, noDefaultComponents: options.noDefaultComponents === true
      });
    }
    // Writing to the user's configuration needs an explicit yes: Enter, end of input or anything else applies nothing.
    let confirmed = false;
    const confirmPrompt = deps.createPrompt();
    try {
      const answer = (await confirmPrompt(confirmationQuestion(changes))).trim().toLowerCase();
      confirmed = answer === 'y' || answer === 'yes';
    } catch { confirmed = false; } finally { await confirmPrompt.close?.(); }
    if (!confirmed) { cancel(); return; }
    finished = true; // confirmed: from here on a failure is reported by the apply, not as an interrupt
    const configFiles = ['configsCreated', 'configsUpdated', 'configsRepaired'].flatMap(key => preview.plan?.[key] ?? [])
      .map(file => (isAbsolute(file) ? file : join(homeDir, file)));
    await apply({ ...runOptions, yes: true, dryRun: false }, { decision, track: { configFiles } });

    if (pendingKey) await storePendingKey({ homeDir, key: pendingKey, out: say });

    say('');
    say('Step 4 of 4: Verify');
    let overall = 'unknown';
    try {
      const report = await deps.buildStatus(homeDir, { packageRoot: deps.packageRoot, workspaceRoot: cwd });
      overall = report.overall;
      say(`Doctor: ${report.overall} (${report.counts.ok} ok, ${report.counts.stale} stale, ${report.counts.missing} missing, ${report.counts.warning} warning)`);
      for (const check of report.checks.filter(entry => ['stale', 'missing', 'CONFLICT', 'UNSAFE_TARGET'].includes(entry.status)).slice(0, 3)) say(`  ${check.name}: ${check.status}`);
    } catch (error) {
      say(`Doctor: could not run (${error.message}). Run kairo doctor.`);
    }
    say('Capabilities available now (from executable and sign-in evidence only):');
    const finalFacts = await detect();
    for (const fact of finalFacts.hosts.filter(entry => selected.includes(HOST_ADAPTER[entry.id]))) {
      const readiness = hostReadiness(fact);
      say(`  ${fact.id}: ${readiness.label}${readiness.state === 'not-signed-in' ? " (sign in with the host's own login, then run kairo team providers)" : ''}`);
    }
    say(formatSetupKeyLine(await describeKeyStatus({ homeDir, env })));
    say('Paid model access is not checked by setup because it calls the providers\' models. To check it yourself: kairo team verify-access --refresh');
    const next = nextCommand({ overall, projectRoot, approved });
    // Only after the apply, and only when Claude is the sole ready host: a team cannot form while its model access is
    // unverified. The cached access display is a local read; it spawns no probe and makes no model call.
    const guidance = overall === 'ok' && projectRoot && !approved ? await guidedEmptyGuidance({ facts: finalFacts, runTeam, options, cwd, quiet }) : null;
    say(`Next: ${guidance?.verify ? `${guidance.verify} Then: ${next}` : next}`);
  }
}

/** Compose existing public operations; only an explicit analyst authorizes team analysis. */
export async function runSetupBootstrap(options, {
  setupHarness, setupClaudeKit, shouldRunClaudeSetup, packageRoot = null, manifest = null, env = process.env,
  createPrompt = createReadlinePrompt, readKey = readKeyFromInput, fetchImpl = globalThis.fetch,
  detect = {}, buildStatus = buildStatusReport, runTeam = runTeamCli
}) {
  const homeDir = resolveHomeDir();
  let projectRoot = null;
  try { projectRoot = await resolveProjectRoot(options.cwd); } catch { /* Global setup is valid outside Git. */ }
  const cwd = projectRoot ?? options.cwd;
  const approved = projectRoot && (await readProjectStrategy(homeDir, projectRoot))?.status === 'active';
  const hosts = listHosts().filter(host => host.detect({ homeDir, projectRoot, env }).installed);
  const preview = options.yes !== true || options.dryRun === true;
  // Guided only on a terminal with no yes, confirm, dry run or JSON: anything else keeps its behavior.
  const guided = preview && options.interactive === true && options.yes !== true && options.confirm !== true
    && options.dryRun !== true && options.json !== true;
  // Eligibility is decided from the options of the run, before harness setup, which may create the Claude home directory.
  // A guided run decides again from the confirmed selection, and the Review lists exactly what that decision runs.
  const decide = (runOptions, selected = null) => ({
    claudeEligible: shouldRunClaudeSetup(runOptions),
    hosts: selected ? hosts.filter(host => selected.includes(HOST_ADAPTER[host.id])) : hosts
  });
  const stepsFor = (runOptions, decision) => [
    HARNESS,
    ...(decision.claudeEligible ? ['Claude Code kit'] : []),
    ...(projectRoot && (approved || runOptions.analyst)
      ? [...(approved && !runOptions.analyst ? [] : ['analyze', 'approve']), 'roles init', 'roles sync'] : []),
    ...(decision.claudeEligible ? ['kairo-router'] : [])
  ];
  const json = options.json === true;
  const say = line => { if (!json) console.log(line); };
  const report = { mode: preview ? 'preview' : 'run', steps: [] };
  // Bootstrap is host-neutral; wrappers are synced explicitly for every detected host.
  const quiet = { homeDir, env: { ...env, KAIRO_HOST: 'gentle-shell' }, log: () => {} };
  let step = 'discovery';
  // What the apply really did, from each step's own result and the installer's receipts, for the failure summary of the guided flow.
  const progress = { planned: [], applied: [], notApplied: [], accounted: new Set() };
  const done = (name, text = name) => { progress.accounted.add(name); progress.applied.push(text); };
  const failedStep = (name, detail) => { progress.accounted.add(name); progress.notApplied.push(`${name} (${detail})`); };
  // The installer returns receipts; a failed or partial one inside a returned result is a failure of the step.
  // It is accounted here and returned; the caller stops the run on every path (guided, yes flag and JSON).
  const recordHarness = outcome => {
    const result = outcome?.result;
    if (!result) { done(HARNESS); return []; }
    const failures = collectInstallFailures(result);
    const effects = describeInstallEffects(result);
    progress.accounted.add(HARNESS);
    progress.applied.push(...effects.applied);
    if (failures.length > 0) {
      // Every effect of the run, from every receipt at every level; the steps after it were not reached.
      for (const failure of failures) progress.accounted.add(failure.label);
      progress.notApplied.push(...effects.notApplied);
    }
    return failures;
  };
  // A detected component link conflict is reported as the failure of the harness step, from the read-only plan; the
  // apply is never called for it and nothing is written.
  const reportLinkConflict = async (runOptions, decision, installArgs) => {
    progress.planned = stepsFor(runOptions, decision);
    step = 'harness setup';
    const result = await installGlobalHarness({ ...installArgs, dryRun: true });
    const failures = collectInstallFailures(result);
    console.log(`Component link conflict: ${result.integrations?.components?.reason ?? 'a component path is a symbolic link'}`);
    console.log('Nothing will be written and no confirmation is asked: setup fails on this conflict.');
    recordHarness({ result });
    throw new InstallFailedError(failures, { result });
  };
  const apply = async (runOptions, { decision = decide(runOptions), track = null } = {}) => {
    progress.planned = stepsFor(runOptions, decision);
    const home = path => relative(homeDir, path) || path;
    const runStep = async (name, action) => {
      step = name;
      const result = await action();
      if (process.exitCode || result === null || result?.ok === false || result?.cancelled) {
        throw new Error(result?.error ?? 'operation did not complete');
      }
      report.steps.push({ name, status: 'done' });
      say(`${name}: done`);
      return result;
    };
    // When the installer threw, the files it had already written are the only receipt: compare them with the state before.
    const recordPartialConfigs = async (before, paths) => {
      const after = await fingerprint(paths);
      const written = paths.filter(path => before.get(path) !== after.get(path)).map(home);
      const missing = paths.filter(path => before.get(path) === after.get(path)).map(home);
      if (written.length > 0) progress.applied.push(`${HARNESS} (written: ${written.join(', ')})`);
      failedStep(HARNESS, missing.length > 0 ? `not written: ${missing.join(', ')}` : 'failed after its files were written');
    };
    await runStep('harness setup', async () => {
      const before = track ? await fingerprint(track.configFiles) : null;
      let outcome;
      try {
        outcome = await setupHarness({ ...runOptions, interactive: false, deferFailureReport: true });
      } catch (error) {
        // A failure reported through the installer's receipts carries them; any other failure leaves only the files.
        if (error instanceof InstallFailedError) recordHarness(error.setupOutcome);
        else if (track) await recordPartialConfigs(before, track.configFiles);
        throw error;
      }
      if (outcome?.cancelled) return outcome;
      const failures = recordHarness(outcome);
      if (failures.length > 0) throw new InstallFailedError(failures, outcome);
      if (!track || decision.claudeEligible) {
        try {
          // The kit result carries the routed responsibilities: the JSON report lists them as the text output prints them.
          const routed = routedItems(await setupClaudeKit(runOptions));
          if (routed.length) report.routed = routed;
        } catch (error) {
          failedStep('Claude Code kit', 'failed part way; files it had already written stay in place');
          throw error;
        }
        done('Claude Code kit');
      }
      return outcome;
    });
    const skip = (name, reason) => { report.steps.push({ name, status: 'skipped', reason }); };
    if (!projectRoot) {
      skip('team steps 2-5', 'project is not a Git repository');
      say('Team steps 2–5 skipped: project is not a Git repository');
    } else if (!approved && !runOptions.analyst) {
      // The cause comes from local state only, never from the analysts discovery: no provider probe, no leaderboard request, no
      // Artificial Analysis request and no model call. The guided flow has the detection facts (version and sign-in status commands)
      // and uses them; the confirmed run without a terminal runs no host command and reads the executables found on PATH.
      // Both then read the cached access display. A failure keeps the plain instruction.
      let guidance = null;
      try {
        guidance = track
          ? await guidedEmptyGuidance({ facts: await detectSetupFacts({ homeDir, projectRoot, env, ...detect }), runTeam, options: runOptions, cwd, quiet })
          : await localEmptyGuidance({ usable: Object.entries(STATUS_ARGV).filter(([, entry]) => findOnPath(entry.version[0], env)).map(([id]) => id),
            runTeam, options: runOptions, cwd, quiet });
      } catch { /* plain instruction */ }
      const reason = !guidance ? `run ${afterAnalyst}`
        : guidance.verify ? `no analyst can run yet because ${guidance.cause}. To check it: ${guidance.verify} Then: ${afterAnalyst}`
          : `${guidance.cause}. ${providersHint}, then run ${afterAnalyst}`;
      skip('team steps 2-5', reason);
      say(`Team steps 2–5 skipped: ${reason}`);
    } else {
      if (approved && !runOptions.analyst) {
        skip('analyze', 'team already approved');
        skip('approve', 'team already approved');
        say('analyze: skipped (team already approved)');
        say('approve: skipped (team already approved)');
      } else {
        for (const action of ['analyze', 'approve']) {
          await runStep(action, () => runTeamCli({ ...runOptions, cwd, teamAction: action, yes: true, json: true }, quiet));
          done(action);
        }
      }
      await runStep('roles init', () => runTeamRolesInitCli({ ...runOptions, cwd, yes: true }, track ? { ...quiet, hostAdapters: decision.hosts.map(host => HOST_ADAPTER[host.id]).filter(Boolean) } : quiet));
      done('roles init');
      await runStep('roles sync', async () => {
        for (const host of decision.hosts) {
          const result = await runTeamRolesCli({ ...runOptions, cwd, rolesAction: 'sync', roleHost: host.id, yes: true }, quiet);
          if (!result?.ok || process.exitCode) return null;
        }
        return { ok: true };
      });
      done('roles sync');
    }
    step = 'kairo-router';
    const routerResult = decision.claudeEligible
      ? await installRouter({ homeDir, cwd, env })
      : 'skipped (claude not selected or .claude directory absent)';
    report.steps.push({ name: 'kairo-router', status: routerResult.startsWith('skipped') ? 'skipped' : 'done', reason: routerResult });
    say(`kairo-router: ${routerResult}`);
    if (decision.claudeEligible && !managedRouterSetupReason(homeDir)) done('kairo-router');
    if (json) console.log(JSON.stringify(report));
  };
  try {
    // The guided flow never lists analysts: it asks no model question and probes no provider beyond detection.
    if (guided) {
      await runGuidedSetup({
        options, homeDir, env, projectRoot, cwd, approved, say, apply, reportLinkConflict, decide, stepsFor, runTeam, quiet,
        deps: { createPrompt, readKey, fetchImpl, buildStatus, packageRoot, manifest, detect }
      });
      return;
    }
    // Team discovery is deliberately routed through the same read-only CLI operation.
    let analysts = [];
    let emptyGuidance = null;
    if (projectRoot && preview) {
      const result = await runTeam({ ...options, cwd, teamAction: 'analysts', json: true }, quiet);
      if (!result?.ok) throw new Error(result?.error ?? 'Analyst discovery failed');
      analysts = result.analysts;
      if (!approved) emptyGuidance = await emptyAnalystGuidance(result);
    }
    const choices = analysts.map(a => `${a.modelId} (${a.provider})`).join(', ') || (emptyGuidance ? `none (${emptyGuidance.cause})` : 'none available');
    if (preview) {
      // Detection reads executables and provider status concurrently with the inventory.
      const [inventory, facts] = await Promise.all([
        runTeamProvidersCli({ cwd, json: true }, quiet),
        json ? null : detectSetupFacts({ homeDir, projectRoot, env, ...detect })
      ]);
      // Preserve the existing explicit --dry-run plan as additional preview detail.
      if (options.dryRun) await setupHarness({ ...options, interactive: false });
      const providers = inventory.providers.filter(p => p.installed).map(p => p.providerId);
      const stepList = ['harness setup + Claude kit'];
      if (projectRoot) stepList.push(
        approved && !options.analyst ? 'analyze (skipped: team already approved)' : 'analyze',
        approved && !options.analyst ? 'approve (skipped: team already approved)' : 'approve',
        'roles init', 'roles sync');
      else stepList.push('team steps 2-5 (skipped: project is not a Git repository)');
      stepList.push('kairo-router');
      const next = approved || !projectRoot ? 'kairo setup --yes'
        : !emptyGuidance ? chooseAnalyst.slice('Choose an analyst: '.length)
          : emptyGuidance.verify ? `${emptyGuidance.verify} Then: ${afterAnalyst}`
            : `kairo team providers to see what is missing. Then: ${afterAnalyst}`;
      Object.assign(report, { providers, hosts: hosts.map(h => h.id), analysts: analysts.map(a => ({ modelId: a.modelId, provider: a.provider })),
        approved: Boolean(approved), steps: stepList, next });
      say('Team bootstrap — read-only preview');
      say(`Detected providers: ${providers.join(', ') || 'none'}`);
      say(`Detected hosts: ${hosts.map(h => h.id).join(', ') || 'none'}`);
      if (facts) {
        say('Detect');
        for (const line of formatDetectLines(facts)) say(line);
      }
      say(`Available analysts: ${choices}`);
      say(`Approved team: ${approved ? 'yes' : 'no'}`);
      // Local file and environment read only: no network, no prompt, never the key value.
      say(formatSetupKeyLine(await describeKeyStatus({ homeDir, env })));
      say('1. harness setup + Claude kit (non-interactive)');
      if (projectRoot) {
        say(`2. analyze${approved && !options.analyst ? ' — skipped (team already approved)' : ' with selected analyst'}`);
        say(`3. approve${approved && !options.analyst ? ' — skipped (team already approved)' : ''}`);
        say('4. roles init');
        say(`5. roles sync: ${hosts.map(h => h.id).join(', ') || 'no detected hosts'}`);
      } else say('2–5. Team steps skipped: project is not a Git repository');
      const managed = managedRouterSetupReason(homeDir);
      say(managed ? `6. kairo-router: legacy install skipped: ${managed}`
        : '6. kairo-router: install when Claude is selected, its home directory exists and claude CLI is on PATH, unless already installed');
      // The same change list the guided Review shows: read-only, from the planners the apply steps use.
      try {
        const changes = await planChanges({
          homeDir, projectRoot, cwd, deps: { packageRoot, manifest }, options, env, agents: options.adapters ?? null,
          decision: decide(options), approved, keyPending: false, filterHosts: false
        });
        report.changes = changeSummary(changes);
        if (report.changes.routed) report.routed = report.changes.routed;
        for (const line of formatChangePreview(changes, { full: options.verbose === true })) say(line);
      } catch (error) {
        say(`Files and directories: the preview could not be built (${error.message}).`);
      }
      say(`Next: ${next}`);
      if (json) console.log(JSON.stringify(report));
      return;
    }
    await apply(options);
  } catch (error) {
    process.exitCode = 1;
    const nested = error instanceof InstallFailedError;
    if (json) {
      report.steps.push({ name: step, status: 'failed', reason: error.message });
      Object.assign(report, { ok: false, status: 'failed', failed: { operation: nested ? error.failures.map(failure => failure.label).join(', ') : step, reason: error.message }, exitCode: 1 });
      if (nested) {
        const pending = progress.planned.filter(name => !progress.accounted.has(name));
        Object.assign(report, {
          failures: error.failures.map(failure => ({ operation: failure.label, state: failure.state, reason: failure.detail })),
          applied: progress.applied, notApplied: [...pending, ...progress.notApplied],
          backups: error.setupOutcome?.result?.backups ?? [], recovery: installRecoveryLines(error.setupOutcome?.result),
          ...(error.setupOutcome?.historyError ? { historyError: error.setupOutcome.historyError } : {})
        });
      }
      console.log(JSON.stringify(report));
    } else console.error(`${step}: failed — ${error.message}`);
    if ((guided || nested) && progress.planned.length > 0) {
      const pending = progress.planned.filter(name => !progress.accounted.has(name));
      say(`Applied: ${progress.applied.join(', ') || 'nothing'}`);
      say(`Not applied: ${[...pending, ...progress.notApplied].join(', ') || 'nothing'}`);
      // A failure reported through the installer's receipts names its own backups and recovery.
      if (nested) {
        for (const line of installRecoveryLines(error.setupOutcome?.result)) say(line);
        if (error.setupOutcome?.historyError) say(`The history entry could not be written: ${error.setupOutcome.historyError}`);
        return;
      }
      say('Managed config files that already existed were backed up before they were changed (~/.harness/backups); restore a snapshot with: kairo rollback');
      say('Nothing was deleted and no key was stored. Run kairo setup again: it repairs only what is still missing.');
    }
  }
}
