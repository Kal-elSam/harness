# Common model catalog (`kairo.catalog-snapshot/v1`)

Provider-agnostic discovery layer. It records which model ids exist and how we
know, detects new models and access changes, and leaves a notice. It never
promotes a discovered model, never qualifies one, never probes, and never edits
an approved team.

Code: `src/global/catalog/`. Tests: `test/catalog-*.test.js`.

## Contract

Snapshot: `{schema, provider, adapter, sourceId, fetchedAt, adapterVersion, cliVersion?, digest, models[], rejectedHints?[]}`.
`digest` is the sha256 of the canonical JSON of the models sorted by id, with
timestamps excluded, so two snapshots with the same content have the same digest.
`rejectedHints` is outside the digest (it holds records, not models); see
"Hint rules" below. Both new fields are additive: the schema stays
`kairo.catalog-snapshot/v1`, and a snapshot written before them still loads with
its digest verified.

Model entry: `{id, displayName?, family, generation, aliases[], capabilities?, existence, access, evidenceRefs[], idDerived?, launchable, probePolicy?, hintClass?, observation?}`.

| Field | Values |
| --- | --- |
| `existence` | `hint` (derived from a public listing), `documented` (static list), `observed` (a real run reported it) |
| `access` | `unverified`, `allowed`, `denied`, `probe_timeout`, `stale` |
| `probePolicy` | `owner_consent` for frontier or credit-billing families (Claude: `fable`). The catalog never probes them. |
| `hintClass` | Only on `hint` entries: `current` or `legacy` (see "Hint rules"). A record; readers recompute it. |
| `observation` | Additive, only when a host run was observed: `{source: "client", attestation: "none", grant: "observed_verified" \| "none", reasons?[]}` (see "Observations"). |

`access` is defined in this contract. The entitlement store's states are mapped
onto it at integration time; nothing here imports them.

`launchable` is derived, never trusted from input: false for a `hint`, true only
when `access` is `allowed` on a documented or observed id. Qualification is not
stored here and is still required before routing.

`evidenceRefs` are pointers `{source, slug, fetchedAt}` only. Benchmark numbers,
account emails and secrets are never copied; every free-text field is checked
and an email or secret-looking value is dropped.

### Discovery state (derived, never stored)

| State | When |
| --- | --- |
| `discovered` | `hint` with `unverified` access |
| `listed` | `documented` or `observed` with `unverified` access |
| `access_verified` | access `allowed` |
| `access_denied` | access `denied` |
| `probe_timeout` | access `probe_timeout` |
| `stale` | access `stale` |

## Hint rules (`hint-policy.js`, `adapters/claude-discovery.js`)

A hint is a pointer from a public listing. It never grants access, aptitude or
launchability, and an external hint never replaces the entitlement store, a real
run or an owner decision.

**Derivation.** `deriveHintId(slug)` reads both slug orders with one parser:
family-first (`claude-sonnet-4-5`, `claude-opus-5`) and generation-first
(`claude-3-5-sonnet`, `claude-4-sonnet`, `anthropic/claude-3.5-sonnet`). A provider
prefix, a `:variant` tail, an 8-digit date, `-reasoning` and the shared effort
suffixes are stripped; dots become dashes. A generation is a one-digit major with
an optional one-digit minor behind a separator (`3-5` becomes `claude-sonnet-3-5`;
a `0` minor is dropped, `4-0` is `4`). The id is then checked against the strict
shape `^claude-(opus|sonnet|haiku|fable)-[1-9](-\d)?$` and against `resolveLineage`;
a hint id is never dated. Anything else is not guessed.

**Ambiguity.** A digit run of two or more (`claude-35-sonnet`, `claude-sonnet-45`)
could be 3.5 or 35, so it produces no id. It is recorded as a rejected hint with
reason `ambiguous_generation`; a claude-looking slug of another shape (`claude-instant`,
`claude-opus-4-6-adaptive`) is recorded with `unrecognized_shape`. Non-claude slugs
are ignored. `claude-sonnet-35` can no longer appear.

**Records.** Rejected slugs live in the snapshot as `rejectedHints[]`:
`{source, slug, fetchedAt, reason}`. They are evidence pointers only (bounded to 200,
unique per source and slug, never a model id, never a candidate). The field is
omitted when empty.

**Classes.** Relative to the newest documented (or observed) generation of the
same family in the same snapshot:

| Class | Meaning |
| --- | --- |
| `current` | generation at or above that reference, or a family with no documented model (for example `claude-fable-5-2` while `claude-fable-5-1` is the newest documented Fable) |
| `legacy` | an older generation (`claude-sonnet-4-5` next to `claude-sonnet-5-5`): valid, kept as history, never discarded only for being old |
| `uncertain` | malformed or ambiguous: a record, never a candidate |

`merge.js` stamps `hintClass` (`current`/`legacy`) on stored hint entries and drops a
hint whose id is not well-formed. The view recomputes the class from the model set,
so an older snapshot reads like a new one: a malformed hint-only id in an old
snapshot (such as `claude-sonnet-35`) is shown as an `uncertain` record with reason
`malformed_id`, while the stored file is left untouched.

**Access.** A hint-only id stays `access: unverified`, `launchable: false`, whatever
the injected access map says (the map entry is ignored for it). It earns access only
once the id is documented or observed.

**Owner consent.** Fable keeps `probePolicy: owner_consent` even when the access
store says `allowed` (`claude-fable-5-1` is `allowed` in the real store): `allowed` is
access evidence, not consent to probe. The policy is derived from the id's family token (any whole segment, see the observation rule 6) when an
entry carries none, and `kairo team catalog` says "owner consent required before any probe".

`newerGenerationDetected` (diff) counts only `current` hints: a legacy or uncertain
hint never moves the reference generation.

## Freshness (`ttl.js`)

Applied when a snapshot is built and again when it is read; never written back alone.

- Hint sources go stale at 3x their fetch window (Artificial Analysis 6h, OpenRouter 24h). Any fresh hint source keeps the candidate alive.
- `access: allowed` follows the 7-day entitlement TTL (constant; the entitlement code owns the real value and both must stay equal). Undated proof fails closed to `stale`.
- `probe_timeout` lasts 30 minutes, then reads as `unverified` (C0 owns the real value; both must stay equal).
- Observed existence never expires (it is carried forward from the previous snapshot with its run evidence, re-judged on every merge); observed access can go `stale`. Documented existence never expires.
- A run ref the merge marked `verified: false` (a non-granting observation) never dates access: it cannot extend a map entry's 7 days.

## Observations (client-reported, non-granting by default)

An observation is a fact a host process stated about one of its own runs: the Claude Code
`system/init` event, the assistant `message.model` and the result `modelUsage` keys. It
is a **client observation**. It proves the id exists and was served to someone; it is not
access. Three notions stay separate:

| Notion | Where it lives | Today |
| --- | --- | --- |
| client observation | run refs (`stream_init`, `modelUsage`) and `observation` | the host's own statement |
| provider attestation | `observation.attestation` | always `"none"`: no independent server statement exists |
| probe-confirmed access | the injected access map (the entitlement store: probe results bound to subscription type and account fingerprint) | only source of `allowed` besides a verified observation |

A run may produce `access: allowed` (`observation.grant: "observed_verified"`) only when
ALL of these hold, judged at merge time with the injected `accountBinding`
(`{accountFingerprint, subscriptionType}` of the account in use):

1. the requested id is the explicit full model id, not an alias or context-window marker, and the merged id itself is a full `claude-...` id that is not a `-latest` marker (`alias_requested`; an id `opus` with a run that requested `opus` is refused too);
2. the run refs carry the same `accountFingerprint` and `subscriptionType` as the account in use (`account_unbound`, `account_mismatch`); without an `accountBinding` no observation ever grants, and a subscription type missing on the run or on the account (two nulls included) is `account_unbound`, never a match;
3. identity is consistent: the `stream_init` and `modelUsage` refs of the same run both carry `identityStatus: "client_reported_consistent"` (init, assistant message and result `modelUsage` all report that one id; the word is the strict multi-source vocabulary of `role-aptitude-evidence.js`). Still client-reported (`identity_unconfirmed`);
4. provenance: `runRef` and `observedAt` are present and `observedAt` is not ahead of the merge clock by more than the clock-skew tolerance `OBSERVED_AT_FUTURE_TOLERANCE_MS` (60 seconds, exported by `merge.js`; beyond it `provenance_missing`);
5. freshness: `observedAt` is within the 7-day entitlement TTL (`stale`);
6. the id has no `owner_consent` policy (`owner_consent`). The policy fails closed: an id is a credit-billing id when the lineage family is one OR when any whole segment of the normalized id (split on every non-alphanumeric character) or the entry's own family name is a family of `FRONTIER_CREDIT_FAMILIES` (today `fable`). So `claude-fable-latest`, `claude-fable-preview`, `claude-fable-5.2` and `claude-fable-5-5-beta` are owner-consent ids even though the lineage parser cannot read them. Such an id is never made launchable or probed by an observation, nor by quota or benchmark availability;
7. no map entry says otherwise: a `denied` or `probe_timeout` entry always wins, an undated entry is the explicit statement, and any other entry wins unless the observation is strictly newer (`access_map_wins`).

When any condition fails the id stays `access: unverified`, the observation is kept as
non-granting evidence (`existence: observed`), and `observation.reasons` lists the codes
above (sorted, codes only, never free text); the run refs carry `verified: false`.
Run refs carry additive provenance only on run sources: `runRef`, `requestedId`,
`accountFingerprint` (the one-way hash of `account-fingerprint.js`, never an email),
`subscriptionType`, `identityStatus`. Snapshots written before these fields existed still
load; their `allowed` access still expires by TTL, and the next merge re-judges the
carried run under this rule.

The ledger field `observedModelId` (`effective-launch.js`, source `unspecified`, no
`observedAt`, run reference or account fingerprint) can never satisfy these conditions.
Earlier host observations (for example of `claude-opus-5-5` through the `opus` alias)
are not promoted: they stay unverified until a run with full provenance exists.

## Storage (`store.js`)

Under `catalogDir` (`~/.harness/catalog`), per provider:

```
<provider>/current.json
<provider>/history/<fetchedAt>-<digest8>.json   last 20, "<fetchedAt>" has ":" and "." replaced by "-"
<provider>/changes.jsonl                         change log, last 500 entries
<provider>/pending-reevaluation.json             pending notice
```

Writes are atomic and serialized by a lock directory with stale-lock recovery.
A snapshot above 256 KB is refused. Reads return `null` for a missing, oversized,
corrupt, foreign-schema or digest-mismatched file.

## Diff (`diff.js`)

`diffSnapshots(current, history)` returns `{initial, fromDigest, toDigest, added, removed, accessChanged, aliasChanged, newerGenerationDetected, coverageChanged}`.

- The first snapshot is an `initial` baseline: it raises no notice.
- `removed` only after 2 consecutive successful snapshots of the same `sourceId` lack the id. It is never derived from a failed fetch (a failure stores no snapshot) or from a hint disappearing.
- `newerGenerationDetected` reuses `resolveLineage` from `model-candidate-catalog.js` and considers documented and observed ids plus `current` hints only (see "Hint rules").

## Change notice (`notice.js`)

A change appends one line to `changes.jsonl` and creates or updates
`pending-reevaluation.json`. Approved teams are never modified. The notice is
removed only by `clearPendingReevaluation()` (API) or by acknowledging it with
`kairo team catalog --ack` (`acknowledgePendingReevaluation()`).
`acknowledgePendingReevaluation(home, provider, { digest })` clears the notice
only when `digest` equals the notice's current `toDigest` (re-checked under the
catalog lock; otherwise `digest_mismatch`, nothing changes), appends one
`kairo.catalog-ack/v1` line (`at`, `digest`, `fromDigest`, `changeCount`,
`firstDetectedAt`) to `changes.jsonl` and removes `pending-reevaluation.json`.
It never deletes change lines or snapshots, and acks are not changes
(`readCatalogChanges` skips them; `readCatalogAcks` lists them). A later catalog
change creates a fresh notice with its own `firstDetectedAt` and `changeCount`. `readCatalogChanges(home, provider, sinceDigest)` returns the entries after that digest (all entries when it is unknown).

## Claude adapter (`adapters/claude-discovery.js`)

Three offline sources, read from local caches or injected readers (cache-only defaults, a fetch that throws):

1. hint: Artificial Analysis slugs (`claude-fable-5-2`, `-high`, `-low`, ...) and OpenRouter permaslugs (`anthropic/claude-fable-5.2-20261109`) become the undated id `claude-fable-5-2`, under the strict rules in "Hint rules". Dated ids are never emitted. New generations appear without editing `DOCUMENTED_MODELS`. Slugs that cannot safely become an id are returned as `rejectedHints`.
2. documented: `readClaudeModels()` wrapped as-is.
3. observed: `parseObservedModels(events, ctx)` parses stream-json (`system/init`, assistant `message.model`, result `modelUsage` keys) into `{requestedId, servedId, source, observedAt, runRef, accountFingerprint, subscriptionType, identityStatus}`; the provenance fields are whatever the caller supplies (null when absent) and `identityStatus` is the strict multi-source status. See "Observations": these are client-reported and non-granting unless every condition holds.

`refreshClaudeCatalog` (`refresh.js`) runs one offline refresh and writes only under the catalog directory. `readClaudeCatalog` (`adapters/claude-compat.js`) returns `{models, candidates, hints, snapshot}`: `models` holds documented and observed ids; `hints` is `{current, legacy, uncertain}` (hint entries with `hintClass`, and records for `uncertain`); `candidates` is `current` + `legacy` for older readers. A consumer of the model list never launches or shows a hint-only id. `readClaudeModels()` is unchanged.

## Integration

- **Refresh.** `service.refreshRoutingInputs` (behind `kairo team route --refresh`) calls `refreshCatalogForRouting` (`routing-refresh.js`) right after the routing snapshot is read. It writes only under the catalog directory. Any error is caught: the result then carries `catalogRefresh: {state: "failed", reason}` (a reason code, never a message) and the routing refresh continues unchanged. A recorded change adds `catalogRefresh: {state: "written", changed: true, digest}`. A clean or baseline refresh, and an unreadable documented list (`no_documented_models`), add nothing, so the result keeps its previous shape.
- **Access mapping** (`entitlement-map.js`). The resolved entitlement view (C0) becomes the injected `accessMap`: `allowed` -> `allowed`, `denied` -> `denied`, `unverified` with `evidenceState: probe_timeout` -> `probe_timeout`. Never-tested, expired and temporary-limit states are left out (they read as `unverified`); evidence without a usable time is not mapped. `stale` is only ever derived by the TTL. The mapper imports the store's vocabulary constants and nothing else.
- **Notice.** While `pending-reevaluation.json` exists, `team route --refresh` prints one `Model catalog changed (claude): ...; approved teams unchanged. Run kairo team catalog to review.` line and the JSON adds `catalogReevaluation`. `kairo team route` without `--refresh`, `team providers` and every other command are unchanged. `kairo team catalog --ack` acknowledges it (see below); until then the line repeats on every `--refresh`.
- **Read command.** `kairo team catalog [--json] [--provider claude]` (`report.js`, `catalog-cli.js`) prints the merged view in separate groups: launchable models, models listed but not launchable, current hint candidates (discovered, not routable), legacy hints (older generations, valid history), uncertain hints (records with a reason, never candidates), per-model `existence`, `access`, `discoveryState` and `probePolicy`, the last diff and the pending notice. Read-only: no refresh, probe, fetch or write.
- **Acknowledge.** `kairo team catalog --ack [--json] [--provider claude]` acknowledges the pending notice by its digest: it appends one ack line to `changes.jsonl` and removes `pending-reevaluation.json`, so `team route --refresh` stops printing the notice line. It prints what was acknowledged (changes, first detection, short digest), keeps all change history and snapshots, never probes, fetches or reads models, and never touches teams, strategy or approval files. With nothing pending it prints `No pending re-evaluation notice to acknowledge (claude).` and exits 0, so it is idempotent. If the notice changed between reading and clearing, it refuses (exit 1) and leaves the notice in place. A catalog change after the ack raises a new notice.
- **Not wired into routing.** Hint candidates reach no routing candidate catalog, router pool or `team providers` row. `readClaudeModels()` consumers are untouched.

## Deferred

- Feeding hint candidates into routing: `buildCompleteCandidateCatalog` (`model-candidate-catalog.js`) would have to take the catalog view's candidates as its `newerGenerationKnown` input (and keep them non-routable until qualified), which needs an explicit qualification and approval path first.
- Feeding real runs into the observed parser (C2 owns the invoke path). `observationsFromRows` has no caller today; a caller must supply `runRef`, `observedAt`, the account fingerprint and `accountBinding` for an observation to count as access.
- Adapters for Codex, OpenCode and Cursor.
