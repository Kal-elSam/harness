# Readable `kairo team default` view

Objective: `kairo team default` prints a short readable team view; the full report moves to `--details`. Branch: integration/mvp; delivery: uncommitted per owner. Runner: node --test.

## Specs

S1. Owner: "esot no sirve, se presenta de una manera horrible sin sentido ni nada, no se entiende absolkutamente nada" (approved the layout with "si"; added "hace falta tambien ver modelso dispnibles por que no se modelso quedaron fuera, cual kairo esta tomando en cosndieracion, los esfuerzos tampoco los veo"). `kairo team default` (human output, no flags) prints ONLY a short readable view built from the same `buildDefaultPreset` result: header `Kairo team (proposed for <host or "this machine"> · providers: ...)`; the four cells (Design, Implementation, Quality, Delivery) with each role as `Role  Model  Provider  effort` (effort = seat configuration effort; reviewer line `(reviews Claude's work)` when independent of the Builder's provider; unseated role `—  no eligible model: <short reason>`); `Status:` line (approved (vN, date) · Kairo is using this team | not approved · run kairo team default approve | approval out of date: <short plain reason>); one `Warning:` line per unseated role; a `Models` block with `Considered` (models with access that passed the generation gate, per provider) and `Left out` (grouped by plain reason: older generation, no access, other classes); then `Approve:  kairo team default approve` and `Details:  kairo team default --details`. No evidence rows, thresholds, TTLs, ranks or signals. No `kairo team edit` line.
S2. `kairo team default --details` prints the current full output unchanged (formatDefaultPreset plus approval line).
S3. `--json` output unchanged. `--level` works with both views. `kairo team default approve` unchanged.
S4. Help text in src/cli.js and the team-cli.js docs updated for `--details`.
S5. Owner: "el acceso es una cosa, pero kairo deberia de no tomarlas ni en consideracion, solo toma versiones actuales". The summary view shows older-generation models nowhere: no "older generation (N): ..." line; a generation-gate exclusion (with or without a `roles` array) and any dated alias of a superseded lineage never appear under "Considered". "Considered" lists only current-generation models per provider. The access lines (for example "access expired (2): ...") stay under a heading "Not available". `--details`, `--json`, selection and the generation gate unchanged.

S6. Owner: "claude-fable-5-1, claude-fable-5 som versioens viejas tambien ya esta fable 5.2" and "ahora, estan ocultas, pero kairo realmetne no las toamra encuenta?".
- S6a. `claude-fable-5-2` (Claude Fable 5.2) is in the documented Claude catalog (src/global/observability/claude-models.js); its access stays whatever the entitlement store says (unverified for a new id), never marked allowed.
- S6b. The summary view never lists a model that has a newer model of the same lineage in the catalog, under Considered or Not available, whatever its access (helper `hasNewerLineageEntry` in generation-competitiveness.js, catalog only, no access proof; used only by the summary). The generation gate's selection is unchanged.
- S6c. The official approval does not go stale by cataloging the new id (approval-policy-stability tests).

S7. Owner: "tamnbien esto que se ve todo mal y dsornado sin etnederse absolutamente nada" (the Kairo pane and the per-prompt team tree: every role "not assigned" with the same long reason, then "No eligible routes"). The pane, the per-prompt table and `kairo team routes` show per role the approved seat's model, provider and effort (Opus 5.5 (Claude, high)) and a short state (`ready`, `blocked: <short reason>`, `no eligible model`); the same long reason appears once as the footer "Roles run when a task is linked (Kairo-Task-Id)."; "not assigned" never appears for a role with an approved seat; the footer replaces "No eligible routes" when the missing task is the only cause; "Running:" and "Verdicts:" lines stay. JSON rows and fingerprints unchanged except one additive `seat` field on official-team rows (display only, not in the fingerprint).

## Tasks

- T1 (S1-S4) inline/delegated writer: status in progress; RED test/team-default-summary.test.js, then implement formatDefaultTeamSummary + `--details` flag.
- T-pane (S7) inline: done. team-routes-view.js (seatDisplay, seatTarget, TASK_LINK_FOOTER, tree), team-plan.js (additive `seat`), register.ts (planTable, noEligibleRoutes). Tests: test/team-routes-readable.test.js (4), register.test.ts (3).

## Log

L1 (2026-12-15) owner request, verbatim: "esot no sirve, se presenta de una manera horrible sin sentido ni nada, no se entiende absolkutamente nada" ... "si" ... "hace falta tambien ver modelso dispnibles por que no se modelso quedaron fuera, cual kairo esta tomando en cosndieracion, los esfuerzos tampoco los veo"

L2 (2026-12-15) defects from the live run of `kairo team default`, plus the approved surface extension (three official-team tests read the default human text and now pass `details: true`, or format the preset with the full formatter):
- D1: `Considered` listed the dated id `claude-haiku-4-5-20251001`. The gate excludes only the undated `claude-haiku-4-5`; the dated snapshot is a catalog alias deduplicated before selection (model-candidate-catalog.js dedupeDatedAliases). The summary now treats a dated id as its undated model: older-generation when that model is, skipped when the undated model is itself listed.
- D2: `Security Reviewer: no eligible model: only older-generation models are left` named the wrong cause. Real cause: the stored approval refuses the candidates for the role (default-team-bootstrap.js:174-190 records each refusal in `proposals` with its policy gap; the selector's own cause for the role is empty, so the fallback in default-preset.js:108 picks the gate with the most models, here generation, 12). The summary now reads `proposals` first: `your approval blocks <models> (not enough evidence)`.

L3 (2026-12-15) owner request, verbatim: "el acceso es una cosa, pero kairo deberia de no tomarlas ni en consideracion, solo toma versiones actuales"
- S5 added above. Closes review findings R2-004 / R3-generation-roles-filter (generation-gate filter required a non-empty `roles` array).

L4 (2026-12-15) owner request, verbatim: "claude-fable-5-1, claude-fable-5 som versioens viejas tambien ya esta fable 5.2" and "ahora, estan ocultas, pero kairo realmetne no las toamra encuenta?"
- S6 added above. Cause: DOCUMENTED_MODELS lacked claude-fable-5-2, so no newer Fable existed in the catalog and the two old ids showed under "Not available". Side effect pinned in tests: claude-fable-5 is now also hidden when claude-fable-5-1 is cataloged.

L5 (2026-12-15) owner request, verbatim: "tamnbien esto que se ve todo mal y dsornado sin etnederse absolutamente nada"
- S7 added above. Cause: a blocked official route has provider/model null, so the pane printed "not assigned" plus the route's long `why` per role. The approved seat (routes carry `officialTeam.seat`) was never surfaced. Wording and names reuse formatDefaultTeamSummary (Opus 5.5, gpt-6.1-terra, Claude/Codex, effort). Model-label regex duplicated in team-routes-view.js because default-preset.js does not export modelLabel (outside this unit's surface).
