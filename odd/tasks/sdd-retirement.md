# SDD default retirement
Objective: retire SDD as a default of Kairo and give existing installs an explicit migration, ODD being the current workflow.
Branch `fix/sdd-default-retirement` from `release/v0.37.0` at 5a5420a24 (the frozen candidate is not modified; whether this lands in the 0.37.0 beta is the product owner's later decision). Delivery strategy ask-on-risk; test runner `node --test <file>` (focused files only; no full suite by product owner instruction).

## Specs

- S1: "`sdd-core` con `defaultEnabled: true`" : "Desactivar como predeterminado". Acceptance: a default install selection no longer contains sdd-core; an explicit selection of sdd-core still works.
- S2: "Nuevas instalaciones" : "Utilizar ODD, sin reinstalar componentes SDD retirados". Confirmed by the product owner (L8): "SDD no aparece en el setup simple." "La selección explícita mediante --components es suficiente para quienes necesiten compatibilidad heredada." "No se instalan skills SDD automáticamente." "No se agregan instrucciones SDD innecesarias al contexto." "No necesitamos otra interfaz para seleccionar componentes heredados."
- S3: "Instalaciones existentes" : "Migración explícita, idempotente y reversible". Mandatory criteria (L8):
  - "Opt-in: la migración nunca se ejecuta automáticamente por `setup`, `sync` o `upgrade`."
  - "Dry-run: mostrar qué componentes, archivos y bloques se retirarían."
  - "Propiedad: modificar o eliminar únicamente recursos cuya propiedad de Kairo esté demostrada."
  - "Estado: actualizar el registro persistente para evitar que `sync` vuelva a habilitar SDD."
  - "Compatibilidad: conservar otros componentes y configuraciones existentes."
  - "Recuperación: respaldos y diagnóstico si una operación falla parcialmente."
  - "Idempotencia: repetir la migración no debe generar cambios adicionales."

  Goal (quoted): "El objetivo no es simplemente borrar archivos: es conseguir que Kairo deje de administrar SDD sin destruir configuraciones ajenas." Preference (quoted): "Preferiría extender los mecanismos actuales de componentes antes que desarrollar un administrador nuevo." Required tests (quoted): "tests de migración, idempotencia, propiedad, fallos parciales y compatibilidad con `sync`".

  S3 contract (the orchestrator's design under the product owner's criteria, L8; not the product owner's text):
  - Command: `kairo components retire sdd-core (--dry-run | --yes) [--json]`, in the existing `components` action family, with the same consent convention as configure and rollback (without `--dry-run` or `--yes` it refuses and changes nothing). Only `sdd-core` is accepted in this version. It is never called by setup, sync, upgrade or any hook.
  - C1 Plan, from the saved state and the disk: (a) component `sdd-core` leaves `state.components`; (b) for each adapter config file in state, the managed block is rebuilt from the remaining components with `buildManagedBody` and `upsertManagedSection` (drops only the SDD Core section; text outside the markers is never touched); (c) host skill files tracked in `state.sdd.files`; (d) assets under the harness home `components/sdd-core/` recorded in `state.coreFiles`.
  - C1a Config file path (F1): only the config file the adapter registry defines for the adapter id (`resolveAdapter(id).assets.configFile`) is ever rewritten, after `assertSafePathChain` within the home. An adapter id unknown to the registry, or a state entry whose `configFile` differs from the registry value, is skipped and listed in the plan as `kept` with its reason; no path read from state is written.
  - C2 Ownership for (c) and (d): a file is Kairo-owned only when its disk hash equals the hash recorded in state. Owned: delete. Hash differs: keep, `kept-modified`. Missing: `already-absent`, never recreated. `state.sdd.adopted` entries and files not recorded in state: never deleted, `kept-not-owned`. A directory is removed only when the command emptied it. Reuse `classifySddSkillFile` and the guards of `sdd-fs-guard.js`; no second hashing or path-check routine.
  - C2a Adopted (F2): a path listed in `state.sdd.adopted` is always `kept-not-owned`, whatever its content and whether or not the same path is also in `state.sdd.files`.
  - C3 `--dry-run` prints the full plan and writes nothing (no file, state, backup or history entry).
  - C4 Apply order with `--yes`: (1) back up every config file that changes and every file that is deleted with `backupFileBeforeChange` (a failed backup aborts with nothing changed); (2) persist state without `sdd-core` in `components`, tracking kept; (3) rebuild the blocks; (4) delete owned skill files; (5) delete owned assets; (6) persist final state (tracking removed for deleted or already-absent resources; `sdd.adopted` and persona agent ids cleared; everything else untouched); (7) append one history event (`components retire`, `applied`, `partial` or `noop`).
  - C5 Partial failure: after step 2 a failing resource does not stop the others; status `partial`, non-zero exit, diagnosis listing each failed path with its error; state keeps tracking exactly what was not removed; a rerun finishes the job. A file whose hash changed between the plan and the delete is kept, listed in `failures` as changed after the plan was computed, and the run is `partial`.
  - C6 Idempotence: a second run reports `noop`, exits 0 and writes nothing. A plan that holds only `kept` or already-absent entries (nothing that will change) is also `noop`: no backup, no state change, no history event; the plan still lists the kept entries with their reasons.
  - C7 Sync compatibility: after a successful retire a sync with no selection changes nothing and creates no skill file; an install that was not retired keeps sdd-core on sync as before.
  - C8 Reversal: selecting sdd-core explicitly again (sync or install with an explicit components list) brings the component, section and skills back. No new undo command.
  - C9 Output: text and `--json` with `ok`, `status` (`planned`, `applied`, `noop`, `partial`), `component`, `plan` (`component`, `blocks`, `files`, `assets`: path relative to home, action, reason), `backups`, `failures`.
  - C9a Options: `components retire` accepts only `--dry-run`, `--yes` and `--json` (plus `--cwd` and help). Any other option is refused with an error naming it, a non-zero exit and nothing changed. A path kept because it is adopted also leaves `state.sdd.files` in the final state, so a second run is `noop`. A managed block whose `### SDD Core` heading was edited but that still carries text the SDD Core section builds is listed as `kept` (heading not found; a later sync repairs it).
- S4: "Bloques `harness:managed`" : "Regenerar únicamente contenido propiedad de Kairo".
- S5: "Skills SDD antiguos" : "Conservar los que no tengan propiedad demostrada".
- S6: "18 copias movidas" : "No eliminarlas ni asumir que se recrearán".
- S7: "debemos identificar el mecanismo que vuelve a escribir los bloques administrados. Ejecutar cualquier comando de Kairo no debería implicar reescribir instrucciones globales innecesariamente."
- S8 (conditional on the T3 diagnosis): "Si confirmamos que Kairo escribe instrucciones globales sin necesidad, autorizo preparar una corrección focalizada que evite escrituras cuando el contenido administrado no cambió." Precondition (quoted): "T3 debe investigar primero qué operación dispara las reescrituras. No asumiremos que todos los comandos regeneran los bloques porque se haya observado ese comportamiento en algunos casos."
- Constraints: "No autorizo limpiar manualmente tus archivos globales ni borrar los SDD antiguos. La corrección debe estar en el producto y su proceso de migración." "Comparar el binario instalado con el candidato y corregir únicamente la generación heredada confirmada." "Merge, push, instalación global y publicación: No autorizado." "Integración en release/v0.37.0": authorized locally by L12; push and publication not authorized. "No ejecutar la suite completa después de cada corrección; aplicar la política Test Fitness."

## Tasks

- [x] T1 (S1, S2) route delegated (context backstop of the orchestrator session): catalog default off, defaults test, docs. Status: done. Commits: 3761e7561 (catalog, registry test, docs, changelog), c31dde9a2 (fixtures select sdd-core explicitly), b3cb61118 (plain setup re-pinned, sdd failure coverage kept on explicit selection), 00399914c (installer fails when a selected component's template directory is missing), b7d33e38a (that check narrowed to the install path; sync and upgrade as at the base). Native review of 5a5420a24..04911fe6d (lenses risk, resilience, reliability): approved and acknowledged; b7d33e38a assessed medium, under budget.
- [x] T2 (S3, S5, S6) route delegated (Builder, `team-builder`): explicit `components retire sdd-core` command per the S3 contract. Status: done. Commits: 7db15e02f (S3 contract), caa5b40a3 (command, tests, docs), cf656031b (state paths from the adapter registry, adopted paths kept by membership, no apply without a flag), 2797399f5 (unsupported options rejected, adopted paths dropped from tracking, edited heading listed as kept). Verification: native review declined by the product owner for this candidate; cross-vendor review could not execute in its sandbox; independent verifier ran S3 (seven criteria), S5 and S6 and 11 probes by execution: all passed, one blocker and two advisories fixed in 2797399f5 and rechecked as fixed (L11). Evidence: L9, L10, L11.
- [x] T3 (S4, S7, S8) Status: done, diagnosis only, no code change. The condition of S8 (Kairo writing global instructions needlessly) was not confirmed. See L11. Open point: whether the Codex adapter's needsSync check stays true on the product owner's machine was not proven.
- [x] T4 (S1, S2, S3) route delegated: local integration of T1 and T2 into the release candidate. Status: done. Candidate commit 170f7084f (merges 9da3a7a70, 8121b71c7, 170f7084f of fix/sdd-default-retirement into the release line; previous candidate 5a5420a24 kept under the local tag candidate/v0.37.0-beta.1-pre-sdd). Evidence: the last three log entries.

## Log

- L1 (2026-11-12): the product owner's request, verbatim:

### 1. SDD queda deprecado; ODD es el flujo vigente

No tiene sentido que Kairo continúe regenerando instrucciones SDD si ya adoptamos ODD.

Pero hay una distinción importante: el comportamiento observado corresponde al binario instalado `0.16.0`. No podemos asumir que el candidato `0.37.0-beta.1` contiene exactamente la misma configuración sin comprobarlo.

Autorizo auditar y corregir el ciclo de vida de SDD en Kairo.

| Componente                            | Decisión                                               |
| ------------------------------------- | ------------------------------------------------------ |
| `sdd-core` con `defaultEnabled: true` | Desactivar como predeterminado                         |
| Nuevas instalaciones                  | Utilizar ODD, sin reinstalar componentes SDD retirados |
| Instalaciones existentes              | Migración explícita, idempotente y reversible          |
| Bloques `harness:managed`             | Regenerar únicamente contenido propiedad de Kairo      |
| Skills SDD antiguos                   | Conservar los que no tengan propiedad demostrada       |
| 18 copias movidas                     | No eliminarlas ni asumir que se recrearán              |

Además, debemos identificar el mecanismo que vuelve a escribir los bloques administrados. Ejecutar cualquier comando de Kairo no debería implicar reescribir instrucciones globales innecesariamente.

Esto importa también para M16: cada bloque heredado que se carga en Claude o Codex representa contexto potencialmente desperdiciado.

No autorizo limpiar manualmente tus archivos globales ni borrar los SDD antiguos. La corrección debe estar en el producto y su proceso de migración.

- L2 (2026-11-12): audit facts verified by the orchestrator: the catalog `global-template/components/catalog.json` declares sdd-core 2.0.0 with `defaultEnabled: true` and is byte-identical on the candidate 5a5420a24 and on feat/router-provider-authority, so the candidate carries the same default. Sync and upgrade take the component list from the saved state (`getInstalledComponentIds` in `src/global/global-installer.js`), so flipping the default changes new installs only. Every sync runs `attachSddLifecycle` with `yes: true`, which materializes the nine skills for managed hosts when sdd-core is selected: this is the confirmed regeneration path. Managed blocks are written only by install, setup, sync, upgrade, init and uninstall; no route from the team commands or the prompt hook was found by static tracing, and the command that triggered the rewrite the product owner observed is not proven. Three kairo executables are installed on the product owner's machine: 0.36.0 (first on PATH), 0.16.0 (Homebrew) and 0.2.2 (pnpm). No `sdd-*` folders are present under the host skill folders today; the 18 moved copies were not located by name.
- L3 (2026-11-12): T1 evidence. RED: `node --test test/component-registry.test.js` failed after the test edit, before the catalog change (assertions at test/component-registry.test.js:25 `DEFAULT_COMPONENT_IDS` and :35 default install targets; 2 failures). GREEN: catalog line 27 `defaultEnabled` of sdd-core set to false; the file then failed only on `describeComponentCatalog` (:140, default count 2 vs 1), a pin updated in the same file; final result 9 pass, 0 fail. Files changed in commit 3761e7561: global-template/components/catalog.json, test/component-registry.test.js, docs/components.md (only statement of the default; the other four docs list explicit `--components` examples and state no default), CHANGELOG.md. Blast check, `node --test <file>` for each of the 44 test files mentioning sdd-core, run with the flipped catalog: 27 files fail. Most use a default install as the fixture that creates sdd-core assets and state (missing sdd asset paths, sdd receipts, sync repair of sdd assets), so they are fixture dependencies and not assertion pins; no test of those was changed, per instruction. Failing files: apply-confirmation, components-cli, drift-sync, component-catalog-compat, component-installer, control-plane-snapshot, global-doctor, installer-hardening, diff, json-output, governance-actions, install-write-failure, global-installer, history, policy, preflight, policy-visibility, report, sdd-cli, setup-bootstrap, sync, sdd-lifecycle-consent, setup-change-preview, setup-status, ux-copy, setup-guided. No existing test proving "sync of an install whose state already holds sdd-core keeps sdd-core" could be confirmed green (sdd-lifecycle-consent and drift-sync fail on fixtures). T1 is partial until the fixtures are given an explicit `components: [orchestrator, sdd-core]` selection.
- L4 (2026-11-12): fixture pass, commit c31dde9a2. Base check: the 26 files listed in L3 all pass at 5a5420a24 (scratch detached worktree under a mktemp directory, removed afterwards), so every failure was caused by the default flip; none is pre-existing. Changes: fixtures pass `components: ["orchestrator", "sdd-core"]` (or `--components orchestrator,sdd-core` where the CLI path allows it) with assertions unchanged; default pins updated to orchestrator only (components-cli, component-catalog-compat, policy test 1, policy-visibility test 2, setup-status default setup, setup-bootstrap R1 snapshot, component-installer test 1 renamed to "explicit sdd-core install ..."). Where a test compared setup with install by default (setup-status), both sides now use the default. installer-hardening uses a helper `withSddSelected` for setup and install CLI calls and `cliPlain` (no selection) for A5 and C1. Per-file results after the change (pass/fail) for the 44 files that mention sdd-core: all fail 0 except installer-hardening 75/2, setup-change-preview 36/1, setup-guided 30/1. Remaining failures, all plain `kairo setup` flows that assert SDD behavior: installer-hardening B1 and B2 (plain `setup --yes` expects "harness setup: failed - SDD skills failed"), setup-change-preview D1 (plain `setup` preview expects the sdd-apply skill path in the verbose list), setup-guided G11 (interactive setup with a missing package root expects a rejection from the SDD step). Finding: in the plain setup flow (no `--adapters` or `--components`) there is no way to opt in to sdd-core; passing `--components` switches to the legacy flow with different output and prompts, so these four tests cannot be given an explicit selection without changing their assertions. They are left unchanged and red. Existing-install proof (rule 5): `test/sdd-lifecycle-consent.test.js` "identical sync noops and preserves sdd persona; teaching not expanded" and `test/sync.test.js` "sync repairs missing asset" install with sdd-core and then sync from saved state; both pass.
- L5 (2026-11-12): decision from the orchestrator: plain `kairo setup` is the new-install path and runs no SDD step; no opt-in is added. Re-pinned, with the old coverage kept on the explicit path. B1 (installer-hardening): old rule, plain `setup --yes` stops on an SDD skills failed receipt; new rule, same unwritable agents directory is never met, exit 0, "harness setup: done", no SDD text, no `integrations` receipt directory, no sdd-core files, history `applied`, state components `["orchestrator"]`; explicit coverage: B3 "the explicit-adapter path stops on the same nested failure, in text and in JSON" (runs with sdd-core selected through the `cli` helper). B2: old rule, JSON variant reports failed with exit 1; new rule, exit 0, keys `mode` and `steps`, step statuses done/skipped/skipped, no failure; explicit coverage: B3 (JSON half). D1 (setup-change-preview): old rule, the full `--verbose` list shows `~/.claude/skills/sdd-apply/SKILL.md`; new rule, no `skills/sdd-` or `components/sdd-core` path in any list, the full list shows `~/.claude/agents/kairo-planner.md` and the short list does not; explicit coverage: R3 "long lists are summarized per directory and the full list is one flag away" (preview built with sdd-core selected: sdd-apply absent in the short list, present in the long one). FINDING, G11 (setup-guided) left red and not pinned: old rule, a missing package root makes the guided apply fail so no key is stored. Observed now with the test's own fixture: the apply does not reject; `runHarnessSetup` returns `cancelled: false`, components `["orchestrator"]`, `coreFiles: []`, `integrations.sdd.status: "skipped"`, creates `.claude/CLAUDE.md`, `.harness/state.json` and stores the key, although the orchestrator component assets could not be read from the missing root. Direct check: `installGlobalHarness({ packageRoot: <missing>, components: default })` returns OK with `coreFiles: []` and writes state listing orchestrator, while an explicit `["orchestrator","sdd-core"]` throws ENOENT on `global-template/components/sdd-core/skills/sdd-init`. src/ is unchanged from the base, so this silent skip of an unreadable orchestrator asset is a latent behavior that the old default (sdd-core) was masking; it looks like a defect (success reported with no component files written) and needs a product decision. Results: installer-hardening 77/0, setup-change-preview 37/0, setup-guided 30/1 (G11), setup-bootstrap 12/0, setup-status 7/0, setup-wizard 17/0. T1 stays partial because G11 is red.
- L6 (2026-11-12): G11 fix in product code. Cause: `installComponentFiles` in `src/global/component-installer.js` returned an empty file map when `existsSync(templateDir)` was false, so an install of the default selection (orchestrator only) with an unreadable package root succeeded with no component files and recorded state. The old default masked it because sdd-core also failed on the same root. Safety proof: all five catalog components (orchestrator, sdd-core, engram-memory, graphify-context, agent-skills) have a folder under `global-template/components/`; `component-manifest.js` and `component-distribution.js` require every component, including workspace components (template dir `<workspace>/.harness/components/<id>`), to declare at least one asset file, so no selected component can validly lack a template directory. `findComponentLinkConflicts` keeps its read-only `continue`. Rule: new helper `assertTemplateDirsExist` runs at the start of `installComponentAssets` and `repairComponentAssets`, before any write, and throws `Component "<id>" template directory is missing: <path>`. RED: new test "default install fails and writes nothing when the bundled template directory of a selected component is missing" failed (install succeeded) and `node --test test/setup-guided.test.js` failed on G11 unchanged. GREEN: both pass. Previous behavior pinned by the new test "default install with a valid package root writes the orchestrator files and no sdd-core files". Differential: the 44 files of the blast list plus `test/component-authoring.test.js` (45 runs), 449 pass, 0 fail.
- L7 (2026-11-12): L6 narrowed to the install path, commit b7d33e38a. Review findings addressed: (1) `repairComponentAssets` no longer calls `assertTemplateDirsExist`, and the tolerant guard `if (!existsSync(templateDir)) return coreFiles;` is back in `installComponentFiles`, so sync and upgrade behave as at 5a5420a24 (a component whose template directory is missing contributes no files; the others are still repaired); (2) the test "default install fails and writes nothing when the bundled template directory of a selected component is missing" now also asserts no backups directory and no `.claude/CLAUDE.md`, `.cursor/AGENTS.md` or `.codex/AGENTS.md` in the scratch home (it passed, so the install writes none before failing); (3) the `components` option added to the `uninstallGlobalHarness` call in test/global-installer.test.js was reverted to `{ homeDir }`. Rule: install path fails before any write; repair path unchanged from the base. RED: new test "update tolerates a saved component whose template directory cannot be resolved and repairs the others" (install orchestrator + graphify-context, scratch package root without the graphify-context template, orchestrator asset removed, then updateGlobalHarness) failed on the L6 code with `Component "graphify-context" template directory is missing`; GREEN after the change. sdd-core was not usable for the fixture because the SDD lifecycle step reads its skills from the package root. Differential: `git diff 5a5420a24 -- src/global/component-installer.js` is +17 lines only (the assertion call in `installComponentAssets`, the helper and its comment); `repairComponentAssets` and `installComponentFiles` are byte-identical to the base. Advisory for T2: an existing install whose state holds a component with no resolvable template directory is tolerated by sync, so the migration design must handle retired components explicitly.
- L8 (2026-11-12): decision by the product owner, quoted verbatim in Spanish:

## Decisión: `OD-KAIRO-SDD-T2 & REPOLESS — APPROVED`

Confirmo el cierre de T1 y autorizo avanzar con el diseño de T2. También apruebo el enfoque de directorio sin Git mediante adhesión explícita, con una distinción importante para las sesiones ocasionales.

### 1. Equipos sin Git

Apruebo el marcador local como mecanismo de adhesión para equipos persistentes.

Pero no quiero que un usuario tenga que crear un marcador cada vez que necesite utilizar Kairo desde la terminal.

Propongo dos modalidades:

| Modalidad                       | Comportamiento                                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Directorio sin Git, persistente | Adhesión explícita mediante marcador local de Kairo. Permite mantener equipo, configuración y tareas entre sesiones        |
| Terminal ocasional              | Sesión temporal sin `git init` ni marcador persistente obligatorio. Permite consultas, análisis y delegaciones compatibles |

Condiciones arquitectónicas:

- Reutilizar el router, los roles y las reglas existentes.
- No crear otro orquestador ni simular un repositorio Git.
- Aislar la identidad de cada directorio o sesión.
- No heredar accidentalmente contratos de otros proyectos.
- Mantener las verificaciones de elegibilidad y crédito.
- Las operaciones que requieran Git deben declararlo explícitamente.

Autorizo el diseño, no todavía la implementación. Primero necesitamos identificar qué dependencias de Git son realmente indispensables.

### 2. Setup y SDD

Mantengo el comportamiento actual: SDD no aparece en el setup simple.

La selección explícita mediante `--components` es suficiente para quienes necesiten compatibilidad heredada.

Para instalaciones nuevas:

- ODD es el flujo vigente.
- `sdd-core` permanece deshabilitado por defecto.
- No se instalan skills SDD automáticamente.
- No se agregan instrucciones SDD innecesarias al contexto.

No necesitamos otra interfaz para seleccionar componentes heredados.

### 3. T2 — Migración de instalaciones existentes

Autorizo diseñar T2 y, una vez definido el contrato, implementar la migración focalizada.

El objetivo no es simplemente borrar archivos: es conseguir que Kairo deje de administrar SDD sin destruir configuraciones ajenas.

Criterios obligatorios:

1. Opt-in: la migración nunca se ejecuta automáticamente por `setup`, `sync` o `upgrade`.
2. Dry-run: mostrar qué componentes, archivos y bloques se retirarían.
3. Propiedad: modificar o eliminar únicamente recursos cuya propiedad de Kairo esté demostrada.
4. Estado: actualizar el registro persistente para evitar que `sync` vuelva a habilitar SDD.
5. Compatibilidad: conservar otros componentes y configuraciones existentes.
6. Recuperación: respaldos y diagnóstico si una operación falla parcialmente.
7. Idempotencia: repetir la migración no debe generar cambios adicionales.

Preferiría extender los mecanismos actuales de componentes antes que desarrollar un administrador nuevo.

### 4. T3 — Bloques administrados

T3 debe investigar primero qué operación dispara las reescrituras.

No asumiremos que todos los comandos regeneran los bloques porque se haya observado ese comportamiento en algunos casos.

Si confirmamos que Kairo escribe instrucciones globales sin necesidad, autorizo preparar una corrección focalizada que evite escrituras cuando el contenido administrado no cambió.

Esto ayudará tanto a la estabilidad de las configuraciones como a la gestión del contexto.

### 5. Validación y release

| Unidad                             | Estado                                         |
| ---------------------------------- | ---------------------------------------------- |
| T1 — SDD deshabilitado por defecto | Cerrado, según pruebas y revisión reportadas   |
| T2 — Migración explícita           | Diseño e implementación focalizada autorizados |
| T3 — Reescrituras administradas    | Diagnóstico autorizado                         |
| Equipos sin Git                    | Diseño autorizado                              |
| Implementación de equipos sin Git  | Pendiente de evaluación del diseño             |
| Integración en `release/v0.37.0`   | No autorizada todavía                          |

Para T2 quiero tests de migración, idempotencia, propiedad, fallos parciales y compatibilidad con `sync`. No ejecutar la suite completa después de cada corrección; aplicar la política Test Fitness.

Corregir también la casilla y los commits de T1 en la próxima actualización documental, sin abrir una tarea independiente.

### Prioridad

Avanza con T2 y el diagnóstico T3. El diseño de equipos sin Git puede realizarse en paralelo, sin modificar código.

Esto mantiene tres principios que considero esenciales para Kairo:

- ODD sustituye a SDD sin destruir instalaciones anteriores.
- Git es una capacidad disponible, no un requisito universal.
- La memoria, las instrucciones y la configuración deben actualizarse sólo cuando sea necesario, evitando escrituras y consumo de contexto innecesarios.

Sin merge, push, modificación de la instalación global ni publicación.

Section 1 of this decision (teams without Git) belongs to a separate design that is not part of this feature; it is quoted here only to keep the decision whole.

T2 evidence (Builder). RED: `node --test test/components-retire.test.js` failed to load before the implementation (module `src/global/component-retire.js` missing; 1 test, 0 pass, 1 fail). GREEN: 9 tests, 9 pass, 0 fail, one per rule (migration, dry-run, opt-in, ownership, idempotence, partial failure, sync compatibility, reversal, other ids). Existing files re-run, all green: sdd-verify-rollback 2, sdd-rollback-hardening 3, sdd-partial-state 4, sdd-lifecycle-consent 6, sync 5, drift-sync 7, history 18, components-cli 1, component-installer 8, global-installer 10, managed-section 6, ux-copy 7, json-output 5. S3 (all seven criteria), S5 and S6 covered.

Teaching persona answer: the SDD teaching persona writes no host file. It is state only (`state.sdd.personaAgentIds`, the gate named in the managed block) plus the component asset `components/sdd-core/personas/teaching.md`, which is a `state.coreFiles` entry handled as an asset. Retire clears the persona agent ids from state.

Deviations from the contract, with reason: (1) C4 step 7 lists a `noop` history action but C6 says a rerun writes no history entry; C6 wins, so `noop` appends nothing and only `applied` and `partial` do. (2) A non-interactive run with `--json` and no `--yes` refuses (the generic consent helper lets `--json` through, which would apply without consent). (3) `--dry-run` on an install with nothing to do reports `noop`, not `planned`. (4) Skill folders hold SKILL.md plus references/contract.md, so a full install records 18 skill files, not 9. (5) Block rewrite is limited to blocks that still contain the `### SDD Core` heading; the `Managed by` line uses the package name the caller passes (the CLI passes the manifest name), else the one in state.
Left open: the receipts under `~/.harness/integrations/sdd-core/` are kept as history (not deleted); `kairo sync` has no `--components` option, so reversal is documented through `install --components orchestrator,sdd-core`.
- L9 (2026-11-12): independent review of T2 found three defects, each confirmed by reading the code; one correction batch. F1: `planBlocks` built the config path from `adapterState.configFile` read from state and wrote it; now only the registry path for a known adapter id is used (guarded by `assertSafePathChain`), others are `kept` with a reason. F2: `classifyOwnership` kept an adopted file only when the adopted hash equaled the disk hash; now membership in `state.sdd.adopted` decides. F3: an interactive run without `--dry-run` or `--yes` prompted and applied on yes; the prompt, the `confirm` parameter and the `cancelled` status are removed, so the command refuses in every mode (deviation (3) of the T2 evidence is withdrawn). RED (new tests on HEAD 68f44109b): F1 "state paths" failed with `Unknown agent "not-in-registry"` thrown by `resolveAdapter` (an escaping `configFile` was also written); F2 "adopted paths" failed with expected `kept-not-owned`, actual `delete`; F3 "consent: an interactive run" hung on the prompt (killed by timeout, no result); the pin "--yes with --dry-run" passed on HEAD already (dry-run wins, nothing written, status `planned`). GREEN: `node --test test/components-retire.test.js`: 13 tests, 13 pass, 0 fail.
- L10 (2026-11-12): independent verifier ran every S3 criterion (C1 to C9), S5 and S6 and 11 probes by execution: all passed except the following. Blocker B1: `components retire sdd-core --dry-run --agents codex` (also `--adapters`, `--components`, `--receipt`) exited 0 and ignored the option; fixed in `src/cli.js` (`rejectUnsupportedRetireOptions`, called from `parseComponentsAction` for `retire` only; the other components actions are unchanged, differential below). Advisory A1: a path in both `sdd.adopted` and `sdd.files` was kept on the first run but left tracked, so a second run planned `delete`; the final state now untracks it and the second run is `noop`. Advisory A2: a block with an edited `### SDD Core` heading was skipped silently; it is now a `kept` plan entry when the block still contains the first non-empty line the SDD Core section builder produces. Advisories left as is: a state with no `sdd` block gets a default `sdd` block written; a symlinked config file is kept by retire and a later sync rewrites the block through the link and converges. RED on HEAD 0c1b7f80b: the three new tests failed (B1 accepted `--dry-run --agents codex`; A1 and A2 failed on their assertions). GREEN: `node --test test/components-retire.test.js`: 16 tests, 16 pass, 0 fail. Differential `components rollback sdd-core --receipt x --dry-run` and `components configure sdd-core --agents codex --dry-run` on a scratch install: identical stdout, stderr and exit code against a detached worktree of 0c1b7f80b.
- L11 (2026-11-12): recheck of T2 and T3 diagnosis.
  - Recheck of T2, limited to the three items of L10, by the independent verifier on HEAD 8d22d9d72: B1 fixed (each of `--agents`, `--adapters`, `--components`, `--receipt`, `--persona`, `--overwrite-conflicts` and the `--agents=codex` form, with `--dry-run` and with `--yes`, exits 1, names the option, home hash unchanged; `--dry-run`, `--yes`, `-y`, `--json --yes` and `--dry-run --json` still exit 0); A1 fixed (adopted path kept, removed from `sdd.files`, second run `noop`, file byte-identical); A2 fixed (edited heading listed as `kept`, file byte-identical, a later sync with no selection repairs the block). `components configure sdd-core --agents codex --dry-run` and `components rollback sdd-core --receipt x --dry-run` give the same stdout, stderr and exit code as at 0c1b7f80b. No new advisory.
  - Orchestrator spot checks: `node --test test/components-retire.test.js test/components-cli.test.js` 17 pass, 0 fail on HEAD.
  - T3 diagnosis (read-only, no `kairo` command run): `managed-config-adapter.js` plans `unchanged` when `upsertManagedSection` reports no change (exact string comparison) and apply returns before any backup or write; the managed block carries no version or timestamp; only install, setup, sync and upgrade reach the writer; sync rewrites a block only for a missing or stale section or a Codex or OpenCode `needsSync`; the 0.16.0 package has the same gate. On the product owner's machine the Kairo history holds 13 entries, the last writes being sync repairs by 0.36.0 on 2026-10-27 and 2026-10-29, and the state file is unchanged since 2026-10-29. The rewrites of the global instruction files observed on 2026-11-12 match two Gentle AI sync backups to the second, so they were written by Gentle AI, not by Kairo.
  - Confirmed regeneration loop, closed by T2: the saved state of that install selects sdd-core and tracks 36 skill files, all missing on disk; a sync would recreate them. `components retire sdd-core` removes the selection and the tracking without recreating anything.
  - Not done by design: the retire command was not run on the product owner's install (no change to the global install is authorized). Merge, push, integration into release/v0.37.0 and publication remain not authorized.
  - Advisories left as is: a state with no `sdd` block gets a default `sdd` block written by retire; a config file that is a symbolic link is kept by retire and a later sync rewrites its block through the link and converges.
- L12 (2026-11-12): decision by the product owner, quoted verbatim in Spanish:

## Decisión: `OD-KAIRO-RELEASE — SDD-INTEGRATION_APPROVED`

Seguimos con la opción 1: integrar la retirada de SDD en `release/v0.37.0`.

Es la prioridad porque afecta directamente a la primera instalación, las instrucciones que cargan Claude y Codex y la coherencia del producto: ODD es nuestro flujo vigente; SDD ya no debe instalarse por defecto.

### 1. Autorización de integración

Apruebo incorporar T1 y T2 de `fix/sdd-default-retirement` al candidato de release, mediante integración local controlada.

| Unidad                                    | Decisión                                |
| ----------------------------------------- | --------------------------------------- |
| T1 — `sdd-core` deshabilitado por defecto | Integrar                                |
| T2 — `kairo components retire sdd-core`   | Integrar                                |
| T3 — Diagnóstico de reescrituras          | Registrar; no requiere código adicional |
| Instalación personal                      | No modificar                            |
| Push y publicación                        | No autorizados                          |

La integración debe preservar las correcciones actuales de `release/v0.37.0`. No sustituir archivos completos ni arrastrar cambios ajenos al alcance.

### 2. Condiciones antes del cierre

T2 modifica instalaciones existentes y puede retirar archivos, por lo que exige una validación proporcional al riesgo.

Autorizo:

1. Revisión cruzada focalizada del diff de T2, preferiblemente con Codex. Si su sandbox impide ejecutar tests, la revisión estática sigue siendo útil, pero debe declararse como tal.
2. Integración local en un worktree aislado, comprobando conflictos y preservando el candidato anterior.
3. Pruebas focalizadas de instalación, migración, `sync`, `upgrade`, propiedad de archivos, idempotencia y rollback.
4. Piloto con HOME temporal que simule una instalación existente con SDD habilitado.
5. Una suite completa sobre el candidato congelado, no una por cada corrección, más inspección del tarball y nuevo SHA-256.

Si aparece una regresión real, corregirla de forma focalizada. No abrir otra ronda general de arquitectura.

### 3. Tu instalación actual

No ejecutes todavía `kairo components retire sdd-core` sobre tu HOME real.

Hay tres versiones instaladas:

| Ubicación      | Versión |
| -------------- | ------- |
| `~/.local/bin` | 0.36.0  |
| Homebrew       | 0.16.0  |
| pnpm           | 0.2.2   |

Ninguna corresponde al candidato que contiene T2.

Antes de una migración real tendremos que identificar qué ejecutable se está invocando, verificar que contiene `retire`, hacer un dry-run y revisar qué archivos pretende modificar. No queremos que un binario antiguo vuelva a generar los 36 archivos retirados.

## 4. Orden de las demás prioridades

| Prioridad                   | Trabajo                                                        | Decisión                                        |
| --------------------------- | -------------------------------------------------------------- | ----------------------------------------------- |
| 1 — Ahora                   | Integración SDD → ODD                                          | Autorizada                                      |
| 2 — Después                 | Inventario de Engram, Obsidian, CodeGraph, Graphify y Context7 | Auditoría de solo lectura, sin bloquear la beta |
| 3 — Posterior a beta        | Equipos persistentes sin Git y sesiones ocasionales            | Continuar diseño; implementación aplazada       |
| 4 — Tras validar el paquete | Migración de tu instalación personal                           | Requiere autorización específica                |

El soporte sin Git sigue siendo un objetivo importante, pero no debemos incorporarlo a un candidato que ya estamos estabilizando.

### 5. El release sigue teniendo pendientes

La integración SDD no cerrará automáticamente los demás requisitos.

MA33 permanece cerrado únicamente en cuanto a su ronda de ejecución: P17 y P12 siguen sin evidencia real suficiente. También debemos clasificar los pendientes funcionales y de distribución que permanecen en el reporte de aceptación.

Mi criterio para la beta no cambia: no necesitamos resolver toda la deuda técnica, pero sí los defectos que comprometan instalación, ejecución, seguridad o las garantías anunciadas de gobernanza.

Autorización final: integrar T1 y T2 localmente, ejecutar la revisión y las pruebas necesarias, actualizar el reporte y preparar un nuevo candidato verificable de `0.37.0-beta.1`.

No autorizo tocar tu instalación global, modificar el `tsconfig.json` sin rastrear, hacer push ni publicar.

Nuestro objetivo inmediato es terminar la integración y volver al cierre de la beta, no iniciar otra fase de construcción.
- L13 (2026-11-12): static cross-vendor review of T2 (declared static: the reviewer executed nothing); three findings, each confirmed by reading the code. R1 (blocker, C6): `planSddRetirement` counted `kept` block entries as work, so after a retire that kept a block every later run took backups, rewrote state, appended a history event and reported `applied`; now only `rewrite` blocks, deletions, the component leaving state and state cleanup count, and a kept-only plan is `noop` with the kept entries still listed. R2 (advisory, fixed): `deleteOwnedResource` returns `kept-modified` when the delete helper reports a hash mismatch (`{ ok: true, skipped: true }`); the run showed `delete` and `applied` and the file stayed tracked silently; now it goes to `failures` ("File changed after the plan was computed and was kept"), status `partial`, non-zero exit. R3 (advisory, decided by the code): not adopted. `replaceRegularFile` writes a temp file created with mode 0o600 and renames it over the destination, so adopting it would silently change the permissions of the user's config file (a plain `writeFile` keeps the mode), and it leaves no way to keep the mode without changing the helper, which is outside the allowed surfaces; the product's own managed config write also uses a plain `writeFile`. The block write keeps its compare-before-write and its failure handling. RED on HEAD f6d67c8c1: three new tests failed (kept-only second run `applied`, state-path second run `applied`, skipped delete reported `applied`); the strengthened migration test (each backup byte-identical to the original for the config files, `sdd-init` skill and `workflow.md` asset) passed on HEAD, being a strengthening. GREEN: `node --test test/components-retire.test.js` 19 tests, 19 pass, 0 fail. Advisory left as is: the shared state writer `writeGlobalState` truncates then writes, an inherited weakness outside this feature.

- L14 (2026-11-12): full suite on the integrated candidate 8121b71c7: 5627 tests, 5623 pass, 4 fail. Two were default-dependent tests missed by the earlier blast check, which was limited to test files containing the text `sdd-core`: `test/adapter-matrix.test.js` "sync repairs drift in OpenCode managed section" (used the old default as a fixture; now installs with `components: ["orchestrator", "sdd-core"]`, assertions unchanged, drift is still detected before the repair and `ok` after) and `test/component-resolve.test.js` "bundled defaults resolve without pulling optional components" (pinned two default components; now pins the new rule, orchestrator only, dependencies `[[]]`). RED on HEAD e4a164f33: both failed (drift expected, actual ok; deepEqual with one extra `[]`). GREEN: `node --test test/adapter-matrix.test.js test/component-resolve.test.js` 13 tests, 13 pass (commit 49b2af615). The other two failures, in `test/core-hook/hook-legacy-differential.test.js`, passed 6 of 6 when the file was run alone on both 5a5420a24 and 8121b71c7: recorded as load-sensitive failures of that run, not a regression of this change. Wider check (files calling install, setup, sync or resolve helpers without the text `sdd-core`, run once each): component-distribution 6/6, rollback 10/10, pi-adapter 6/6, upgrade 15/15, workspace-components 9/9, artificial-analysis-key 73/73, component-health 2/2, opencode-pacing 9/9, component-ecosystem-checks 6/6, explain 4/4, codex-pacing 5/5, plus component-resolve after the fix 4/4; no failures.
- L15 (2026-11-12): decision by the product owner, quoted verbatim in Spanish:

## Decisión: `OD-KAIRO-RELEASE — SERIAL_VALIDATION_APPROVED`

Autorizo una única ejecución adicional de `npm run test:cool` sobre el candidato `170f7084f75e2830ad88a45e98dba0bf3e3b417c`.

La excepción está justificada: tenemos dos suites completas con fallos diferentes y las pruebas afectadas pasan al ejecutarse aisladamente. Necesitamos distinguir una regresión reproducible de una posible interferencia por concurrencia.

### Condiciones de ejecución

1. Ejecutar `npm run test:cool` una sola vez, con `--test-concurrency=1`.
2. Mantener congelado el candidato. Sin modificaciones de código, fixtures ni expectativas.
3. Evitar otras suites, procesos de prueba o agentes que generen carga innecesaria durante la ejecución.
4. Registrar salida completa, código de salida, duración y resultados.
5. No repetir la suite si falla. En ese caso, reportar el fallo y detener el gate.

### Criterios de evaluación

| Resultado       | Decisión                                                                                                         |
| --------------- | ---------------------------------------------------------------------------------------------------------------- |
| 5627/5627 PASS  | Validación serial aprobada; registrar los dos fallos paralelos como deuda de fiabilidad pendiente de diagnóstico |
| Cualquier fallo | Gate de suite completa no aprobado; analizar la evidencia sin nuevos reintentos                                  |
| Tarball         | Conservar SHA-256 `8c315801…58f173` mientras no cambie el contenido empaquetado                                  |

Importante: una suite serial aprobada no demuestra que los fallos paralelos sean exclusivamente provocados por carga. Tampoco vuelve determinista toda la suite. Significa que el candidato supera la validación bajo ejecución serial.

Los fallos `additionalContext` y `ledger recording failed` deben quedar documentados porque afectan áreas relacionadas con hooks y gobernanza.

### Después de la ejecución

Si pasa:

- Actualizar el reporte de aceptación con ambos resultados: paralelo FAIL y serial PASS.
- Registrar explícitamente la limitación de concurrencia.
- Autorizar el avance local de `release/v0.37.0` a `170f7084f`, siempre que los archivos y el historial correspondan al candidato revisado y no existan cambios pendientes.
- Mantener pendientes los escenarios E2E P17 y P12. No declarar la beta lista para publicación por el solo hecho de pasar la suite.

Si falla, conservar ambas ramas y clasificar el nuevo resultado antes de decidir una corrección.

### Restricciones

Sin nuevas funcionalidades, sin otra suite completa, sin cambios a la instalación global, sin push y sin publicación npm.

Objetivo: cerrar la validación técnica de esta integración y avanzar hacia la beta, sin continuar indefinidamente con reintentos de pruebas.
- L16 (2026-11-12): validation results of the integrated candidate.
  - Cross-vendor review of the T2 diff by Codex: static, nothing executed (its sandbox cannot write). It reported two blockers: kept-only plans counted as work (confirmed, fixed in 73853bde2) and the block write not using the guarded replace helper (classified as an advisory: it needs a concurrent local process between plan and write, the product's normal config write in `managed-config-adapter.js` does the same, and `replaceRegularFile` would change the file mode to 0600); plus the changed-after-plan report (fixed in 73853bde2) and the non-atomic shared state writer (inherited, left as is).
  - Focused tests on the integrated tree 9da3a7a70: 40 files, 437 pass, 0 fail (install, setup, migration, sync, the four upgrade and update files, ownership, rollback, output).
  - Pilot with temporary homes, previous candidate 5a5420a24 as the old build and the integrated tree as the new build, isolation proven (`HARNESS_HOME` and `HOME` set to scratch): nine scenarios, no blocker. An install made by the old build keeps sdd-core under the new build until retire is run; with the tracked skills moved away by another tool, retire reports 18 `already-absent`, recreates nothing, leaves the moved folder byte-identical and removes the SDD Core section from both blocks; ownership cases kept the edited, untracked and custom files; an old build's sync after the migration recreates nothing; a fresh default install with the new build has no sdd-core, no SDD skills and no SDD Core section; explicit selection still installs it; reversal and rollback work. Scenario S9: while sdd-core is still selected, an applied sync recreates the 18 moved skill files in both builds, the dry-run does not announce it and the summary prints `Assets repaired: 0` (present in both builds, not a regression of this change).
  - Full suite, parallel (`npm test`), on 8121b71c7: 5627 tests, 5623 pass, 4 fail. Two were regressions of the default change in tests that the earlier blast check missed (`test/adapter-matrix.test.js`, `test/component-resolve.test.js`), fixed in 49b2af615; two were in `test/core-hook/hook-legacy-differential.test.js`, 6 of 6 when the file ran alone on both commits.
  - Full suite, parallel, on the final candidate 170f7084f: 5627 tests, 5625 pass, 2 fail, exit 1: `test/codex-pacing.test.js:110` ("installed Codex hook runs the real cached pacing CLI without a model or provider probe": `Cannot read properties of undefined (reading 'additionalContext')`) and `test/core-hook/hook-acceptance.test.js:40` ("a directive is never reused...": `kairo-router: ledger recording failed (1 recording failures this session)`, `exhaustion detection unavailable`). Each file passed alone afterwards: 5 of 5 and 18 of 18. The integration does not touch those tests, `test/core-hook`, or `integrations/`.
  - Full suite, serial (`npm run test:cool`, `--test-concurrency=1`), once, on 170f7084f: 5627 tests, 5627 pass, 0 fail, exit 0, 18 min 11 s (2026-11-12T17:22:30Z to 17:40:41Z). No other test process was running.
  - Limitation, in the product owner's terms: the serial pass does not prove that the parallel failures are caused only by load and does not make the suite deterministic. The two parallel failures are reliability debt pending diagnosis; they touch hooks and governance.
  - Tarball of 170f7084f: `kal-elsam-kairo-runtime-0.37.0-beta.1.tgz`, 1186649 bytes, 761 files, SHA-256 8c315801e72a5658e7afeae21d2ab4a75f0f43519df98a4e1826fd50cd58f173 (identical for 8121b71c7, since no packed file changed between them). Against the tarball of 5a5420a24 built the same way (1179647 bytes, 759 files, SHA-256 a68f63ac2cd9a9bf4e6b7e1420d45214298a8ce349ab77d7e7d76c9d2c83b5ff): two files added (`src/global/component-retire.js`, `src/global/integrations/sdd-retire.js`), none removed. The packed catalog has sdd-core with `defaultEnabled` false. No `test/`, `odd/`, `node_modules/` or the untracked kairo-router `tsconfig.json` in the package.
  - Router plugin: tree id unchanged (e652d056de237e71edf9c0dd98e1d4108d6296c3), its suite was not rerun.
  - Evidence: `agentic-harness-worktrees/release-v0.37.0-pilot-evidence/candidate-170f7084f/` (npm-test.log, npm-test-cool.log, the two isolated logs, the tarball, tarball-identity.txt) and `candidate-8121b71c7/`.
  - Not done, by decision: the retire command was not run on the product owner's install; no push; no publication. E2E scenarios P17 and P12 stay pending.
