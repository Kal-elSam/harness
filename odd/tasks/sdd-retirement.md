# SDD default retirement
Objective: retire SDD as a default of Kairo and give existing installs an explicit migration, ODD being the current workflow.
Branch `fix/sdd-default-retirement` from `release/v0.37.0` at 5a5420a24 (the frozen candidate is not modified; whether this lands in the 0.37.0 beta is the product owner's later decision). Delivery strategy ask-on-risk; test runner `node --test <file>` (focused files only; no full suite by product owner instruction).

## Specs

- S1: "`sdd-core` con `defaultEnabled: true`" : "Desactivar como predeterminado". Acceptance: a default install selection no longer contains sdd-core; an explicit selection of sdd-core still works.
- S2: "Nuevas instalaciones" : "Utilizar ODD, sin reinstalar componentes SDD retirados".
- S3: "Instalaciones existentes" : "Migración explícita, idempotente y reversible".
- S4: "Bloques `harness:managed`" : "Regenerar únicamente contenido propiedad de Kairo".
- S5: "Skills SDD antiguos" : "Conservar los que no tengan propiedad demostrada".
- S6: "18 copias movidas" : "No eliminarlas ni asumir que se recrearán".
- S7: "debemos identificar el mecanismo que vuelve a escribir los bloques administrados. Ejecutar cualquier comando de Kairo no debería implicar reescribir instrucciones globales innecesariamente."
- Constraints: "No autorizo limpiar manualmente tus archivos globales ni borrar los SDD antiguos. La corrección debe estar en el producto y su proceso de migración." "Comparar el binario instalado con el candidato y corregir únicamente la generación heredada confirmada." "Merge, push, instalación global y publicación: No autorizado."

## Tasks

- [ ] T1 (S1, S2) route delegated (context backstop of the orchestrator session): catalog default off, defaults test, docs. Status: partial. Commit: 3761e7561 (catalog, registry test, docs, changelog). Blast check red, see L3.
- [ ] T2 (S3, S5, S6) route to be decided, status open: explicit migration of existing installs. Design not started; the shape of the explicit command is an open product decision.
- [ ] T3 (S4, S7) status open, no code change confirmed yet: see audit facts in the Log.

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
