import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveClaudeIdentities, claudeLaunchBillingGate, resolveCodexModel, codexLaunchBilling, effectiveLaunchBilling
} from "../src/global/intelligence/effective-model.js";
import { billingWorld } from "./helpers/billing-world.js";

// Correction batch of slice 1: the billing policy evaluates the identity a launch would really get, not only the requested name.
// Owner rows: "Alias remapeados mediante variables de entorno: Validar la identidad resultante", "Codex sin modelo explícito:
// Resolver y validar el modelo efectivo", "Identidad o facturación desconocida: Bloquear ejecución gobernada".

const worldFor = (t, spec) => { const w = billingWorld(spec); t.after(w.cleanup); return w; };

test("an alias remapped by the launch environment is evaluated as the identity it resolves to", (t) => {
  const w = worldFor(t, {});
  for (const [alias, variable] of [["sonnet", "ANTHROPIC_DEFAULT_SONNET_MODEL"], ["opus", "ANTHROPIC_DEFAULT_OPUS_MODEL"], ["haiku", "ANTHROPIC_DEFAULT_HAIKU_MODEL"]]) {
    const env = { ...w.env, [variable]: "claude-fable-5-2" };
    const resolved = resolveClaudeIdentities({ model: alias, env, cwd: w.project });
    assert.ok(resolved.identities.some((id) => id.modelId === "claude-fable-5-2"), alias);
    const gate = claudeLaunchBillingGate({ model: alias, env, cwd: w.project });
    assert.equal(gate?.code, "billing_blocked", alias);
    assert.equal(gate.state, "conditional_subscription", alias);
    assert.equal(gate.effectiveModel, "claude-fable-5-2");
    assert.match(gate.message, new RegExp(`${alias} resolves to claude-fable-5-2 through ${variable}`));
  }
  // An included remap stays included; no remap keeps the alias itself.
  assert.equal(claudeLaunchBillingGate({ model: "sonnet", env: { ...w.env, ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5" }, cwd: w.project }), null);
  assert.equal(claudeLaunchBillingGate({ model: "sonnet", env: w.env, cwd: w.project }), null);
});

test("an alias remapped by the env block of a Claude settings file is evaluated too (user, project and local settings)", (t) => {
  for (const key of ["claudeSettings", "projectSettings", "localSettings"]) {
    const w = worldFor(t, { [key]: { env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-fable-5-2" } } });
    const gate = claudeLaunchBillingGate({ model: "opus", env: w.env, cwd: w.project });
    assert.equal(gate?.code, "billing_blocked", key);
    assert.match(gate.message, /opus resolves to claude-fable-5-2 through ANTHROPIC_DEFAULT_OPUS_MODEL/, key);
  }
});

test("a remap to an unresolvable or unrecognized identity is unknown and blocked; an unreadable settings file blocks", (t) => {
  const w = worldFor(t, {});
  const remapped = claudeLaunchBillingGate({ model: "sonnet", env: { ...w.env, ANTHROPIC_DEFAULT_SONNET_MODEL: "my-proxy-model" }, cwd: w.project });
  assert.equal(remapped?.state, "unknown");
  const broken = worldFor(t, { claudeSettings: "{ not json" });
  const unreadable = claudeLaunchBillingGate({ model: "sonnet", env: broken.env, cwd: broken.project });
  assert.equal(unreadable?.state, "unknown");
  assert.equal(unreadable.reason, "claude_settings_unreadable");
});

test("background and subagent models the child would use are evaluated as well", (t) => {
  const w = worldFor(t, {});
  for (const variable of ["ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]) {
    const gate = claudeLaunchBillingGate({ model: "claude-sonnet-5-5", env: { ...w.env, [variable]: "claude-fable-5-1" }, cwd: w.project });
    assert.equal(gate?.code, "billing_blocked", variable);
    assert.match(gate.message, new RegExp(variable));
  }
});

test("case, variants and an explicit Fable never pass; an explicit included id passes", (t) => {
  const w = worldFor(t, {});
  for (const model of ["FABLE", "Fable", "Claude-Fable-5-2", "fable", "claude-sonnet-5-5-fast", "claude-opus-5-5[1m]", "sonnet[1m]", "claude-opus-5-5-thinking-high", "claude-sonnet-5-5-no-zdr"]) {
    assert.equal(claudeLaunchBillingGate({ model, env: w.env, cwd: w.project })?.code, "billing_blocked", model);
  }
  assert.equal(claudeLaunchBillingGate({ model: "claude-opus-5-5", env: w.env, cwd: w.project }), null);
});

test("an inherited launch resolves ANTHROPIC_MODEL, else the settings model by precedence; nothing resolvable blocks", (t) => {
  const none = worldFor(t, {});
  const unresolved = claudeLaunchBillingGate({ model: null, inherit: true, env: none.env, cwd: none.project });
  assert.equal(unresolved?.reason, "model_unspecified");
  const settings = worldFor(t, { claudeSettings: { model: "sonnet" }, localSettings: { model: "claude-fable-5-2" } });
  const local = claudeLaunchBillingGate({ model: null, inherit: true, env: settings.env, cwd: settings.project });
  assert.equal(local?.code, "billing_blocked", "the local project settings win over the user settings");
  const user = worldFor(t, { claudeSettings: { model: "sonnet" } });
  assert.equal(claudeLaunchBillingGate({ model: null, inherit: true, env: user.env, cwd: user.project }), null);
  assert.deepEqual(resolveClaudeIdentities({ model: null, inherit: true, env: user.env, cwd: user.project }).requested, "sonnet");
  const fromEnv = claudeLaunchBillingGate({ model: null, inherit: true, env: { ...user.env, ANTHROPIC_MODEL: "claude-fable-5-2" }, cwd: user.project });
  assert.equal(fromEnv?.code, "billing_blocked");
  // A launch that does not inherit never reads the session model: no explicit model is refused.
  assert.equal(claudeLaunchBillingGate({ model: null, env: user.env, cwd: user.project })?.reason, "model_unspecified");
});

test("Codex: the effective model is the explicit one, else the Codex config model, else the account catalog default", (t) => {
  const w = worldFor(t, {});
  assert.deepEqual(resolveCodexModel({ model: "gpt-6.1-terra", env: w.env, cwd: w.project }), { modelId: "gpt-6.1-terra", source: "explicit" });
  assert.deepEqual(resolveCodexModel({ model: null, env: w.env, cwd: w.project }), { modelId: "gpt-6.2-sol", source: "account_catalog_default" });
  const config = worldFor(t, { codexConfig: 'model_reasoning_effort = "high"\nmodel = "gpt-6.1-terra"\n\n[profiles.x]\nmodel = "gpt-reserve"\n' });
  assert.deepEqual(resolveCodexModel({ model: null, env: config.env, cwd: config.project }), { modelId: "gpt-6.1-terra", source: "codex_config" });
  // --ignore-user-config launches never read the config: Codex itself would ignore it.
  assert.deepEqual(resolveCodexModel({ model: null, env: config.env, cwd: config.project, ignoreUserConfig: true }), { modelId: "gpt-6.2-sol", source: "account_catalog_default" });
  const project = worldFor(t, { codexConfig: 'model = "gpt-6.1-terra"\n', projectCodexConfig: 'model = "gpt-6.2-sol"\n' });
  assert.deepEqual(resolveCodexModel({ model: null, env: project.env, cwd: project.project }), { modelId: "gpt-6.2-sol", source: "codex_project_config" });
});

test("Codex: the resolved model is validated against the account catalog and passed explicitly; unresolvable or unlisted is blocked", (t) => {
  const w = worldFor(t, {});
  const ok = codexLaunchBilling({ model: null, env: w.env, cwd: w.project });
  assert.equal(ok.gate, null);
  assert.equal(ok.model, "gpt-6.2-sol");
  for (const [model, reason] of [["gpt-reserve", "codex_hidden_model"], ["gpt-made-up", "codex_unlisted_model"]]) {
    const refused = codexLaunchBilling({ model, env: w.env, cwd: w.project });
    assert.equal(refused.gate?.code, "billing_blocked", model);
    assert.equal(refused.gate.reason, reason, model);
  }
  const noCatalog = worldFor(t, { codexCatalog: null });
  const missing = codexLaunchBilling({ model: "gpt-6.2-sol", env: noCatalog.env, cwd: noCatalog.project });
  assert.equal(missing.gate?.reason, "codex_catalog_unavailable");
  const noDefault = worldFor(t, { codexCatalog: [{ id: "gpt-6.1-terra", isDefault: false, hidden: false }] });
  const unresolved = codexLaunchBilling({ model: null, env: noDefault.env, cwd: noDefault.project });
  assert.equal(unresolved.gate?.reason, "codex_model_unresolved");
  assert.equal(unresolved.model, null);
});

test("effectiveLaunchBilling dispatches on a case-insensitive provider and leaves adapters the policy does not govern alone", (t) => {
  const w = worldFor(t, {});
  assert.equal(effectiveLaunchBilling({ provider: "Claude", model: "fable", env: w.env, cwd: w.project }).gate?.code, "billing_blocked");
  assert.equal(effectiveLaunchBilling({ provider: "CODEX", model: null, env: w.env, cwd: w.project }).model, "gpt-6.2-sol");
  assert.deepEqual(effectiveLaunchBilling({ provider: "cursor", model: "claude-fable-5-1", env: w.env, cwd: w.project }), { provider: "cursor", model: "claude-fable-5-1", gate: null });
});

test("an alias without a documented remap variable is evaluated as itself: fable stays blocked whatever the environment says", (t) => {
  const w = worldFor(t, {});
  const env = { ...w.env, ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-sonnet-5-5" };
  assert.equal(claudeLaunchBillingGate({ model: "fable", env, cwd: w.project })?.code, "billing_blocked");
});

// ---- Second correction batch (L10) ----
import { agentLaunchBilling } from "../src/global/intelligence/effective-model.js";
import { assistantMessage, writeTranscript } from "./helpers/claude-transcript.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

function agentWorld(t, spec = {}, agents = {}) {
  const w = worldFor(t, spec);
  mkdirSync(join(w.project, ".claude", "agents"), { recursive: true });
  for (const [name, text] of Object.entries(agents)) writeFileSync(join(w.project, ".claude", "agents", `${name}.md`), text);
  return w;
}
const agentGate = (w, agent, model = null, extra = {}) => agentLaunchBilling({ agent, model, projectRoot: w.project, userHome: w.home, env: w.env, managedSettingsPath: null, ...extra }).gate;

test("a frontmatter model on the line after model:, a block scalar, or an unparseable model field is never read as inherited", (t) => {
  const w = agentWorld(t, { claudeSettings: { model: "sonnet" } }, {
    continued: "---\nname: continued\nmodel:\n  fable\n---\nx\n",
    folded: "---\nname: folded\nmodel: >-\n  claude-fable-5-1\n---\nx\n",
    literal: "---\nname: literal\nmodel: |\n  claude-fable-5-2\n---\nx\n",
    empty: "---\nname: empty\nmodel:\n---\nx\n",
    flow: "---\nname: flow\nmodel: [fable]\n---\nx\n",
    quotedContinued: "---\nname: quotedContinued\nmodel:\n  \"claude-sonnet-5-5\"\n---\nx\n"
  });
  for (const agent of ["continued", "folded", "literal"]) assert.equal(agentGate(w, agent)?.state, "conditional_subscription", agent);
  for (const agent of ["empty", "flow"]) {
    const gate = agentGate(w, agent);
    assert.equal(gate?.code, "billing_blocked", agent);
    assert.equal(gate.reason, "agent_model_unparseable", agent);
  }
  assert.equal(agentGate(w, "quotedContinued"), null, "a continued included model is read and admitted");
});

test("Claude Code helper agents and an empty agent name are gated on their explicit or definition model", (t) => {
  const w = agentWorld(t, { claudeSettings: { model: "sonnet" } }, { "statusline-setup": "---\nname: statusline-setup\nmodel: fable\n---\nx\n" });
  assert.equal(agentGate(w, "claude-code-guide", "fable")?.code, "billing_blocked");
  assert.equal(agentGate(w, "statusline-setup")?.code, "billing_blocked", "definition model");
  assert.equal(agentGate(w, "claude-code-guide"), null, "a helper without an explicit or definition model runs its built-in model");
  assert.equal(agentGate(w, "", "fable")?.code, "billing_blocked", "no subagent_type with an explicit model");
  // L11: no subagent_type inherits the parent model of the exact parent message; a settings model never stands in for it.
  const parentOf = (model) => {
    const sessionId = "0e0e0e0e-0000-4000-8000-000000000e1d";
    return { sessionId, toolUseId: "toolu_em", transcriptPath: writeTranscript(w.home, sessionId, [assistantMessage({ sessionId, model, toolUseIds: ["toolu_em"] })]) };
  };
  assert.equal(agentGate(w, "", null, { parent: parentOf("claude-sonnet-5-5") }), null, "no subagent_type, inherited included parent model");
  assert.equal(agentGate(w, "", null, { parent: parentOf("claude-fable-5-2") })?.code, "billing_blocked", "no subagent_type inherits a blocked parent model");
  assert.equal(agentGate(w, "", null)?.reason, "inherited_parent_unspecified", "the settings model alone does not identify the inherited model");
});

test("managed settings are read with the highest precedence, with the same bounded read; a --settings value Kairo passes is read too", (t) => {
  const w = worldFor(t, { claudeSettings: { model: "sonnet" } });
  const managed = join(w.home, "managed-settings.json");
  writeFileSync(managed, JSON.stringify({ model: "claude-fable-5-2" }));
  assert.equal(claudeLaunchBillingGate({ model: null, inherit: true, env: w.env, cwd: w.project, managedSettingsPath: managed })?.code, "billing_blocked", "managed model wins over the user model");
  writeFileSync(managed, JSON.stringify({ env: { ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-fable-5-2" } }));
  assert.match(claudeLaunchBillingGate({ model: "sonnet", env: w.env, cwd: w.project, managedSettingsPath: managed })?.message ?? "", /sonnet resolves to claude-fable-5-2/);
  const fifo = join(w.home, "managed-fifo.json");
  execFileSync("mkfifo", [fifo]);
  const started = Date.now();
  assert.equal(claudeLaunchBillingGate({ model: "sonnet", env: w.env, cwd: w.project, managedSettingsPath: fifo })?.reason, "claude_settings_unreadable");
  assert.ok(Date.now() - started < 2000, "a FIFO never blocks");
  assert.equal(claudeLaunchBillingGate({ model: "sonnet", env: w.env, cwd: w.project, managedSettingsPath: join(w.home, "absent.json") }), null);
  assert.equal(claudeLaunchBillingGate({ model: null, inherit: true, env: w.env, cwd: w.project, managedSettingsPath: null, settingsFlag: '{"model":"fable"}' })?.code, "billing_blocked", "inline --settings JSON");
  const flagFile = join(w.home, "flag.json");
  writeFileSync(flagFile, JSON.stringify({ env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-fable-5-1" } }));
  assert.equal(claudeLaunchBillingGate({ model: "opus", env: w.env, cwd: w.project, managedSettingsPath: null, settingsFlag: flagFile })?.code, "billing_blocked", "--settings file");
});

test("the default managed settings path is the documented per-platform file", async () => {
  const { managedSettingsPathFor } = await import("../src/global/intelligence/effective-model.js");
  assert.equal(managedSettingsPathFor("darwin"), "/Library/Application Support/ClaudeCode/managed-settings.json");
  assert.equal(managedSettingsPathFor("linux"), "/etc/claude-code/managed-settings.json");
});
