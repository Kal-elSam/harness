# Beta defect fixes

Objective: the last functional corrections for candidate 0.37.0-beta.1, findings 8, 2 and 5. Branch `fix/beta-defects` from `release/v0.37.0` at 0b5dac21e, delivery by local integration only.
Test runner: `node --test <file>`, focused files, no full suite until the final frozen candidate.

## Specs

- S1 (finding 8, BLOCKER) "Preservar la selección explícita":
  - "Instalación nueva: sdd-core deshabilitado por defecto."
  - "Instalación existente con SDD seleccionado explícitamente: conservar esa selección."
  - "Instalación donde se ejecutó retire: mantener SDD retirado."
  - "--components explícito: respetar la selección solicitada."
  - "setup y install no deben cambiar silenciosamente el estado guardado."
  - "No convertir esto en una reactivación automática de SDD."
  - Design (orchestrator):
    - R1.1 When install or setup runs with NO explicit component selection (no `--components`, no `--no-default-components`, and the programmatic `components` argument is null or undefined) and a valid saved state exists, the target components are the saved selection of that state, exactly: nothing added, nothing removed. The catalog defaults apply only when there is no saved state (a new install).
    - R1.2 An explicit selection (`--components ...`, `--no-default-components`, or a programmatic list) is honored exactly as today, on a new or an existing install.
    - R1.3 An install where sdd-core was retired (or never selected) stays without sdd-core after a plain install or setup: no skill file, no SDD Core section, no `components/sdd-core` asset is created.
    - R1.4 Reuse the one place that already resolves the saved selection for sync (`getInstalledComponentIds` in `src/global/state-migration.js`, used by `updateGlobalHarness`) and the one resolver `resolveTargetComponents`; no second source of defaults, no second way to read the saved selection. Every entry point that installs goes through the same rule: the `install` command, the plain `setup` flow (`runSetupBootstrap` / `runHarnessSetup`), the guided or wizard setup, and their previews and dry-runs (the preview shows the selection that will actually be applied).
    - R1.5 The output keeps its current form and now names the selection that is applied; no new prompt, no new flag.
- S2 (finding 2, BLOCKER) "Dry-run equivalente al plan real":
  - "La salida en texto y JSON debe mostrar las operaciones pendientes de SDD: archivos por crear, reparar, conservar por conflicto y demás resultados que correspondan."
  - "Debe conservarse la semántica actual del código de salida, salvo que las pruebas demuestren un contrato distinto."
  - "Invariante obligatoria: ningún efecto de sync --yes debe quedar oculto en su dry-run equivalente, bajo el mismo estado inicial."
  - Design (orchestrator):
    - R2.1 `sync --dry-run`, text and `--json`: when the SDD lifecycle has pending work, show the counts per action (create, update, conflict kept, unchanged) and, per file, its home-relative path and action for every file that is not unchanged. Text output must not say or imply that nothing will change when SDD operations are pending (for example `Drift detected: no` followed by nothing, or "already in sync").
    - R2.2 `sync --yes`, text and `--json`: report what was done to SDD files with the same shape (created, updated, kept by conflict), and name the receipt that was written.
    - R2.3 The dry-run states, in one line, the records the applied run will write when it will write them (state, history, the SDD receipt, backups), so that no write of the applied run is hidden.
    - R2.4 Invariant, pinned by a test over several initial states: every file that `sync --yes` creates, modifies or deletes from a given initial state is announced by the dry-run from the same initial state (per file for SDD skill files, component assets and managed config files; by the records line for state, history, receipts and backups). States: clean install; SDD skill folders moved away; one SDD skill file deleted; one SDD skill file edited by the user; a managed block edited; a component asset deleted.
    - R2.5 Exit codes do not change: pin the current exit code of `sync --dry-run` in each of those states before changing the output, and keep them.
    - R2.6 The `diff` command is the other preview of the same plan: if it is built from the same result object, list the pending SDD operations as planned changes too; if that needs more than passing the plan through, change nothing there and report it.
- S3 (finding 5, KNOWN_DEBT, fixed with the same change) "Diagnóstico de conflictos":
  - "Agregar una advertencia clara cuando un archivo existente no pueda instalarse o actualizarse por conflicto."
  - "Debe identificar el recurso afectado y aclarar que se conservó sin modificar. Mantener el resultado también en la salida estructurada."
  - "No sobrescribir archivos ni ampliar las reglas de propiedad."
  - Design (orchestrator):
    - R3.1 When an install, setup, sync or upgrade run leaves one or more existing SDD files untouched because of a conflict, print a warning that names each kept file (home-relative path), says it was kept unmodified, and says how to inspect or resolve it (`kairo components verify sdd-core`; `kairo components configure sdd-core --overwrite-conflicts` replaces them after a backup). Exit code unchanged. The same information appears in the structured output where one exists (`sync --json`: a list of kept conflicts).
    - R3.2 Nothing about what is written changes: no file is overwritten, the ownership rules and the classification are untouched (`classifySddSkillFile`, `planSddConfigure`), only reporting changes. Reuse the result the lifecycle already returns (`integrations.sdd` with `conflicts` and the receipt); do not compute the plan a second time.
- Constraints:
  - "Estas son las últimas correcciones funcionales autorizadas para el candidato actual. No abrir más funcionalidades ni refactorizaciones oportunistas."
  - "No hay autorización para push, publicación npm, instalación global o modificación del HOME personal."

## Tasks

- [x] T1 (S1) route: delegated; status: done (R1.1 to R1.5, including the guided wizard); commits: d46e73320 (install, setup, previews, bootstrap), 4497b62ea (guided wizard), d81786cf4 (review correction C3: the saved selection is read only when no selection is passed)
- [x] T2 (S2, S3) route: delegated; status: done (R2.1 to R2.6, R3.1, R3.2); commits: c6157a97f, af2f33347 (review corrections C1, C2, C4)

## Log

- L1 (2026-11-12): decision by the product owner, quoted verbatim in Spanish:

  ## Decisión: `OD-KAIRO-RELEASE — FINAL_DEFECT_FIX_SCOPE`

  Autorizo corregir los hallazgos #8, #2 y #5 antes de publicar `0.37.0-beta.1`. El #6 queda como deuda conocida y el #3 se reclasifica como `NOT_A_DEFECT`.

  La prioridad es garantizar que Kairo respete las decisiones del usuario y que sus comandos informen correctamente las operaciones que realizarán.

  ## 1. Clasificación definitiva

  | Hallazgo                         | Decisión       | Acción                                |
  | -------------------------------- | -------------- | ------------------------------------- |
  | #8 — Reinstalación desactiva SDD | `BLOCKER`      | Corregir antes de beta                |
  | #2 — Dry-run incompleto          | `BLOCKER`      | Corregir antes de beta                |
  | #5 — Conflicto silencioso        | `KNOWN_DEBT`   | Corregir aprovechando el mismo cambio |
  | #6 — Estado no atómico           | `KNOWN_DEBT`   | Documentar y posponer                 |
  | #3 — Verify retorna 0            | `NOT_A_DEFECT` | Corregir únicamente el reporte        |

  El #2 pasa a bloqueante por una razón concreta: la ejecución real puede crear archivos que la simulación no anunció. Aunque sean archivos de Kairo, el dry-run debe representar fielmente el plan de operaciones.

  ## 2. Contrato de las tres correcciones

  ### #8 — Preservar la selección explícita

  - Instalación nueva: `sdd-core` deshabilitado por defecto.
  - Instalación existente con SDD seleccionado explícitamente: conservar esa selección.
  - Instalación donde se ejecutó `retire`: mantener SDD retirado.
  - `--components` explícito: respetar la selección solicitada.
  - `setup` y `install` no deben cambiar silenciosamente el estado guardado.

  No convertir esto en una reactivación automática de SDD.

  ### #2 — Dry-run equivalente al plan real

  La salida en texto y JSON debe mostrar las operaciones pendientes de SDD: archivos por crear, reparar, conservar por conflicto y demás resultados que correspondan.

  Debe conservarse la semántica actual del código de salida, salvo que las pruebas demuestren un contrato distinto.

  Invariante obligatoria: ningún efecto de `sync --yes` debe quedar oculto en su dry-run equivalente, bajo el mismo estado inicial.

  ### #5 — Diagnóstico de conflictos

  Agregar una advertencia clara cuando un archivo existente no pueda instalarse o actualizarse por conflicto.

  Debe identificar el recurso afectado y aclarar que se conservó sin modificar. Mantener el resultado también en la salida estructurada.

  No sobrescribir archivos ni ampliar las reglas de propiedad.

  ## 3. Validación autorizada

  Aplicamos Test Fitness:

  1. Implementar las tres correcciones en una rama aislada.
  2. Tests unitarios y de integración focalizados.
  3. Reproducir los casos originales de #8, #2 y #5 usando `HOME` temporal.
  4. Verificar que T1/T2 siguen funcionando: defaults, retiro, idempotencia y recuperación.
  5. Revisión cruzada de los cambios con otro proveedor cuando esté disponible.
  6. Integrar localmente sólo después de superar las comprobaciones.

  No correr todavía otra suite completa. Cuando las correcciones estén integradas y el candidato final vuelva a congelarse, autorizo un único gate de validación integral serial, junto con inspección y checksum del nuevo tarball.

  Cualquier fallo real se documenta y se analiza antes de autorizar otra ejecución.

  ## 4. Acciones adicionales

  Autorizo también corregir el reporte de aceptación para dejar constancia de que el hallazgo #3 fue un error de interpretación del resultado y no un defecto reproducible.

  Se pueden limpiar los directorios temporales identificados como propiedad de los verificadores de esta investigación, siempre que no estén en uso. No hacer limpieza general de `/tmp` ni modificar instalaciones reales.

  El #6 permanece documentado con su riesgo y mecanismos de recuperación. La escritura atómica se evaluará después de la beta, salvo que aparezca evidencia de pérdida o corrupción de estado.

  ## 5. Condición de salida

  Estas son las últimas correcciones funcionales autorizadas para el candidato actual. No abrir más funcionalidades ni refactorizaciones oportunistas.

  Una vez integradas, el orden será:

  1. Validación final del código y del paquete.
  2. Validación E2E mínima de P17 y P12.
  3. Comprobación de instalación y distribución en entorno aislado.
  4. Decisión final de publicación de `0.37.0-beta.1` según la evidencia.

  No hay autorización para push, publicación npm, instalación global o modificación del HOME personal.

  Objetivo: cerrar estos tres defectos, estabilizar el candidato y pasar directamente a los gates de lanzamiento.

- L2 (2026-11-12): triage evidence.
  - Finding 8 (reproduced by an independent verifier on this candidate): after `install --components orchestrator,sdd-core --yes`, a plain `install --yes` or `setup --yes --no-preflight` (no `--components`) leaves the state with components `orchestrator` only, removes the `### SDD Core` section from the managed blocks, drops the 22 `components/sdd-core` entries from `coreFiles` (the asset files stay on disk untracked), keeps the 36 skill files tracked in `sdd.files`, and prints no notice. The previous candidate 5a5420a24 kept sdd-core. Sync and upgrade are not affected because they take the component list from the saved state (`getInstalledComponentIds`).
  - Finding 2: with sdd-core selected and tracked skill files missing, `sync --dry-run` (text and `--json`, and the `diff` command) announces nothing and exits 0 with `Drift detected: no`, while `sync --yes` recreates the files, writes a receipt, `state.json` and history, and prints `Assets repaired: 0`. The dry-run result object already carries the plan (`integrations.sdd` with status `planned` and a summary such as `{create:18, noop:18, update:0, conflict:0}`); it is dropped by `printSyncRepairSummary` (around line 439) and `buildSyncJsonExtras` (around line 376) in `src/global/global-cli.js`.
  - Finding 5: installing or syncing sdd-core over a file the user created or edited keeps the user's file byte for byte (correct) but `install`, `setup`, `sync` and `upgrade` exit 0 without mentioning it; it only shows later in `status`, `doctor` and `components verify`.

- L3 (2026-11-12): T1 evidence.
  - RED on base (0b5dac21e), test/reinstall-selection.test.js: 9 of 16 tests failed (a install, a programmatic, b setup, b bootstrap setup, b setup dry-run, b install dry-run, e graphify-context, no-default-components reinstall, policy file without components). The c, d, f, h, unreadable-state, explicit-policy and sync/upgrade tests passed on base and pin today's behavior.
  - GREEN after the change: 17 of 17 pass. Optional component used in test e: graphify-context (installs without external tools).
  - Change: `resolveTargetComponents` takes `savedComponentIds`; `installGlobalHarness` passes the ids of the prior state (`getInstalledComponentIds`); `findHarnessLinkConflicts`, `buildSetupChangePreview`, the setup plan and the bootstrap review use the same rule; `src/cli.js` stops a policy file without `components` from turning the defaults into an explicit selection.
  - Blast check, one `node --test` per file, 49 files (every file that calls an install, setup, sync, upgrade or diff entry point, plus the named files): all exit 0, 0 failures. No existing assertion was changed.
  - Differential, base (git archive of 0b5dac21e) against branch, stdout, stderr and exit code, on a clean orchestrator-only install: `install --yes` on a new home, `sync --yes`, `sync --dry-run --json`, `upgrade --yes`, plain `install --yes` over it, `sync --dry-run`: no difference. Scratch removed.
  - Open: the guided wizard initial values and all of T2 (see Tasks).

- L4 (2026-11-12): unit A and T2 evidence (builder).
  - Unit A (R1.4, wizard), commit 4497b62ea. RED on HEAD 9689e5080: the wizard test over an install that selected sdd-core failed (initial selection was the catalog default, so sdd-core was dropped). The retired-install, new-home and untick tests pass on HEAD by design (the default is orchestrator only; they pin the behavior). GREEN: test/reinstall-selection.test.js 21 of 21; test/setup-wizard.test.js and test/setup-guided.test.js pass. Change: `runSetupWizard` starts the checklist from `readSavedComponentIds(homeDir)` (the same reader as setup and sync), else the catalog defaults; a saved empty list starts as the "core only" entry.
  - T2, commit c6157a97f. RED on HEAD (stash of src, new files kept): 17 of 27 tests failed (R2.1 x2, R2.2, R2.3, R2.4 x5 for the five non-clean states, R2.6 diff, R3.1 install, install dry-run, setup, sync yes, sync dry-run, upgrade, wizard note). Passing on HEAD by design: the six R2.5 exit-code pins (dry-run exits 0, 0, 0, 0, 1, 1 for: clean install, SDD folders moved away, one skill file deleted, one skill file edited, managed block edited, component asset deleted), the clean-install dry-run and diff, the R2.4 clean case (nothing written), and the no-conflict case. GREEN: test/sync-sdd-plan-output.test.js 19 of 19, test/sdd-conflict-notice.test.js 8 of 8.
  - Change: `applySddLifecycle` passes the plan `actions` through (one line; nothing else in that file). `describeSddOperations`, `describeSyncRecords` and `formatSddConflictNotice` in src/global/global-installer.js read the result the lifecycle already returns (no second plan). `sync` text and `--json` (`sdd`: status, summary, files, conflicts, receipt; `records`), `printInstallResult` (install, setup, upgrade), the wizard result note and `diff` use them. No file written, classification or ownership rule changed.
  - R2.4 hash include-list (relative to the scratch home): `.harness/**` (state, history, component assets, SDD receipts and backups, snapshots), `.agents/skills/**`, `.cursor/AGENTS.md`, `.codex/AGENTS.md`, `.codex/hooks.json`. Not the whole home: host tools probed by setup and sync can create unrelated files there.
  - R2.6 decision: `buildDiffReport` builds its changes from the same dry-run plan, so the pending SDD operations are added in `buildDiffReport` only (not in the shared `buildChangesFromPlan`, which also feeds the install preflight): kind `sdd_skill`, action create, update or conflict, target the home-relative path. Pass-through only; tested (text and `--json`, and the clean diff unchanged).
  - Records line: printed (and `records` in `--json`) for every sync plan and applied run, with or without sdd-core, because the invariant covers the state and history files of any managed repair. It names state.json and history.jsonl, the SDD receipt folder when the run has an SDD step, and the harness backups folder when the plan takes backups.
  - Blast check, one `node --test` per file, 49 files (every file that calls an install, setup, sync, upgrade or diff entry point, plus ux-copy, json-output, history, policy, policy-visibility, components-retire, sdd-verify-rollback, sdd-partial-state, sdd-plan, and the three feature files): all exit 0, 0 failures. No existing assertion was changed.
  - Differential, base 9689e5080 (git archive) against branch, stdout, stderr and exit code, for a default install and an `orchestrator,sdd-core` install, both clean: `install --yes` on a new home, `sync --yes`, `sync --dry-run`, `sync --dry-run --json`, `diff`, `diff --json`, `upgrade --yes`, `install --yes` again: no difference (home path and timestamps normalized). Scratch removed.
  - Open: the Ink guided flow (src/global/ink) was not inspected and has no kept-conflict note of its own; the wizard note and the plain output are covered. States with pending drift in a default install now also print the records line and the `records` key (asked by R2.3 and R2.4).

- L5 (2026-11-12): review corrections.
  - Who: written by Claude (team-builder, Sonnet); verified by execution by Claude (team-verifier): every rule R1.1 to R3.2 passed, no blocker; reviewed by Codex (gpt-6.1-sol) as a STATIC review with nothing executed, which is not counted as a Codex execution. The orchestrator confirmed each finding below by reading the code; they are gaps the tests did not reach.
  - C1 (R2.3, R2.4): the dry-run of a state where the applied run refuses on a component link conflict listed state.json, the SDD receipt folder and the other records the applied run does not write. Now `syncPlanBlocked` (the component step is failed) makes `describeSyncRecords` return only `.harness/history.jsonl`, the text prints `Plan blocked: sync --yes would stop on the component link conflict above before it writes any managed file, state or receipt.`, and `sync --dry-run --json` carries `blocked: true`. Evidence that differs from the orchestrator's assumption of "no records": the applied `sync --yes` in that state does write one history line (`recordSyncHistory` runs for a failed sync too, unlike setup), so the dry-run names that one record and no other; the test pins that the applied run changes exactly `.harness/history.jsonl`. Exit codes pinned on HEAD before the change and kept: dry-run 1 (text and JSON), applied 1. RED on HEAD: the new test failed; GREEN after. Note: the SDD plan lines (creates) are still printed in the blocked dry-run because the lifecycle plan is computed regardless of the link; not changed (not asked, and it only lists, it hides nothing).
  - C2 (R3.1): `describeSddOperations` now builds the kept list of an applied run as the planned conflicts plus every receipt file with `outcome: "conflict"` (the field `sdd-apply.js` sets for a write-time guard conflict, with `action: "conflict"` and a `reason`), once per path; a dry-run keeps the planned list. The `kept by conflict` count of the sync text uses that list. Nothing written changes. RED on HEAD: the unit test with an empty `conflicts` and one receipt file kept at write time failed; GREEN after (3 new tests, shape copied from `buildFileRecord` and the conflict branch of `sdd-apply.js`).
  - C3 (R1.2): `installGlobalHarness` read the saved selection on every install. It now reads it only when there is no `--components` and no `--no-default-components`, through one helper (`savedSelectionOf`, shared with `readSavedComponentIds`) that treats a state whose `components` is not a list of entries with an id as no saved selection. Base 0b5dac21e, observed with a scratch copy: a state whose `components` is an object fails both an explicit and a plain install (`((intermediate value) ?? []).map is not a function`, from the prior-state read in the install result), so the orchestrator's example is not a regression and the branch fails the same way (different message, state left untouched, pinned as equal behavior); a state whose `components` is a list of non-entries (for example `["orchestrator"]` or `[{"x":1}]`) installs on base with the catalog defaults for both explicit and plain, and on HEAD the plain install failed with `Unknown component "undefined"`: that is the real difference, now fixed so branch equals base. RED on HEAD: the plain install over non-entries failed; the explicit test and the object test pass on HEAD by design (they pin base behavior). Other callers (`setup.js` intro and the wizard) already read it inside `.catch(() => null)`, and `setup.js` is outside the allowed surfaces; no change.
  - C4 (R2.6): `diff` no longer counts a kept conflict as a planned change. Pending SDD creates and updates are `changes`; kept files go to a `kept` list (`kept` in `diff --json`, only when not empty; text block `Kept unmodified because of a conflict:`). When the only entries are kept files the report is `status: clean`, `hasChanges: false`, the summary says no managed changes are planned, and the next step names `components verify sdd-core` and `components configure sdd-core --overwrite-conflicts`, not `sync`. The doubled period is gone. Exit codes unchanged (diff exits 0). RED on HEAD: the kept-conflict test failed; the 18-creates test passes on HEAD and after.
  - Assertions updated: none.
  - Advisories kept as is, not defects of this feature:
    - The saved selection goes through the same dependency closure as sync (`resolveComponentClosure`): a workspace component that the user later makes depend on another component brings that dependency in on a plain reinstall, exactly as sync already does. Kept: it is the existing resolver, and it needs an explicit dependency added by the user.
    - The dry-run text can say `Drift detected: yes (SDD skill files)` while the JSON key `driftDetected` keeps its previous meaning and the exit code is unchanged, as the product owner asked ("Debe conservarse la semántica actual del código de salida"). Scripts read the new `sdd` key.
    - Present at the base and out of the authorized scope: an explicit selection that drops a component leaves its skill files, assets and `sdd.files` tracking in place; `sync --components X` is accepted and ignored; a file identical to the canonical one is still classed as an untracked conflict; plain setup re-detects host agents and can add one.
  - Checks, one `node --test` per file, all exit 0: test/reinstall-selection.test.js 24 pass, test/sync-sdd-plan-output.test.js 22, test/sdd-conflict-notice.test.js 11, test/sync.test.js 5, test/drift-sync.test.js 7, test/diff.test.js 6, test/json-output.test.js 5, test/ux-copy.test.js 7, test/components-retire.test.js 19, test/sdd-lifecycle-consent.test.js 6, test/install-write-failure.test.js 16, test/installer-hardening.test.js 77, test/setup-change-preview.test.js 37; 0 failures.
  - Differential, e470114df (git archive) against the branch, stdout, stderr and exit code (home path and timestamps normalized), for a clean default install and a clean `orchestrator,sdd-core` install: `install --yes`, `sync --yes`, `sync --dry-run`, `sync --dry-run --json`, `diff`, `diff --json`, `install --yes` again: identical. In the SDD-folders-moved state the dry-run, dry-run JSON, diff and diff JSON output (and the rest of the sequence) are identical to e470114df. Scratch removed.
  - Commits: af2f33347 (C1, C2, C4), d81786cf4 (C3).

- L6 (2026-11-12): final recheck, local integration and candidate gate.
  - The recheck by execution confirmed the four corrections. `release/v0.37.0` was fast-forwarded to `6259456e4`; the previous candidate `170f7084f` was kept under the local tag `candidate/v0.37.0-beta.1-pre-defect-fixes`.
  - Serial run, `npm run test:cool`, once, on `6259456e4`: 5684 tests, 5679 pass, 5 fail, exit 1, 36 minutes 47 seconds, from 2026-11-12T21:37:12Z to 22:13:59Z. Result FAIL. The five failures are all in `test/install-write-failure.test.js`, at lines 121, 165, 178, 292 and 309, and all run `upgrade --yes`; the output shows `kairo.js: fetch failed`.
  - Analysis without a rerun: the helper of that test file does not set `HARNESS_TEST_LATEST_VERSION`, so its `upgrade` calls reach the live npm registry; the same tests passed in the serial run of `170f7084f`; the test file, `src/global/upgrade.js` and `src/global/self-update.js` are unchanged since `170f7084f`; `src/global/global-cli.js` and `src/global/global-installer.js`, which print the result of an upgrade, did change, and no changed line in them mentions `upgrade`.
  - One isolated run of `test/install-write-failure.test.js`, authorized by the product owner, at 2026-11-12T22:19:10Z: 16 tests, 16 pass, exit 0, `fetch failed` absent from the log, registry reachable before and after.
  - Limitation: the serial suite on `6259456e4` remains formally FAIL; the isolated run shows the five tests pass alone with the registry reachable; the two runs are not combined into a full pass; that the registry was unreachable during the suite run is the likely cause and is not proven. Open item: that test file depends on the live registry.
  - Tarball identity: `@kal-elsam/kairo-runtime` version `0.37.0-beta.1`, candidate `6259456e4448f473f21c4b9a9bb0b5ca7e903e49`, 1191631 bytes, 761 files, SHA-256 `fd4de96cd47617d9e115c1cce46cdbf89f330cdc348a358e33e88e8ed29a8507`.
