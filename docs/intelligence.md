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


## Terminal-execution evidence sources

Terminal execution is scored from the terminal-bench family. Vendor tables live in `src/global/intelligence/official-benchmark-snapshots.js` (Terminal-Bench 4.0 from OpenAI and Anthropic launch pages): always unverified and half weight. The independent Terminal-Bench 4.1 leaderboard at https://www.tbench.ai/ lives in `src/global/intelligence/independent-benchmark-snapshots.js`: hand-curated, one row per model with url, retrieved date, benchmark, version, agent and effort, ingested as verified, non-vendor evidence. Independent rows never go in the vendor file. Team formation ingests both right after the other registry sources (`src/global/team/service.js`).

Version 4.1 ranks in its own cohort and 4.0 in another; both count as the one terminal-bench family, and values from different versions are never blended into one ranking. Refresh rule: both files are updated by hand, the independent one whenever the leaderboard changes (re-fetch the page, update rows, retrieved dates and effort), the vendor one only when a vendor publishes a new table.

## Team formation: role price bands and resource reuse

At healthy quota, a role prefers the provider-relative price band matching its existing role tier: **standard** for Builder, **light** for light work, and **demanding** for demanding roles. The shared catalog price-band helper classifies the complete catalog before role filtering; no model or family name sets a band. Unknown prices stay neutral and a single price level can serve any tier. Role floors, class compatibility, provider access and Reviewer independence remain hard gates.

The capability/cost trade-off runs **inside the preferred band**, not across all qualified resources. When no feasible preferred-band resource exists, spill tries the nearest band first: demanding → standard → light; standard → light → demanding; light → standard → demanding. Cost decides only inside the chosen band; a demanding-band resource is not promoted over a qualified standard-band Builder. Neutral single-price providers compete with the nearest band rather than suppressing it. This replaces the old Builder rule that removed the highest-cost qualified peer even when it was the only standard-band resource. Quota reserve and phase availability are applied before band preference, so cheaper qualified alternatives remain available for dynamic downshifts as quota falls. Under quota pressure, demanding work downshifts to the nearest qualified lower band before cost comparison; it does not jump from demanding to light while standard remains qualified. Fallbacks are resolved from the final selected resource and never list that primary as its own fallback.

A strict pool-scaled resource cap may rise from one to **two for the affected role only** before a primary-capability evidence gap or wrong-band spill: a resource already holding one role can take another when it has the primary evidence and clears the role floor. When the role's price band or reserve pressure holds no measured resource but every candidate with room has a relative primary-capability gap, the same two-role widening applies: measured evidence outranks the price band and reserve pressure, so formation seats the measured resource instead of a gap seat that activation would refuse. This does not enable a third role, relax Reviewer independence, admit an incompatible class or bypass access checks. The legacy non-strict scaled cap and its existing overflow behavior are unchanged.

Before returning the team, **measured Builder evidence outranks price band** when a light seat's resource improves the seated Builder's fit by at least `BUILDER_FIT_MARGIN` (0.05). Below that margin, or when either fit is unmeasurable, band preference remains unchanged and no exchange occurs. After the Builder moves, light work first applies the same quota-reserve and availability filters as ordinary selection, excluding exhausted resources and preferring known healthy quota, then takes the cheapest floor-qualified resource with room, counting a second role as room (at most two), including the new Builder resource when hard constraints allow. It does not automatically take the former Builder resource; that resource is the fallback only when no priced qualified resource with room is available. Raising the light role's band is no longer forbidden. The narrower protection remains: never seat light work on its provider's maximum-price resource while a cheaper qualified resource has room. Every reassignment preserves class/access constraints, Builder provider unity, independent review, evidence guards and phase workload limits. Selection evidence rebuilds the exchanged seats' reason kind, reserve explanation and occupancy snapshots for their final resources. Any prior cap overflow is retained explicitly as pre-exchange history. A reuse explanation requires a resource already holding one role and preserves any strict-cap explanation. `classReason` describes only the demanding-class guard, never price-band preference.

A read-only cost-only counterfactual preserves the historical reason text when the selected resource is unchanged; it never supplies an executable assignment. Price-band explanations appear in `selection.bandReason` only when the preferred band changed that cost-only pick. Changed exchange seats use rebuilt explanations; a seat already using the same resource in the counterfactual retains its exact historical reason, even when another seat participates in an exchange. This adds an explanation-only formation pass; scores, coverage and fallback identities still come from the actual assignment.

## Team formation: evidence gap marker

A role's **primary capabilities** are the highest-weighted entries among its original required capabilities in the role's `metricWeights` (before any pool-aware demotion); when several share the top weight, all of them are primary. A model has an **evidence gap** for a role when it has no usable recognized measurement (canonical, supplementary or the composite fallback metric) in one of those primary capabilities. Measured telemetry does not clear a gap; only that evidence or a validated local role probe does.

There are two kinds of gap, decided per capability from every scored model of the selection, whether or not it is eligible, enabled or seatable (provider selection, eligibility, bands, phases, the class restriction and the model cap cannot shrink that set):

- **Relative**: at least one model has evidence in that capability and the seated candidate does not, so the capability is measurable. This holds even when no eligible alternative with the evidence exists (for example its provider is disabled). It requires the seat-specific acknowledgement or a validated local proof before approval.
- **Unmeasured**: no model at all has evidence in that capability (no source measures it, for example `instructionFollowing`). It is shown on the seat and requires nothing: approval, routing, launch-ledger checks and an automatic re-form treat the seat as unmarked. A capability nobody has cannot distinguish candidates, so it never excludes one. Exclusion, feasibility and the lookahead still use the assignment candidates only, and the guard never excludes a candidate when no floor-qualified candidate without a relative gap is feasible.

A seat with gaps of both kinds reports the relative one; its reason names every primary capability without evidence with its kind.

The selector treats a gap as follows:

- A resource with primary-capability evidence may take a second role before a role is given a relative gap, subject to the bounded reuse rule above. A candidate with a relative gap is excluded from a role only when another floor-qualified candidate without a relative gap stays feasible for that role under reviewer independence, Builder provider unity, the frontier class restriction and the model cap. The guard never removes the only feasible independent reviewer, and a Builder candidate with a gap is kept when excluding it would leave a later independent-review role without a qualified candidate on another provider. Excluded candidates stay in `selection.evaluated` with `blockedBy: "evidence_gap"` and the capability.
- Otherwise the candidate stays eligible and the seat carries `evidenceGap: { role, capability, kind, reason }` in the team output (`kind` is `relative` or `unmeasured`). The marker appears only on affected seats and rows; `kairo team show` prints `(evidence gap: <capability>)` with the reason for a relative gap and `(unmeasured: <capability>)` with `no evidence source measures <capability>; seat not backed by evidence in it` for an unmeasured one. A team without gaps is unchanged.
- After the coordinated assignment and the Builder/light exchange, a gap repair pass (at most two passes over the team) seats a floor-qualified measured resource on a remaining gap seat, first into a free seat, otherwise by moving one of its two seats to a floor-qualified replacement without a relative gap (smallest measured-fit drop, then price band of that seat's tier, then list price). Reviewer independence, Builder provider unity, class restriction, quota availability, phase workload and the two-role limit stay hard; when no such replacement exists the gap stays and `kairo team analyze` warns. Changed seats are rebuilt through `buildSelectionEvidence` with an `Evidence gap repair:` reason. The repair takes its class restriction from the same gap-free list the guard uses. A repaired seat's reason reports incomplete evidence only for signals its new resource still lacks, and its own resource carries no `blockedBy` marker in `selection.evaluated`.
- A seat with a relative marker is never reported as capability verified. Approval (`assertCompatibleProjectTeam`) accepts it only through a seat-specific acknowledgement or a validated local role probe. An acknowledgement is not recorded as benchmark verification. A seat with an unmeasured marker behaves as an unmarked seat for these checks.
- A stored, already approved team keeps its seats as written until it is rebuilt; reading it never adds or removes a marker.

## Team formation: the standard team

Kairo ships a **standard team** inside the package (`src/global/intelligence/standard-team.json`). It is a set of role-keyed, versioned and dated ordered preference lists of models, one list per role of the role registry. It holds Kairo's own selection only: no scores, no benchmark names and no third-party data. The Kairo maintainers rebuild it from their own evidence at each release; a newer Kairo release can therefore ship a newer list.

**When it acts.** Only for a role that has no usable evidence assignment: no candidate at all (for example with no OpenRouter key and no snapshot), an independent-review role that evidence cannot seat on a provider other than the Builders, or a role whose evidence primary is not available. Standard candidates are fallback candidates inside the same coordinated assignment, so the remaining-role feasibility, the model cap reservation, reviewer independence and the Builder provider logic decide for evidence and standard candidates together. A role that evidence really seats, including a below-floor or independence-ladder seat that is available, never receives a standard candidate, and a selection where evidence seats every role is unchanged.

**Frontier class (S9).** A priced resource is frontier only when its input plus output list price per million tokens equals its provider's highest known price level and that provider has at least two distinct levels. Every resource tied at the maximum is frontier; a single-level provider has none. This replaces the general intelligence-index cutoff for priced resources: a high index does not exclude a mid-price resource from labor, and a low index does not admit a top-price resource to labor or cell leadership. Authority still requires frontier; the role classes and compatibility reason codes are unchanged.

Classification uses the full provider catalog, not the user's enabled or qualified subset. Catalog prices override matching rows in the shipped `FRONTIER_PRICE_REFERENCE` table (`provider-list-price-2026-11-14/v1`, `frontier-reference.js`); missing rows/prices retain the reference context, including superseded generations at their own price levels. When neither source prices the resource, the existing index cutoff and unscored behavior remain unchanged. API list price defines this class, not subscription quota cost. Capability floors and evidence guards remain separate qualification checks.

An approved assignment whose eligibility changes is not rewritten. Read-time migration marks it for re-approval with a `catalog_price_position` reason and names `kairo team rebuild`; automatic structural reform preserves that approved team instead of silently replacing its seats.

**How it picks.** Standard candidates are considered only for a role that evidence cannot seat with a usable assignment; a usable evidence seat is never replaced. The models the user really has are taken in list order. A listed model the user cannot access (not in the selection, or its provider not eligible) is skipped for the next one. Standard candidates take part in the same coordinated assignment as evidence candidates, so the usual rules still hold: role class and frontier restrictions, reviewer independence from the Builder providers, Builder provider unity (a standard Builder is chosen so that every independent-review role keeps a provider of its own) and the model cap. A standard candidate may be seated although its fit does not reach the role floor when evidence cannot judge it for the role: it has no evidence, or it lacks evidence in at least one primary capability of the role. A model that evidence did judge is never rescued: when it has evidence in every primary capability of the role and its fit is below the role floor, it is not a standard candidate for that role, the role stays blocked, and the diagnosis says the candidates were measured below the floor. When no accessible standard candidate satisfies the rules, the role is reported with the actual reason: `No accessible standard candidate exists for <role>.` followed by either that none of the listed models is accessible, or the rule every accessible candidate breaks (provider independence, Builder provider unity, role class restriction). A missing review role raises the existing independence failure with that text; any other role stays in the unseated roles with it.

**How a seat is marked.** A standard seat carries `standard: { version, generatedAt }` (the list it came from) and never an `evidenceGap`. `kairo team show` prints the suffix `(standard, provisional)` on the row and one line, `<Role>: standard team list <version> (<generatedAt>); seat not backed by evidence`. Rows without the marker are unchanged.

**How it is approved.** A standard seat is never reported as capability verified, and it needs no seat-specific acknowledgement or local probe: the normal team approval, routing, the launch decision (its own model stays qualified in the routing cache), the launch ledger and an automatic re-form accept it, like an unmeasured evidence gap. One predicate decides this (`seatNeedsCapabilityAcknowledgement` in `role-aptitude-selection.js`); a non-standard unscored model is still refused as before.

**Lifecycle.** The list is read when a team is built or rebuilt. An approved team is never changed by a newer list; the seat stores the list version it came from, and the next rebuild picks up the newer list.

**Refreshing the list (maintainers).** `scripts/build-standard-team.mjs` builds the lists offline and deterministically from an Artificial Analysis snapshot (the format of `model-intelligence.json`), an OpenRouter benchmarks file (the raw response with a `data` array, or the stored snapshot with `rows`) and a catalog of candidate models (`{ "<adapterId>": ["<modelId>", ...] }`; the built-in catalog lists the current Claude and Codex models). Per role it orders the class-compatible catalog models in tiers. Tier A holds models with evidence in every primary capability whose fit reaches the role floor. Inside tier A, execution roles are ordered cheapest first by the efficient builder's own cost measure, so the default saves quota, then higher fit, then catalog order. Roles the registry marks as cell lead or independent review are ordered inside tier A by the Artificial Analysis intelligence index, highest first, then fit, then cost, with models without an index after the indexed ones, because role fit is not comparable across model generations. The authority role is ordered by fit alone. Tier B holds models with a computed fit that does not qualify, models without a gap before models with one (then the same order). Tier C holds models with no usable fit (cheapest first, unknown cost last, then catalog order). The catalog order, current generation first, is the last tie-break. A frontier model is never listed for a labor role or cell lead; in other lists frontier entries follow every non-frontier entry across evidence tiers. It prints the JSON and writes `standard-team.json` only with `--write`:

```
node scripts/build-standard-team.mjs --aa <model-intelligence.json> --openrouter <benchmarks.json> --version 2026.11.14 --write
```

When raw evidence is unavailable, a class-only refresh preserves maintained preference order, removes incompatible entries and moves frontier entries last. It adds no candidates and invents no fit or score; adding newly eligible resources still requires the evidence build above. Do not combine this mode with `--aa`, `--openrouter` or `--catalog`.

```bash
node scripts/build-standard-team.mjs --reclassify src/global/intelligence/standard-team.json --version 2026.11.14.price-position.1 --write
```


The generated date defaults to the snapshot's `fetchedAt` (override with `--generated-at`), so the same inputs always give the same file. The script never uses the network.
