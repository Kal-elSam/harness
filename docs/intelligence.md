# Intelligence layer

Kairo owns **Harness Engineering** governance: compile relevant project context, route to a backend, and require human confirmation for cloud transmission. It does not store credentials and never reads OpenCode `auth.json`.

**0.8.0 freeze:** intelligence routing does **not** feed the Gentle workflow
section of `kairo control-plane`. Methodology, SDD, and `next_transition`
stay Gentle’s — see [Gentle companion boundary](gentle-companion.md).

| Backend | Detection | Invoke |
|---|---|---|
| Ollama | `GET $OLLAMA_HOST/api/tags` (default `http://127.0.0.1:11434`) | Local chat |
| OpenCode Go | `OPENCODE_API_KEY` → `https://opencode.ai/zen/go/v1` | Chat Completions (subscription labels; entitlement unverified from key alone) |
| OpenCode Zen | `OPENCODE_API_KEY` → `https://opencode.ai/zen/v1` | Chat Completions + Responses (credits; never auto-spent from Go failures) |
| OpenCode CLI (`opencode`) | CLI installed + `opencode auth list` providers | `opencode run --format json --model` with an analysis-only preamble (not a universal non-mutation guarantee) |
| OpenRouter | `OPENROUTER_API_KEY` in env | `openrouter/free` after `--cloud-consent` + `--yes` |
| Custom HTTP | Profile `customProviders` (`baseUrl`, `modelId`, optional local-only `apiKeyEnv`) | OpenAI-compatible `/chat/completions` |

Routing order: ephemeral CLI `--backend`/`--model` → profile override → Ollama → OpenCode Go → OpenCode Zen → OpenRouter free → diagnostics. OpenCode CLI runtime is override-only (not auto-routed).

```bash
export OPENCODE_API_KEY=...   # env only; never persisted by Kairo
kairo intelligence status --json
kairo intelligence models --backend opencode-go
kairo intelligence route --backend opencode-go --model kimi-k2.7-code --cloud-consent
kairo intelligence ask --prompt "Summarize risks" --backend opencode --model opencode/claude-haiku-4-5 --cloud-consent --yes
```

Detection states stay differentiated: configured ≠ authenticated ≠ entitlement ≠ balance. An API key means a credential is present, not that login, subscription, or spend was verified.

Private paths (`.env`, secrets, keys) are excluded from context packs unless `--include-private`.
Remote custom providers require explicit cloud consent and cannot receive an `apiKeyEnv` credential in 0.2.0; use a built-in provider or a local custom endpoint for env-backed authentication.


## Team formation: evidence gap marker

A role's **primary capabilities** are the highest-weighted entries among its original required capabilities in the role's `metricWeights` (before any pool-aware demotion); when several share the top weight, all of them are primary. A model has an **evidence gap** for a role when it has no usable recognized measurement (canonical, supplementary or the composite fallback metric) in one of those primary capabilities. Measured telemetry does not clear a gap; only that evidence or a validated local role probe does.

There are two kinds of gap, decided per capability from every scored model of the selection, whether or not it is eligible, enabled or seatable (provider selection, eligibility, bands, phases, the class restriction and the model cap cannot shrink that set):

- **Relative**: at least one model has evidence in that capability and the seated candidate does not, so the capability is measurable. This holds even when no eligible alternative with the evidence exists (for example its provider is disabled). It requires the seat-specific acknowledgement or a validated local proof before approval.
- **Unmeasured**: no model at all has evidence in that capability (no source measures it, for example `instructionFollowing`). It is shown on the seat and requires nothing: approval, routing, launch-ledger checks and an automatic re-form treat the seat as unmarked. A capability nobody has cannot distinguish candidates, so it never excludes one. Exclusion, feasibility and the lookahead still use the assignment candidates only, and the guard never excludes a candidate when no floor-qualified candidate without a relative gap is feasible.

A seat with gaps of both kinds reports the relative one; its reason names every primary capability without evidence with its kind.

The selector treats a gap as follows:

- A candidate with a relative gap is excluded from a role only when another floor-qualified candidate without a relative gap stays feasible for that role under reviewer independence, Builder provider unity, the frontier class restriction and the model cap. The guard never removes the only feasible independent reviewer, and a Builder candidate with a gap is kept when excluding it would leave a later independent-review role without a qualified candidate on another provider. Excluded candidates stay in `selection.evaluated` with `blockedBy: "evidence_gap"` and the capability.
- Otherwise the candidate stays eligible and the seat carries `evidenceGap: { role, capability, kind, reason }` in the team output (`kind` is `relative` or `unmeasured`). The marker appears only on affected seats and rows; `kairo team show` prints `(evidence gap: <capability>)` with the reason for a relative gap and `(unmeasured: <capability>)` with `no evidence source measures <capability>; seat not backed by evidence in it` for an unmeasured one. A team without gaps is unchanged.
- A seat with a relative marker is never reported as capability verified. Approval (`assertCompatibleProjectTeam`) accepts it only through a seat-specific acknowledgement or a validated local role probe. An acknowledgement is not recorded as benchmark verification. A seat with an unmeasured marker behaves as an unmarked seat for these checks.
- A stored, already approved team keeps its seats as written until it is rebuilt; reading it never adds or removes a marker.
