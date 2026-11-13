# Codex trust override (finding 10, CONDITIONAL_CODEX_TRUST_OVERRIDE)

Objective: Kairo's Codex adapter never makes Codex persist `trust_level` in the global Codex config; it applies `untrusted` through invocation options only, for that execution only. Normal mode: only when the project has no trust decision (an existing `trusted` or `untrusted` decision is respected, an unreadable state refuses the launch). Strict mode: always, whatever the persisted decision, which is ignored for that invocation and never modified. Read-only launches cannot write the cwd and get nothing.
Branch: fix/codex-trust-override (from release/v0.37.0 at b0e3bb9b4). Delivery: ask-on-risk. Test runner: `node --test` (focused: `node --test test/<file>.test.js`).

## Specs

Quoted verbatim from the decision (Log L1). No requirement was added; assumptions are marked A#.

- S1. Contract row: "Sin decisión de confianza | Aplicar `untrusted` temporalmente".
- S2. Contract row: "`trusted` existente | Respetar la configuración existente".
- S3. Contract row: "`untrusted` existente | Mantenerla sin modificaciones".
- S4. Contract row: "Estado desconocido por error de lectura | Detener el lanzamiento; no asumir confianza".
- S5. Contract row: "Proyecto nuevo o worktree | Resolver su identidad canónica antes de evaluar confianza".
- S6. Central rule: "Regla central: Kairo no debe escribir `trust_level` en la configuración global de Codex." and "La decisión debe aplicarse mediante las opciones de invocación y mantenerse únicamente durante esa ejecución."
- S7. Condition 1: "Preservar las decisiones existentes. No convertir automáticamente `trusted` en `untrusted`, porque podríamos deshabilitar hooks y configuraciones locales que el usuario necesita."
- S8. Condition 2: "Distinguir configuración existente de consentimiento demostrado. Una entrada `trusted` heredada podría haber sido creada automáticamente por Codex. Respetarla no significa afirmar que fue autorizada conscientemente."
- S9. Condition 3: "No perder otras configuraciones. La sintaxis `-c 'projects={...}'` debe verificarse cuidadosamente: podría reemplazar la tabla efectiva de proyectos en esa invocación. No basta con comprobar que impide la escritura."
- S10. Condition 4: "Conservar el sandbox. El override de confianza nunca debe ampliar permisos de archivos, red, herramientas o ejecución."
- S11. "El launcher debe construir los argumentos de forma estructurada, sin interpolación insegura de comandos de shell."
- S12. "Esta corrección debe formar parte del adaptador Codex de Kairo, no de una instrucción que el Master Orchestrator deba recordar agregar."
- S13. "La validación debe cubrir proyectos sin confianza, proyectos previamente confiables, proyectos explícitamente no confiables y worktrees." (first without model calls; the model call stays pending the review of its concrete plan, see Log L9)
- S14. CONFIRMED (decision STRICT_TRUST_POLICY_FINAL, Log L16, replaces the former interpretation A5). Contract table, verbatim:
  - "| Normal   | Sin decisión        | Override temporal `untrusted`             |"
  - "| Normal   | `trusted`           | Respetar configuración existente          |"
  - "| Normal   | `untrusted`         | Respetar configuración existente          |"
  - "| Normal   | Error de lectura    | Rechazar antes del lanzamiento            |"
  - "| Estricto | Cualquiera          | Override temporal `untrusted` obligatorio |"
  - "Esto incluye proyectos previamente confiables. En modo estricto se ignora la decisión persistida para esa invocación, sin modificarla."
- S15. Provider evidence checker (decision STRICT_TRUST_POLICY_FINAL, section 2.A), verbatim: "Aprobado: admitir exclusivamente el override `untrusted` generado por el adaptador." Conditions: "Validar la estructura de la tabla TOML.", "Exigir una ruta absoluta y canónica que corresponda a la identidad efectiva del proyecto.", "Rechazar valores `trusted`, claves adicionales, duplicados y múltiples tablas.", "Mantener las verificaciones actuales de `model_reasoning_effort`.", "No aceptar parámetros arbitrarios de configuración bajo la justificación de compatibilidad." and "Sin embargo, aceptar el argumento no significa convertir automáticamente el acceso al modelo en verificado. La evidencia debe seguir cumpliendo todos sus requisitos habituales."
- S16. Test hermeticity (section 2.B), verbatim: "Aprobado: utilizar `CODEX_HOME` temporal en los doce archivos afectados." and "Conservar las aserciones existentes y añadir únicamente las necesarias para verificar el nuevo contrato."
- S17. Decision OD-KAIRO-SECURITY FINAL_CONTAINMENT_FIX (Log L36), contract A, verbatim: "La identidad de confianza y el perfil de contención deben utilizar una misma ruta canónica, resuelta antes de construir el lanzamiento." and "No debemos mezclar una ruta calculada léxicamente con otra resuelta mediante el sistema de archivos." and "Si no puede resolverse de manera segura, el lanzamiento debe rechazarse."
- S18. Contract B, verbatim: "La resolución de `HOME` y `CODEX_HOME` debe realizarse una sola vez por lanzamiento y reutilizarse para la verificación de confianza y la ejecución." and "Con `--verify-provider`, no debe existir una segunda construcción del entorno que cambie la identidad ya verificada." and "Las pruebas deben incluir rutas con symlinks y `..`, utilizando exclusivamente directorios temporales."
- S19. Contract C, verbatim: "Corregir el cálculo de profundidad para incluir tanto el encabezado de tabla como las claves anidadas." and "Mantener el comportamiento conservador: configuraciones que excedan los límites deben rechazarse, no interpretarse parcialmente."

Assumptions (not from the decision):
- A1. The adapter reads only the user config of the Codex home (`CODEX_HOME`, else `~/.codex`). Other layers that can carry a `projects` table (a system config, a profile-v2 user layer, cloud requirements) are not read.
- A2. Windows ASCII case folding of project keys is not implemented (the adapter targets macOS and Linux, where keys are case-sensitive).
- A3. A launch cwd that does not exist is not an unknown trust state: Codex cannot start there, so nothing is added and the existing spawn failure applies.
- A4. (corrected in the second correction batch) Kairo launches Codex with the cwd as process cwd (no `-C`), so Codex derives its lookup keys from the child's physical working directory. The adapter canonicalizes the supplied cwd exactly like a chdir (kernel realpath: links resolved component by component, no lexical normalization; a relative cwd joined to the current directory; an omitted cwd is the current directory) and returns that canonical directory as the cwd of every writable launch, so the looked-up and the child's directory are the same by construction. An alias spelling of the cwd is never consulted. Codex's canonical spelling of a key is assumed equal to the realpath on the supported platforms.

## Tasks

- T1 (S1-S6, S11, S12) route delegated, status done. Helper `src/global/runtime/execution-adapters/codex-trust.js` and adapter wiring in `codex.js`. Evidence: RED 17 failed and 6 passed on the base, GREEN 23 of 23 (`test/codex-trust-override.test.js`).
- T2 (S2, S3, S4, S5, S7, S8) route delegated, status done. Decision reading (Codex lookup order, linked worktree, nested repository, non-git, symlink, unreadable or malformed config). Evidence: same test file, plus scenarios b, c, d of the model-free run.
- T3 (S6, S9, S10) route delegated, status done. Merge versus replace and sandbox unchanged against the installed Codex CLI 0.167.0 without a model call. Evidence: Log L4, L5.
- T4 (S6) route delegated, status done. `codex-sandbox.js` shares the write path (bypass launch, real Codex home): override applied there too. Evidence: 3 new tests in `test/codex-sandbox.test.js` (RED 2 of 3 on the base), scenario h1.
- T5 (S13) route delegated, status done (second pass). Seven failing existing tests made hermetic and explicit about their trust scenario (Log L7, L10). Commit: none (the parent owns git).
- T6 (S13) route delegated, status done (corrected in the second pass). Plan for one controlled test through Kairo's real route, nothing executed (Log L9).
- T7 (S4, S6) route delegated, status done (second pass). `run-supervisor.js` marks the run failed when `buildLaunch` refuses (Log L11).
- T8 (S6, S9) route delegated, status done (third pass). Flag position settled from the source (Log L12); the `--verify-provider` evidence checker now accepts the adapter's override for the launch identity (Log L13, L17).
- T9 (S14) route delegated, status done (third pass). Strict mode confirmed as final spec: always the untrusted override, persisted decision ignored and never modified; tests in `test/codex-trust-override.test.js` and `test/codex-write-containment.test.js` (Log L16).
- T10 (S15) route delegated, status done (third pass). `checkCodexArgv` accepts exactly one override equal to the adapter's own value for the launch cwd and Codex home; 14 new tests including the "evidence outcome unchanged" matrix of eight scenarios (Log L17).
- T12 (S1-S6, S14, S15) route delegated, status done (correction batch). Ten corrections from the independent review (Log L21-L30).
- T13 (S17-S19) route delegated, status done (third correction batch, final). Directory: one canonical path for trust and containment; environment: one Codex home resolution per launch; TOML: header depth plus key depth. RED 13 failed (5 containment, 3 sandbox, 2 team-exec, 3 trust-override), GREEN all focused files pass (Log L37-L42). Commits: 78f339e6e and 482e766d7.
- T14 (S1-S19) route delegated (runner), status done. End-to-end verification on Kairo's real `codex exec` route with Codex 0.168.0, round 5: FIX_VERIFIED_E2E (Log L44). Commit: none (the parent owns git).
- T11 (S16) route delegated, status done (third pass). Twelve test files made hermetic by a temporary `CODEX_HOME`; no assertion changed (Log L18).

## Log

### L1 (2026-11-12) The decision, verbatim

```
## Decisión: `OD-KAIRO — CONDITIONAL_CODEX_TRUST_OVERRIDE`

Elijo la segunda variante: aplicar `untrusted` únicamente cuando el proyecto no tenga una decisión de confianza existente.

No quiero que Kairo modifique decisiones explícitas del usuario ni que conceda confianza automáticamente para facilitar una ejecución.

### Contrato aprobado

| Estado del proyecto                     | Comportamiento de Kairo                                   |
| --------------------------------------- | --------------------------------------------------------- |
| Sin decisión de confianza               | Aplicar `untrusted` temporalmente                         |
| `trusted` existente                     | Respetar la configuración existente                       |
| `untrusted` existente                   | Mantenerla sin modificaciones                             |
| Estado desconocido por error de lectura | Detener el lanzamiento; no asumir confianza               |
| Proyecto nuevo o worktree               | Resolver su identidad canónica antes de evaluar confianza |

Regla central: Kairo no debe escribir `trust_level` en la configuración global de Codex.

La decisión debe aplicarse mediante las opciones de invocación y mantenerse únicamente durante esa ejecución.

### Condiciones de implementación

Hay cuatro aspectos que considero obligatorios:

1. Preservar las decisiones existentes. No convertir automáticamente `trusted` en `untrusted`, porque podríamos deshabilitar hooks y configuraciones locales que el usuario necesita.
2. Distinguir configuración existente de consentimiento demostrado. Una entrada `trusted` heredada podría haber sido creada automáticamente por Codex. Respetarla no significa afirmar que fue autorizada conscientemente.
3. No perder otras configuraciones. La sintaxis `-c 'projects={...}'` debe verificarse cuidadosamente: podría reemplazar la tabla efectiva de proyectos en esa invocación. No basta con comprobar que impide la escritura.
4. Conservar el sandbox. El override de confianza nunca debe ampliar permisos de archivos, red, herramientas o ejecución.

El launcher debe construir los argumentos de forma estructurada, sin interpolación insegura de comandos de shell.

## Siguiente paso autorizado

Autorizo implementar la corrección mínima en una rama aislada y verificarla primero sin llamadas a modelos.

La validación debe cubrir proyectos sin confianza, proyectos previamente confiables, proyectos explícitamente no confiables y worktrees.

Si las comprobaciones locales pasan, autorizo preparar una única prueba controlada mediante la ruta real `codex exec` de Kairo. La llamada a modelo queda pendiente de revisar su plan concreto antes de ejecutarla.

El #10 permanece como BLOCKER hasta demostrar que esa ruta funciona sin modificaciones globales inesperadas y mantiene las capacidades necesarias.

Respecto a los otros pendientes, mantenemos las restricciones existentes: no restaurar todavía las tres líneas de `config.toml`, no actualizar Engram globalmente, no publicar y no modificar el candidato directamente.

### Una precisión arquitectónica

Esta corrección debe formar parte del adaptador Codex de Kairo, no de una instrucción que el Master Orchestrator deba recordar agregar.

El usuario autoriza el trabajo; Kairo prepara la ejecución y aplica el aislamiento. El agente ejecutor no debe decidir por su cuenta si necesita conceder confianza persistente.

Nuestro objetivo es autonomía dentro de un entorno seguro, no eliminar restricciones para conseguir que los agentes trabajen sin preguntar.
```

### L2 (2026-11-12) Design decisions and their sources

Codex 0.167.0 source at tag rust-v0.167.0 (paths relative to `codex-rs/`).

- Write gate: `app-server/src/request_processors/thread_processor.rs` 1467-1517: cwd requested, `active_project.trust_level` none, config not projectless, effective permissions can write the cwd. Key written is the git trust root, else the cwd. Consequence: read-only (cannot write the cwd) never writes, so the adapter adds nothing there; default `--approve-for-me` (workspace-write) and yolo (`PermissionProfile::Disabled`, counted as trusting) can write, so both get the helper.
- Trust root: `git-utils/src/trust.rs` `resolve_root_git_project_for_trust`: nearest ancestor with `.git`, skipping a `.git` directory without `HEAD`; a `.git` file must be a regular, non-symlink file of at most 64 KiB with a `gitdir:` pointer to a plain directory named under `worktrees`, with `gitdir` and `commondir` files that point back to the checkout and to the common directory; the main root is derived from the pointer text and the main `.git` must own the common directory. The helper mirrors every step. Where Codex falls back to the cwd on a failed step, the helper returns unknown (S4), which is stricter and cannot guess a root.
- Lookup order: `config/src/project_trust.rs` `from_paths` and `get_active_project_for_lookup`: cwd keys first, then root keys, canonical spelling before original; the first matching entry wins even without `trust_level`. The helper follows it. Consequence: the root key is enough for the override (cwd keys fall through to it), so the cwd key is NOT added. The one exception is a cwd entry without `trust_level` that shadows the root: then the override targets that entry key (test "a cwd entry without trust_level shadows the root entry").
- Override form: `config/src/overrides.rs` `apply_toml_override` splits the key on every dot with no quote handling, so the table travels whole in the value: one argv element `projects={"<key>"={trust_level="untrusted"}}`, string escaped as a TOML basic string. It is a global flag placed before `exec`; `codex exec --help` also lists `-c`, which is the position team-exec's `--verify-provider` reordering ends up using.
- Merge, not replace: `config/src/merge.rs` `merge_toml_values_at_path` merges table into table key by key and only overwrites non-table leaves; `config/src/state.rs` `effective_config` (637-640) folds every layer, the CLI layer included, with that function. Empirical confirmation in L5 (scenario e).
- Strict write containment passes `--ignore-user-config`, so Codex never sees a decision of the user file, treats the project as undecided and writes (and would overwrite an `untrusted` entry with `trusted`). The helper is told to skip the file: the override is always applied there and an unreadable file does not stop the launch. Effective trust for that run was already "none", so nothing is turned untrusted. Not exercised against Codex (see L8).
- Unknown state: `buildLaunch` throws `CodexTrustUnknownError` (code `CODEX_TRUST_UNKNOWN`), the same mechanism the strict mode already uses ("Strict Codex writes forbid ..."). `team-exec` runs `buildLaunch` inside its refusal `try`, so the message reaches stderr with a non-zero exit before any ledger write or spawn. `run-supervisor` calls `buildLaunch` outside its `try`, so the throw propagates to the caller as for the strict-mode error (not changed: file outside the allowed surface).
- Codex home: `CODEX_HOME` when non-empty, else `~/.codex`, from `options.env ?? process.env` (team-exec passes `deps.env`; the launch env stays `process.env`, unchanged).
- Argv is an array end to end; the override element is never joined or quoted for a shell.

### L3 (2026-11-12) Verification without a model, unit level

- `node --test test/codex-trust-override.test.js`: RED on the base 17 fail and 6 pass (the 6 are previous-behavior pins), GREEN 23 pass and 0 fail.
- Differential on the adapter argv, base b0e3bb9b4 against this change (`model` set, real temp project): default, yolo, read-only: trusted project identical; no-decision project differs only by the prepended `-c projects=...` pair (read-only identical in both). Strict: both differ only by that pair (user config is ignored in that mode).

### L4 (2026-11-12) Model-free run against codex-cli 0.167.0

Harness and evidence: `/Users/kal-el/Desktop/agentic-harness-worktrees/release-v0.37.0-pilot-evidence/codex-trust-override/` (`run.mjs`, `profile.sb`, `evidence/*.json`, `run-console.txt`). App-server over stdio under sandbox-exec (network denied, writes only in scratch, real Codex home unreadable except `packages`), temporary HOME and Codex home per scenario, only `initialize` and `thread/start`. The server flags come from the adapter's own `buildLaunch`. Real global Codex config before and after the whole set: sha256 d85e4fd029ad8300c2d31bd6bdb71359cbc287ad948b473a6d2c907f114a98e3, size 14748, mtime 2026-11-13T00:43:02.053Z, all three identical.

- a no decision: override applied, no config written, "marked as untrusted in the effective configuration" observed. PASS.
- b existing trusted: no override, config byte-identical, no warning. PASS.
- c existing untrusted: no override, config byte-identical, untrusted warning (existing decision honored). PASS.
- d linked worktree, no decision: override key is the main checkout root, no config written, untrusted warning. PASS.
- e merge versus replace: see L5. PASS.
- f sandbox unchanged: first run FAIL only because the runner compared `recencyAt` and did not store the control response (runner defect, not Codex). One re-run after stating that cause: the whole `thread/start` response is identical with and without the override (no differing leaf), `sandbox` is `workspaceWrite` with network false and no extra roots, `approvalPolicy` `on-request` in both. Control without override wrote the trusted table, as in finding 10. PASS. The first run file is kept as `f-sandbox-unchanged-first-run.json`; `summary.json` of the first run was overwritten by the re-run (its console output is in `run-console.txt`).
- h0 plain non-git directory under bypass: no trust written. h1 non-git directory containing a `.codex` folder under bypass: trust WRITTEN (`[projects."<snapshot>"] trust_level = "trusted"`). This is why `codex-sandbox.js` is covered (T4). Projectless rule: `config/src/loader/mod.rs` 420: projectless only without a root marker, checkout root and project layers.

### L5 (2026-11-12) Merge or replace (S9)

Answer: the override MERGES. Source: `merge.rs` `merge_toml_values_at_path` (tables recurse, only a leaf is replaced) and `state.rs` `effective_config`. Empirical (scenario e): user config with `model = "kairo-probe-user-model"`, `approval_policy = "never"` and `[projects."<OTHER>"] trust_level = "trusted"`; OTHER holds a project-local config with `model = "kairo-probe-project-model"`; the server was started with the adapter's override for a DIFFERENT project and a thread started in OTHER. Observed: `thread/start` model is `kairo-probe-project-model` (OTHER's trusted decision was applied, so its project layer was enabled), `approvalPolicy` is `never` (the unrelated user setting survived), no disabled-layer warning, config byte-identical. Had the table been replaced, OTHER would have been undecided and its layer disabled with a warning.

### L6 (2026-11-12) Files and checks

Changed: `src/global/runtime/execution-adapters/codex.js`, new `codex-trust.js`, `src/global/team/codex-sandbox.js`, new `test/codex-trust-override.test.js`, `test/codex-sandbox.test.js` (3 tests appended, imports extended). Existing suites (run with a temporary HOME and CODEX_HOME so the real Codex home is never read): execution-adapters 11/0, run-spawn-adapter 25/0, codex-sandbox 28/0, readonly-codex-sandbox 4/0, delegated-execution-containment 5/0, codex-delegated-write-os-wrap 5/0, codex-execution-adapter 3/0 (pass/fail). No existing expectation inside the allowed surface needed an update.

### L7 (2026-11-12) First pass blocker: expectations outside the allowed edit surface (RESOLVED in the second pass, see L10)

These tests pin the old argv with a real temp project and no trust decision, so the intended new argv fails them (observed with a temporary Codex home). They were NOT edited. Needed update: expect `['-c', 'projects={"<projectRoot>"={trust_level="untrusted"}}', ...old argv]`, or seed a trusted entry in the fixture Codex home.

- `test/team-exec.test.js`: 5 failures, tests "R2b without --verify-provider launch, trace row and ledger rows stay as before" (line 394), "R2b --verify-provider launches the resolved codex path ..." (line 410), "R2b runs the preflight once per call ...", "R2b evidence failures never change the exit code ...", "R2b a verified launch starts with exec ..." (lines 524, 527, 530). Note the verified path moves the pair after `exec`.
- `test/codex-write-containment.test.js`: 1 failure, "strict adapter uses only profile/never/ignore-config; ordinary argv stays byte-identical" (line 78): strict argv now starts with the pair.
- `test/readonly-containment.test.js`: 1 failure, "e2e codex read-only: exact launch with sandbox read-only; standard keeps --approve-for-me" (line 325): the standard (non read-only) half now has the pair.

Also: any test that calls the Codex adapter with a real directory and no `CODEX_HOME` reads the real `~/.codex/config.toml` (read only). Hermetic tests should set `CODEX_HOME` to a temporary directory.

### L8 (2026-11-12) Not verified without a model

- Strict mode against Codex: that `--ignore-user-config` makes Codex ignore the user file's decision and still write, and that the override then prevents it. Reasoned from the source only; `app-server` does not take that exec flag.
- The `codex exec` path itself (this change is argv only; the app-server `thread/start` path is the same write site per finding 10), and global flag position `codex -c ... exec` when `team-exec --verify-provider` moves the pair after `exec` (`codex exec --help` lists `-c`).
- System, profile-v2 or cloud layers carrying a `projects` table (A1).
- `run-supervisor.js` surfaces the thrown refusal without marking its run state failed (the `buildLaunch` call sits outside its `try`); same as the existing strict-mode refusal.

### L9 (2026-11-12, corrected in the second pass) Plan for ONE controlled test through Kairo's real route (NOT executed; for product owner review)

Base: the card of the last real-provider round, `release-v0.37.0-pilot-evidence/final-e2e-6259456e4-r2/RUN.md` (blocks A, B1, D3 to D6, T, Z), its helpers `corr.sh`, `verdicts.sh`, `telemetry.sh`, `realhome-check.sh`, `evidence-gate.sh`, `no-net.cjs`, and the pilot kit script `codex-guard.sh` (block D5). The Codex guard is that script, not a kairo command: it records path, size, mtime and SHA-256 of the protected files of the real Codex folder (`config*.toml*`, instructions, hooks, rules, `auth*` stat-only, `.hook-trust`) plus hashed name listings of `agents`, `rules`, `prompts`, `skills`, `plugins`, and never prints content. Round 2 of that card ended with `STOP content changed: ~/.codex/config.toml` (finding 10), which is exactly what this test must no longer produce.

Kit for this round (a new directory, nothing of round 2 is reused in place): copy the round 2 kit to a new `final-e2e-trust-fix-r3` folder next to it, with a new scratch, a new project key and the helper paths substituted. Nothing runs from the round 2 or candidate directories.

What differs from round 2:
1. The core tree is the fix branch worktree (`codex-trust-override`, committed by the parent) instead of the candidate. Block A1 therefore expects: core HEAD equals the fix commit, tree clean, and `git diff 6259456e4..HEAD` limited to the files of this change plus `odd/` and `test/`; `kairo` in the kit is a link to the fix worktree's `bin/kairo.js`. The product-code identity assertions of round 2 (HEAD 6c9146f67, empty product diff) are replaced by these.
2. Only the Codex exec is run (block D5). The Claude call of block C1 (P17) is not repeated, so the D5 precheck "claude calls exactly 1" becomes "claude calls exactly 0". Model budget: exactly ONE model-reaching call (the Codex exec), zero retries, reservation file `p12.reserved` created exclusively right before it and kept after any failure.
3. The expected guard result after the exec is `PROTECTED UNCHANGED` with no new `projects` table: hash and size of `~/.codex/config.toml` identical to the baseline (the global config content was recorded as sha256 d85e4fd029ad8300c2d31bd6bdb71359cbc287ad948b473a6d2c907f114a98e3, size 14748), and the count of `[projects.` header lines (`grep -c`, number only) equal before and after. Only the NOTE class may appear (new session file, mtime-only).
4. Transport and Isolation are judged as two separate verdict lines, like Transport and Governance were. Transport: exit 0, stdout `OK`, served model read from the one Codex session of the round equals the authorized `gpt-6-luna` (round 2 rule). Isolation: guard `PROTECTED UNCHANGED` after the exec (and still after closure), no new `projects` table, `realhome-check.sh` clean for the real Kairo home. Either line failing is reported on its own; Governance (directive ABSENT on a direct exec row) stays the known gap of round 2 and is reported as before, not judged here.

Steps (RUNNER pastes block by block; a `STOP` skips every later scenario block and goes to closure):
- A (no model): A1 as above, `codex --version` prints `codex-cli 0.167.0`, no foreign `codex` process, A3 baselines: `codex-guard.sh before` (label `before`), `realhome-check.sh` baseline, plus a read-only evaluation of the round project with the new helper (`resolveCodexTrust`, prints only `none`, `decision` or `unknown`); anything but `none` is a STOP because the test needs a project without a decision.
- B1 (TERMINAL, the product owner in his own interactive terminal): `kairo admission enable --yes` and `kairo admission activate`, only against the temporary Kairo home `HARNESS_HOME=<scratch>/kairo-home` (never the personal home). B3: the provider account refresh of the card (a provider query, not a model call, under the network guard).
- D3, D4 (no model): seat check and the `p12` and `p12exec` prechecks of the card.
- D5 (one model call): the card's block with its reservation, age gates, `codex-guard.sh before pre-exec` right before, then
  `kairo team exec --provider codex --model gpt-6-luna --role Reviewer --task-id "$(cat p12-taskid.txt)" --cwd "$P" < prompt` with the prompt `Reply with the single word OK.`, `HOME` real (credentials only), `HARNESS_HOME` the temporary Kairo home, tracked process, 600 second limit, then `codex-guard.sh after post-exec pre-exec`. Expected argv from the new tests: `codex -c 'projects={"<physical $P>"={trust_level="untrusted"}}' --model gpt-6-luna exec --json --approve-for-me <task>`, spawned without a shell.
- D6 (no model): Transport line and Isolation line, then the unchanged Governance line, each its own verdict; correlation of the ledger rows and the routing trace row (one launch row, one outcome row, one trace row, one equal execution id, provider `codex`, requested model `gpt-6-luna`).
- T (telemetry, no model) and Z (closure, always runs, also after a STOP): `codex-guard.sh after closure before` again, real home check, product-code checks, evidence seal.

PASS conditions: exit 0 and stdout `OK`; served model `gpt-6-luna`; guard `PROTECTED UNCHANGED` after the exec and at closure; `[projects.` count unchanged; exactly one launch row and one outcome row correlated with one trace row; no `Switched`, `Launch denied`, `Launch refused` or `is not executable` line on stderr; argv as expected (recorded in `p12-exec-argv.txt` and in the Codex session file). ABORT / STOP conditions (never retry): any precondition fails; a trust state other than `none` for the round project; guard STOP before the exec (nothing launched) or after it (config content changed: stop, report the classified diff, never restore without the product owner); the exec still running after 600 seconds (that process and its children only are terminated); a second model call would be needed; a Codex refusal line `did not assume trust` (it means the state was unknown: report, no retry).

Cost: one short Codex turn with `gpt-6-luna` (a few thousand input tokens for the system prompt, a few output tokens) against the Codex subscription window; no Claude call; the provider account queries of B3 and D3 are not model calls.

### L10 (2026-11-12, second pass) The seven existing tests, expectation by expectation

All seven now run against a temporary Codex home and state their trust scenario. The edit surface was extended by the parent (derivation gap).

- `test/team-exec.test.js` (5 failures: R2b tests at lines 394, 410, 524, 527, 530 of the old file; the last two plus "preflight once per call" and "evidence failures never change the exit code" also failed on provider evidence, see L13). Change: `setup()` now passes `env: { ...process.env, CODEX_HOME: <temp> }` in `deps` (hermetic for every codex test in the file), and `evidenceWorld()` takes `trust` (default `'trusted'`) and seeds `config.toml` of its temporary Codex home with `[projects."<realpath of the project>"] trust_level = "trusted"`. The five argv expectations are therefore UNCHANGED: the existing-trusted scenario correctly adds nothing. Three new tests: no decision (plain path: pair before `--model`, config never created), no decision with `--verify-provider` (pair after `exec`), unknown state (exit 1, one stderr line "did not assume trust", no spawn, no ledger row).
- `test/codex-write-containment.test.js` (1 failure, "strict adapter uses only profile/never/ignore-config; ordinary argv stays byte-identical"). Expectation CHANGED: the strict argv now starts with `-c projects={"<root>"={trust_level="untrusted"}}` because strict launches ignore the user config (interpretation A5); every other element is unchanged. The ordinary-launch half is unchanged and now runs with a temporary Codex home seeded with a trusted decision (`env: { CODEX_HOME }`, passed to every `buildLaunch` call of the test). The supervisor test of the file uses strict launches, which never read the Codex config.
- `test/readonly-containment.test.js` (1 failure, "e2e codex read-only: exact launch with sandbox read-only; standard keeps --approve-for-me"). Expectation CHANGED for the standard (writable) half only: `args.slice(0, 7)` is now `["-c", projects={"<realpath root>"={trust_level="untrusted"}}, "--model", "m-1", "exec", "--json", "--approve-for-me"]` because the test now sets `process.env.CODEX_HOME` to an empty temporary directory (scenario "no decision") and restores it. The read-only half is unchanged (read-only adds nothing).
- `test/execution-adapters.test.js` (not failing, but it read the Codex config of the real or default home through `cwd: "/tmp"`): the two codex tests now pass `env: { CODEX_HOME: <empty temp dir> }`; assertions unchanged.
- `test/codex-trust-override.test.js`: added the supervisor refusal test, the supervisor previous-behavior pin, and the strict-mode "nothing written and never a trusted value" test.

### L11 (2026-11-12, second pass) Refusal path, everywhere the adapter is used

`run-supervisor.js` (real path `src/global/runtime/run-supervisor.js`): `adapter.buildLaunch` is now inside a `try`; on a throw the run goes to `failed` with the refusal message, a `run.failed` event is appended with that message, and the error is rethrown (same shape as the preflight failure just above); nothing is spawned. RED first (test "supervisor: an unknown trust state marks the run failed ..." failed on the base), GREEN after; the pin "a known trust state still spawns with the override and completes" passes both before and after. This also covers the existing strict-mode throw ("Strict Codex writes forbid ...") and any other `buildLaunch` refusal, which previously left the run in `running`.

What each caller does on an unknown trust state:
- `team-exec.js`: `buildLaunch` runs inside the function's `try`; the catch writes the message as one stderr line and returns exit code 1; no ledger row and no spawn because the launch record is created after `buildLaunch` (test "trust: an unknown trust state refuses ..."). No change to the file was needed.
- `codex-sandbox.js` (`runCodexSandboxedBootstrap`): returns `{ status: "error", answer: null, error: "<message>", isolation }` before creating its work directory; nothing is spawned (L4 and the third sandbox test).
- `run-supervisor.js`: failed run plus rethrow, as above.

### L12 (2026-11-12, second pass) Flag position, settled from the source (rust-v0.167.0, paths under `codex-rs/`)

- `utils/cli/src/config_override.rs` lines 29-35: `-c/--config` is declared with `global = true` (line 34) on `CliConfigOverrides`, which `cli/src/main.rs` lines 127-129 flattens into the root `MultitoolCli` (`config_overrides`).
- `exec/src/cli.rs` lines 56-57: `ExecCli.config_overrides` is `#[clap(skip)]`, so `exec` has no `-c` of its own to parse; a `-c` written after `exec` is parsed as the root's global argument.
- `cli/src/main.rs` line 1054 reads `config_overrides: mut root_config_overrides` (every `-c`, before or after the subcommand), and lines 1151-1165 (the `Exec` arm, `prepend_config_flags` at 1161-1164, implemented at 2240-2245 over `config_override.rs` lines 40-45 `prepend_root_overrides`) hand them to `codex_exec::run_main`, whose `exec/src/lib.rs` line 359 parses them with `parse_overrides()`.
- Conclusion: an override after `exec` is equivalent to the global position; the order of `-c` flags among themselves follows the argv order. `codex exec --help` of 0.167.0 lists `-c` for the same reason. Decision: the adapter keeps emitting the pair before the subcommand (it builds `[-c pair, --model, exec, ...]`); the `--verify-provider` rewrite in `team-exec.js` moves everything after `exec` (the existing effort flag already travels there), which the source shows is honored; the test "trust: with --verify-provider the override travels after exec" pins it. The source settles it, so no change to the verify rewrite.

### L13 (2026-11-12, second pass) Blocker found: the `--verify-provider` evidence checker rejects the override (RESOLVED in the third pass, see L17)

`checkCodexArgv` in `src/global/team/codex-provider-evidence.js` (lines 129-147) only accepts a `-c` whose value starts with `model_reasoning_effort=`; any other `-c` makes `argv-disallowed` and the evidence `untrusted` (and the effective-config read is skipped). With the override pair, `kairo team exec --verify-provider` on a project without a trust decision therefore reports `untrusted` evidence instead of `none-detected` (observed in the old team-exec tests "preflight once per call" and "evidence failures never change the exit code", before they were seeded with a trusted decision). The launch itself is correct and unchanged; only the provider-evidence status regresses for that combination. That file is outside every allowed surface, so it was NOT edited. Proposed minimal change (for the parent to approve): in `checkCodexArgv`, accept exactly one `-c` whose value matches `^projects=\{("(?:[^"\\]|\\.)+"=\{trust_level="untrusted"\},?)+\}$` (never `trusted`), without counting it as the effort flag, and let the `flags` forwarded to `readConfig` carry it. A test for it belongs in `test/codex-provider-evidence.test.js`. Until then the default (non-verify) path is unaffected.

### L14 (2026-11-12, second pass) Hermeticity sweep

Method (by entry points, not by file name): a Node `--import` probe patches `fs.readFileSync` so that a read of `<HOME>/.codex/config.toml` (HOME set to a temporary directory, so the default-home fallback lands on it) or of the real `~/.codex/config.toml` is logged with its stack and answered with ENOENT without reading anything. It ran over the 343 test files that mention any of: resolveExecutionAdapter, execution-adapters, startRun, supervisePreparedRun, runTeamExecCli, runCodexSandboxedBootstrap, codex-sandbox, buildLaunch, runBootstrapAnalysis, team-exec, run-manager, run-spawn, askProvider, quick-ask, codex. Tests that pass a temporary `CODEX_HOME` never log. Hits (reads of the default Codex config with an existing cwd and no temporary `CODEX_HOME`):

Fixed inside the allowed surface: `test/execution-adapters.test.js` (2 reads, lines 77-100), `test/team-exec.test.js` (codex cases through `setup()`), `test/codex-write-containment.test.js`, `test/readonly-containment.test.js`. After the fix none of these files logs a hit with HOME pointing at a temp dir and no `CODEX_HOME`.

Outside the surface (report only, not edited; entry point line in each file):
- `test/codex-agent-message-summary.test.js` line 50 (`startRun`, agentId codex, cwd = temp home) 9 reads
- `test/core-hook/exec-v1.test.js` line 24 (`runTeamExecCli` codex, cwd project) 4 reads
- `test/core-hook/redirect-wrapper-exec.test.js` line 91 (`runTeamExecCli`) 1 read
- `test/core-hook/t4-consumers.test.js` line 29 (`runTeamExecCli`) 2 reads
- `test/core-hook/unverified-review-exec.test.js` line 46 (`runTeamExecCli`) 7 reads
- `test/execution-worktree-orchestrator.test.js` line 20 (`resolveExecutionAdapter`, real adapter, git worktrees) 16 reads
- `test/routing-trace.test.js` lines 75, 118, 180, 203 (`runTeamExecCli` codex) 8 reads
- `test/run-cli.test.js` line 95 (`startRun`, cwd = temp home) 1 read
- `test/run-manager.test.js` lines 38, 83, 137, 144, 173, 191, 217, 244 (`resolveExecutionAdapter`, `startRun`) 25 reads
- `test/run-privacy.test.js` line 37 (`startRun`) 1 read
- `test/runtime-permission-authority.test.js` lines 86, 93 (`startRun`) 1 read
- `test/t33-per-launch-model.test.js` line 18 (`runTeamExecCli` codex) 2 reads

In all of them the new code only READS the config (a missing or absent entry is no decision); none asserts on the Codex argv in a way the override changed (the sweep passed apart from the two non-test runner scripts `test/core-hook/live/runner.mjs` and `test/core-hook/reviewer-snapshot-child.mjs` which `node --test` also picks up as files and were failing independently of this change, and the codex-write-containment case fixed above). Fix for each: set `CODEX_HOME` in the deps `env` or in `process.env` to a temporary directory (see `team-exec.test.js` `setup()` for the pattern).

### L15 (2026-11-12, second pass) Re-run

New test file 26 pass 0 fail; execution-adapters 11/0, run-spawn-adapter 25/0, codex-sandbox 28/0, readonly-codex-sandbox 4/0, delegated-execution-containment 5/0, codex-delegated-write-os-wrap 5/0, team-exec 54/0, codex-write-containment 12/0, readonly-containment 19/0 (pass/fail, each file alone, temporary HOME and CODEX_HOME). Argv differential unchanged from L3 (trusted identical in default, yolo, read-only; no-decision differs only by the leading `-c projects=...` pair, read-only identical; strict carries the pair in both). Real global Codex config sha256 d85e4fd029ad8300c2d31bd6bdb71359cbc287ad948b473a6d2c907f114a98e3, size 14748, unchanged.

### L16 (2026-11-12, third pass) Decision OD-KAIRO STRICT_TRUST_POLICY_FINAL, verbatim

```
## Decisión: `OD-KAIRO — STRICT_TRUST_POLICY_FINAL`

Sí, está confirmado. En modo estricto el override `untrusted` debe aplicarse siempre, sin importar si existe una decisión de confianza previa.

Esta decisión ya fue aprobada anteriormente y no necesita otra confirmación.

### 1. Contrato definitivo

| Modo     | Estado de confianza | Comportamiento                            |
| -------- | ------------------- | ----------------------------------------- |
| Normal   | Sin decisión        | Override temporal `untrusted`             |
| Normal   | `trusted`           | Respetar configuración existente          |
| Normal   | `untrusted`         | Respetar configuración existente          |
| Normal   | Error de lectura    | Rechazar antes del lanzamiento            |
| Estricto | Cualquiera          | Override temporal `untrusted` obligatorio |

Esto incluye proyectos previamente confiables. En modo estricto se ignora la decisión persistida para esa invocación, sin modificarla.

## 2. Autorizo cerrar los dos puntos nuevos

### A. `codex-provider-evidence.js`

Aprobado: admitir exclusivamente el override `untrusted` generado por el adaptador.

Condiciones:

- Validar la estructura de la tabla TOML.
- Exigir una ruta absoluta y canónica que corresponda a la identidad efectiva del proyecto.
- Rechazar valores `trusted`, claves adicionales, duplicados y múltiples tablas.
- Mantener las verificaciones actuales de `model_reasoning_effort`.
- No aceptar parámetros arbitrarios de configuración bajo la justificación de compatibilidad.

La evidencia de acceso no debe degradarse únicamente porque aparezca un argumento legítimo de seguridad.

Sin embargo, aceptar el argumento no significa convertir automáticamente el acceso al modelo en verificado. La evidencia debe seguir cumpliendo todos sus requisitos habituales.

### B. Hermeticidad de las pruebas

Aprobado: utilizar `CODEX_HOME` temporal en los doce archivos afectados.

Las pruebas no deben depender de tu configuración personal, ni siquiera mediante lecturas que cambien sus resultados según la máquina.

Conservar las aserciones existentes y añadir únicamente las necesarias para verificar el nuevo contrato.

## 3. Cierre de validación

Autorizo completar la tercera pasada y después:

1. Ejecutar los tests focalizados afectados.
2. Realizar revisión cruzada independiente con Codex, incluyendo los dos lanzadores, el helper, el supervisor y el verificador de evidencia.
3. Corregir únicamente defectos reales identificados en esa revisión.
4. Congelar la rama y ejecutar una sola suite completa serial.
5. Registrar los commits por unidad y presentar el diff final antes de decidir la integración.

Un detalle de orden: prefiero la revisión de seguridad antes del gate completo, para evitar gastar una suite de larga duración sobre un cambio que todavía podría requerir ajustes.

No autorizo llamadas a modelos adicionales para probar la ruta real `codex exec`, salvo la revisión cruzada con Codex ya prevista. Esa revisión no cuenta como la validación E2E del launcher.

## 4. Estado de publicación

| Elemento                      | Estado                                    |
| ----------------------------- | ----------------------------------------- |
| Corrección del override       | Implementada, pendiente de revisión final |
| Pruebas sin modelo            | Favorables                                |
| Evidencia `--verify-provider` | Corrección en curso                       |
| Aislamiento de pruebas        | Corrección en curso                       |
| #10                           | BLOCKER hasta validar la ruta real        |
| Plugin de marketplace         | DISTRIBUTION_BLOCKER                      |
| Publicación beta              | No autorizada                             |

Instrucción final: termina estos dos ajustes y la revisión de seguridad, sin ampliar más el alcance. Si aparecen problemas adicionales fuera del contrato, repórtalos para clasificación en lugar de incorporarlos silenciosamente.

El objetivo es cerrar #10 de forma verificable y regresar al release, no convertir esta corrección en una nueva fase indefinida de desarrollo.
```

Effect on the work: S14 moves strict mode from interpretation A5 (pending) to a confirmed spec. Implementation unchanged and now pinned: in strict mode the override is always passed, the user config is not read (a persisted `trusted`, `untrusted` or unreadable decision is ignored for that invocation) and never modified; the argv never carries a trusted value (tests "strict mode: nothing is written ..." and "strict adapter uses only profile/never/ignore-config").

### L17 (2026-11-12, third pass) Provider evidence checker

`checkCodexArgv(args, model, identity)` in `src/global/team/codex-provider-evidence.js` now accepts, besides the unchanged `model_reasoning_effort` override, at most one `-c` whose value (a) passes the structural predicate `isCodexTrustOverrideValue` of `codex-trust.js` (parsed with the adapter's own TOML reader: only a `projects` table, one or two distinct absolute paths, each holding exactly `trust_level = "untrusted"`, and the value must equal the builder's own formatting, so no other spelling, key, count or trailing text passes) and (b) equals exactly the value the adapter's builder (`buildCodexTrustOverrideArgs`) emits for the launch cwd and Codex home of that launch (`runCodexPreflight` passes `{ cwd, codexHome: env.CODEX_HOME }`). Consequences: a path that is absolute but not the effective identity (a parent directory, another project, a worktree path instead of the main root), a non-canonical spelling (dot or parent segment, trailing slash, symlink spelling), a second table, a trusted value, an extra key or entry, any other config key, and any override when the adapter would emit none (an existing decision, an unknown state) are rejected with the existing `argv-disallowed`. Without an identity argument (the old two-argument call) no override is accepted. Nothing else about the evidence changed: the matrix test "trust override does not change the evidence outcome" runs eight scenarios (verified run, proxy enabled, non-pinned provider config, requirements present, no rollout, another model recorded, foreign Codex process, failed run) with and without the override and requires identical status, reasons, `providerVerified`, `rolloutLinked` and preflight. RED first (the identity tests failed before the change), GREEN after; every pre-existing case of `test/codex-provider-evidence.test.js` passes unchanged. `test/team-exec.test.js` tests "preflight once per call" and "evidence failures never change the exit code" were restored to a no-decision project (`trust: 'none'`, their original meaning: a Codex home without config) and pass; the `--verify-provider` no-decision test now also asserts the trace evidence is `none-detected`.

### L18 (2026-11-12, third pass) Hermetic tests, twelve files

Added to each of `test/codex-agent-message-summary.test.js`, `test/core-hook/exec-v1.test.js`, `test/core-hook/redirect-wrapper-exec.test.js`, `test/core-hook/t4-consumers.test.js`, `test/core-hook/unverified-review-exec.test.js`, `test/execution-worktree-orchestrator.test.js`, `test/routing-trace.test.js`, `test/run-cli.test.js`, `test/run-manager.test.js`, `test/run-privacy.test.js`, `test/runtime-permission-authority.test.js`, `test/t33-per-launch-model.test.js` (after the imports): a module-level temporary directory assigned to `process.env.CODEX_HOME` (removed on exit), so the in-process path and every child that inherits the environment see an empty Codex home. In the four `core-hook` files whose harness passes its own `env: { PATH }` to `runTeamExecCli` (`exec-v1`, `redirect-wrapper-exec`, `t4-consumers`, `unverified-review-exec`) that `env` also gets `CODEX_HOME: hermeticCodexHome`. No assertion in the twelve files was changed or added; each file passes alone (counts in L19).

### L19 (2026-11-12, third pass) Verification

Each file alone with a temporary HOME and CODEX_HOME, pass/fail: codex-trust-override 26/0, codex-provider-evidence 54/0, team-exec 54/0, execution-adapters 11/0, codex-sandbox 28/0, codex-write-containment 12/0, readonly-containment 19/0, run-spawn-adapter 25/0, readonly-codex-sandbox 4/0, delegated-execution-containment 5/0, codex-delegated-write-os-wrap 5/0 and the twelve hermetic files (codex-agent-message-summary 9/0, exec-v1 6/0, redirect-wrapper-exec 12/0, t4-consumers 6/0, unverified-review-exec 17/0, execution-worktree-orchestrator 8/0, routing-trace 34/0, run-cli 4/0, run-manager 24/0, run-privacy 1/0, runtime-permission-authority 6/0, t33-per-launch-model 5/0); the twelve also pass with no `CODEX_HOME` set and the probe active, with zero reads of the default Codex config. Argv differential unchanged (L3). Real global Codex config sha256 d85e4fd029ad8300c2d31bd6bdb71359cbc287ad948b473a6d2c907f114a98e3, size 14748, unchanged. Probe sweep over the test tree: 358 test files that mention an adapter, launcher, `codex` or the kairo binary were run under the probe (4747 ok; the one failure is `test/sync-sdd-plan-output.test.js`, a file unrelated to Codex that hung in this run and was killed, it passed in the previous sweep). Reads of the default Codex config in the tree: 2, both in `test/admission-routes-active.test.js` (entry `runTeamExecCli` at line 261, reached from the calls at lines 268 and 274); that file is outside the allowed surfaces and is listed for classification. Every other test file: zero.

### L20 Every existing expectation changed across the three passes

First pass: none (only new tests appended to `test/codex-sandbox.test.js`; its imports extended).
Second pass:
- `test/codex-write-containment.test.js`, "strict adapter uses only profile/never/ignore-config; ordinary argv stays byte-identical": strict argv expectation now starts with `-c projects={"<root>"={trust_level="untrusted"}}` (strict ignores the user config, S14).
- `test/readonly-containment.test.js`, "e2e codex read-only: ... standard keeps --approve-for-me": the writable half now expects the untrusted pair first, under an empty temporary `CODEX_HOME` (no decision).
- `test/team-exec.test.js`, `test/execution-adapters.test.js`: no expectation changed; only the hermetic Codex home and, in team-exec, a seeded trusted decision so the five argv expectations keep their old value.
Third pass:
- `test/team-exec.test.js` tests "preflight once per call" and "evidence failures never change the exit code": restored to no decision (`trust: 'none'`), expectations as originally written.
- `test/codex-provider-evidence.test.js`: no existing case changed; the helper `world()` accepts `args` as a function of the launch identity (existing array callers unchanged).
- Twelve hermetic files: no expectation changed.

## Known limits

- Only the user config layer (`$CODEX_HOME/config.toml`) is read for trust decisions; system, profile-v2 and cloud layers that could carry a `projects` table are not read (A1).
- Strict mode follows the confirmed policy S14: the override is always applied and the persisted decision is ignored; this was not exercised against Codex (`app-server` does not take `--ignore-user-config`).
- The `codex exec` route has not been verified with a model; only argv, unit tests and the app-server `thread/start` path were checked (L4, L8). The plan for one controlled test is in L9.
- Behavior on Codex versions other than 0.167.0 is not verified (the write gate, lookup order, merge semantics and the global `-c` position were read at tag rust-v0.167.0).
- Windows path-key case folding is not implemented (A2).
- A change of the Codex config, or of the git registration of a worktree, made by another process between the trust lookup and the start of Codex is not prevented by this fix; closing that window would need an OS-level guard (for example a read-only bind of the Codex config for the child). The lookup is placed as late as the code allows (supervisor and sandbox launcher: right before the spawn, after every awaited step) but `team-exec.js` still awaits its ledger writes between `buildLaunch` and the spawn.
- The user config is read only if it is a regular file (or a link to one) of at most 1 MiB, valid UTF-8 and accepted by the built-in TOML reader (combined depth of the table header path, the dotted key components under it and nested values at most 64; at most 10000 keys); anything else refuses the launch.
- The TOML reader is a hand-written subset of TOML 1.0, not a certified TOML implementation. What it guarantees: anything it cannot read with certainty in the file (a malformed scalar, a duplicate or redefined table, a multi-line key, an inline table that is multi-line or has a trailing comma, a value outside 64-bit range, too deep, too many keys, unreadable bytes) makes the trust state unknown and refuses the launch. Residual risk, given that Codex itself exits on an invalid user config (Log L33) and so cannot write trust from one: a file that both a conforming parser and Codex accept but that this reader interprets differently, and valid TOML 1.1 syntax this reader refuses (an availability cost, not a trust write).
- Accepted residual risks of the final containment fix (L36 section 4): (1) a concurrent change of the Codex configuration between the trust check and the execution is not prevented; the lookup is placed as late as the code allows and no atomicity is claimed (TOCTOU). (2) A system or managed configuration layer is not interpreted (A1); when one prevents determining the effective trust the launch is refused, and an unreadable state is never treated as trusted. (3) The behavior is tested against Codex 0.167.0 only; any version change requires revalidation. (4) The conservative reader may reject valid TOML (an availability cost); it fails safely, refusing the launch with the clear diagnostic "Kairo did not assume trust". None of these silently raises permissions; if one allows an unauthorized global write under the supported conditions, #10 stays blocked.

### L21 (correction batch) Item 1: omitted cwd (`codex-trust.js` `resolveCodexTrust` / `prepareCodexTrust`, `codex.js` `buildCodexLaunch`)
A writable launch without a cwd inherits the parent directory, so the lookup now uses `process.cwd()` canonicalized, and `buildLaunch` returns that canonical directory as the launch cwd (lookup and spawn bound to the same directory). An empty or non-string cwd refuses with `CODEX_TRUST_UNKNOWN`; a cwd that does not exist still adds nothing; read-only is untouched (its cwd stays as given, possibly undefined). The old test that preserved the exception ("a launch without a cwd ... keeps the exact previous argv") was replaced by the tests "an omitted cwd resolves to the canonical current directory ...", "an omitted cwd with an unknown trust state refuses ..." and "an empty or non-string cwd is invalid input ...".

### L22 (correction batch) Item 2: one effective environment
`buildCodexLaunch` uses `effectiveEnv = options.env ?? process.env` for the Codex home lookup and returns that same object as `launch.env` (a relative `CODEX_HOME` is resolved against the child's canonical cwd). Callers: `run-supervisor.js` passes no env, so lookup and child both use `process.env`; `team-exec.js` passes `deps.env ?? process.env` and spawns with `launch.env`, so the child gets exactly the lookup environment (for `--verify-provider` the trusted environment is built from the same `deps.env`, and its `CODEX_HOME` is the same resolved value); the sandbox launcher looks up with `{ CODEX_HOME: resolvedCodexHome }`, the very value it puts in the child's allowlisted environment. Tests assert the spawned child's `CODEX_HOME`: adapter ("the lookup uses the environment the child receives"), supervisor (spawn options), team-exec (plain and verified paths), sandbox ("the child receives the Codex home the trust lookup read").

### L23 (correction batch) Item 3: alias spelling
Decision lookup for the cwd now uses only the canonical directory given to the child. Regression test: trust recorded only under an alias path, launch through the alias: the override is emitted for the canonical identity, the launch cwd stays the alias as given, and the config is untouched.

### L24 (correction batch) Item 4: one canonical key
The builder emits exactly one key in every case: the canonical trust root (or the physical cwd for a non-git directory), or the physical cwd key in the shadow case. Spellings READ for existing decisions, and why: the physical cwd (the only cwd spelling the child has); the canonical trust root; and the root spelling Codex derives from a linked worktree's gitdir pointer text, because Codex's own lookup tries that spelling after the canonical one when it resolves the main checkout root. The evidence checker (`isCodexTrustOverrideValue` plus `expectedTrustOverride`) now requires exactly one entry, `trust_level = "untrusted"`, whose path is its own realpath (checked on the filesystem), equal to the builder's value for the launch identity. Real guarantees of the checker after this change: only the reasoning-effort override and, at most once, the adapter's own untrusted override for this launch's canonical identity are accepted; it grants nothing (the evidence matrix test shows status, reasons, `providerVerified` and `rolloutLinked` do not change with the override); a second table, a second key, a non-canonical or other-project path, a trusted value, extra keys, other config parameters and any override when the adapter would emit none are `argv-disallowed`; it validates identity at check time, so a config changed after the launch was built is not detected.

### L25 (correction batch) Item 5: TOML reader (`parseToml` in `codex-trust.js`)
- Dotted assignment creating a table then a header redefining it: tables created by dotted keys are tracked and a later table header for the same table is a TOML error, hence unknown (a sub-table header below such a table is still legal).
- Multi-line keys: a key starting with a triple double quote or a triple single quote is rejected (a newline inside a single-line key already was).
- Dates and times: the scalar pattern tried numbers before dates, so `1979-05-27` failed on its trailing characters; date and time alternatives now come first. Pinned: date, offset date-time with fraction, local date-time with space, time, hex, underscores, exponent, `+inf`, arrays and inline tables of dates, with a decision table next to them (decision recognized) and without (override emitted); a malformed date still refuses.

### L26 (correction batch) Item 6: bounded read
Before parsing: `statSync` (follows a link to a dotfiles file), must be a regular file, at most 1 MiB (`MAX_CONFIG_BYTES`; a real config is a few KB), then `open` with `O_RDONLY | O_NONBLOCK` and an `fstat` of the opened descriptor (a swap after the stat is caught), a read capped at the stat size, strict UTF-8, and parser nesting at most 64. A dangling link, FIFO, directory, link to a directory, oversized, over-nested and invalid UTF-8 files each raise `CODEX_TRUST_UNKNOWN` ("Kairo did not assume trust") from `buildLaunch`, before the supervisor records anything beyond the failure transition it already performs. Test: "a FIFO, a directory, an oversized file, a too deeply nested file and a link to a directory each refuse without hanging" (own 20 s timeout, each refusal under 5 s). Note: the descriptor-level checks are redundant with the stat checks for these cases, so removing the stat checks alone does not fail the test; the old `readFileSync` would hang on a FIFO and is not exercised.

### L27 (correction batch) Item 7: check-to-launch window
`run-supervisor.js`: the `adapter.buildLaunch` block (with its failure transition) moved after the awaited admission checks to immediately before `spawnImpl`, a block move with no other change. `codex-sandbox.js`: the trust computation moved from before the work-directory creation to right after the profile write, immediately before the spawn; test "the trust lookup runs after the awaited preparation" changes the config during the profile write and shows the launch-time state decided. `team-exec.js` was not moved (it awaits ledger writes after `buildLaunch`; restructuring it is not a small local change) and is named in Known limits. The residual window is stated there in plain words.

### L28 (correction batch) Item 8: sandbox launcher tests
Every launcher test in `test/codex-sandbox.test.js` goes through a helper that gives it a fresh existing snapshot directory and either its explicit Codex home or, when the test omits both, a temporary HOME with `CODEX_HOME` unset (restored afterwards). The default-home test sets a temporary HOME itself and asserts `join(homedir(), ".codex")` and `join(tempHome, ".codex")`. No assertion was changed; two tests were added (child home, lookup timing).

### L29 (correction batch) Item 9: supervisor baseline
The supervisor refusal test now takes the config hash before calling `supervisePreparedRun` and compares it afterwards; the known-state test also asserts the spawned child's `CODEX_HOME`, cwd and that no config was created.

### L30 (correction batch) Item 10 and expectation changes
Document updates: objective by mode, A4 corrected, checker guarantees (L24), Known limits. Existing expectations changed in this batch: `test/team-exec.test.js` "R2b without --verify-provider launch ...": `call.options.env` is now asserted equal to the environment passed to the launch (`f.env`, with its `CODEX_HOME`) instead of `process.env`, because the child receives the lookup environment (identical in production, where `deps.env` is unset); the verified-launch test also asserts the child's `CODEX_HOME`. `test/codex-trust-override.test.js`: the two "previous behavior" tests about an omitted cwd and about `env` were replaced (L21, L22). `test/codex-provider-evidence.test.js`: the "decision exists" test seeds the canonical path (an alias entry is no longer consulted); one test added for exactly-one-canonical-entry. RED/GREEN note: for this batch the fixes were written before the tests; the tests were then shown to fail when each behavior was mutated back (alias spelling consulted, omitted cwd skipped, number pattern before dates, dotted redefinition allowed, multi-line key allowed, child env not the lookup env), and pass on the corrected code.

### L31 (second correction batch) Point 1: directory binding (`codex-trust.js` `canonicalDirectory` line 54, `canonicalLaunchDirectory` 59, `resolveCodexTrust` 509 region, `prepareCodexTrust` 569; `codex.js` 45 and 75)
RED (tests written first, run before the fix): "a cwd such as /A/link/.. is the directory a chdir reaches", "a relative cwd is joined to the current directory without lexical normalization", "every writable launch returns the canonical directory ... strict", "supervisor: a cwd with a link and a dot-dot ...", and in the other files "trust: a cwd with a link and a dot-dot ..." (team-exec) and "a snapshot path with a link and a dot-dot ..." (sandbox) all failed. Cause: `path.resolve` normalized `..` lexically before the links were resolved. Fix: the cwd is canonicalized with `fs.realpathSync.native` (the kernel's realpath, so links are resolved component by component and `..` follows the resolved directory); a relative cwd is joined to the current directory by string concatenation, never normalized; the gitdir pointer targets use the same non-normalizing join. Every writable launch now returns that canonical directory as its cwd, so the looked-up and the child's directory are the same by construction: exec adapter (`launch.cwd`), team-exec (spawns with `launch.cwd`), supervisor (spawns with `launch.cwd`), sandbox launcher (spawns with `trust.cwd`). Strict launches canonicalize the cwd before building the write profile (`codex.js` line 45), so the containment profile covers the directory the child runs in (the profile builder itself still normalizes lexically, see For classification). Existing expectations changed because of the returned canonical cwd: `test/codex-trust-override.test.js` "a decision recorded only under an alias path ..." (cwd is now the canonical directory instead of the alias) and `test/team-exec.test.js` "exec codex uses adapter argv ..." (`call.options.cwd` is the canonical directory for codex, as given for the other providers).

### L32 (second correction batch) Point 2: environment binding (`codex-trust.js` `resolveCodexHomeDir` 31, `finalizeCodexEnvironment` 47; `codex-sandbox.js` `resolveCodexHome` 84 and 228; `team-exec.js` line 267)
RED before the fix: "the default Codex home comes from the HOME of the child environment", "a CODEX_HOME that is set is made absolute ... and pinned", "supervisor: the child receives the HOME and Codex home that were read", team-exec "the Codex home is the one of the child environment ... plain path" and "... verify-provider path", sandbox "the default Codex home comes from the HOME of the source environment ..." failed. Choice made: derive the home from the finalized child environment (CODEX_HOME when set, made absolute against the child's cwd by concatenation; else the HOME of that environment; else the operating system home) and PIN only a CODEX_HOME that was set and relative (copy; the caller's object is untouched; an absolute one leaves the object as it is). A child with NO CODEX_HOME is NOT pinned: Codex requires an explicit CODEX_HOME to exist while it creates `~/.codex` on demand, so pinning would change its behavior for a fresh install; equality is by construction instead, because the lookup and Codex both derive the default home from that same environment's HOME. One finalized object per call site: exec adapter returns it as `launch.env`; team-exec spawns with `launch.env`, and for `--verify-provider` builds the trusted environment from that same `launch.env` (so its pinned `CODEX_HOME` is the home that was read; `resolveCodexHome` now uses the HOME of the source environment); the sandbox launcher builds its allowlisted child environment first and passes that object to the lookup and to the spawn; the supervisor spawns with a copy of `launch.env` made by `buildOrchestratedRuntimeEnv` (same HOME and CODEX_HOME values; it only adds orchestration keys, and the supervisor test asserts the spawned values). Each test asserts the home that was read (a decision seeded only there) and the home or HOME the child receives.

### L33 (second correction batch) Point 3: invalid TOML in Codex, and the stricter reader
Source at rust-v0.167.0 (paths under `codex-rs/`): `config/src/loader/mod.rs` lines 602-606 parse the user `config.toml` with `toml::from_str(&contents).map_err(...)?`, so invalid TOML is an `Err` that propagates through `load_user_config_layer` (516-536) and the layer stack load (296-305). `exec/src/lib.rs` lines 830-857 (`Err(err)` arm, message "Error loading config.toml", `std::process::exit(1)` at 856) and the `build_config(...).await?` at 623-640 stop `codex exec`; in the app-server, `app-server/src/request_processors/thread_processor.rs` lines 1457-1460 return the config load error from `thread/start` BEFORE the trust-write gate at 1479-1483. Conclusion: Codex refuses to start on an invalid user config; it never continues with defaults and never reaches the trust write. Consequence for the risk: misreading an invalid file as valid cannot lead to a Codex trust write (Codex exits first), so accepting an invalid file only produces a launch that fails in Codex; the dangerous direction is a file that BOTH a conforming parser and Codex accept but that this reader interprets differently, which is why the reader is strict. Tightening (`codex-trust.js` scalar grammar from line 40, `validDateTime` 93, `validNumberOrBoolean` 104): integers without leading zeros, with single underscores between digits and within signed 64 bits (hex, octal and binary unsigned and within 63 bits), floats with digits on both sides of the dot and a non-empty exponent, `inf` and `nan` with an optional sign, lower-case booleans, the four date-time forms with calendar validation (month, days per month with leap years, hour 23, minute 59, second 60, offset hour 23 and minute 59, seconds required), strings with only valid escapes and no raw control characters, inline tables on one line without a trailing comma. RED: "malformed values placed before a trusted project table each yield the unknown state" failed (a leading-zero integer and others were accepted); the table has 47 malformed inputs, each refused, and 36 valid counterparts that are still read ("the valid counterparts are still read" passes before and after).

### L34 (second correction batch) Point 4: combined depth and key limits (`codex-trust.js` lines 70-71 `MAX_TOML_DEPTH` 64 and `MAX_TOML_KEYS` 10000, 200 key counting, key path check in `parseKeyPath`, `parseValue(keys.length)` and `parseValue(depth + keys.length)`)
Dotted key components, table header components and nested values now share one depth budget (a dotted key adds its component count to the nesting of its value, inline tables add the component count of each key), and every key component read counts against the key limit. RED: "a deep dotted key, a deep table header, deep nesting and very many keys each refuse quickly" failed (a 100-component key and header passed the old nesting guard, and 20000 keys were read). Now each of the four cases (100-component dotted key, 100-component header, 40 components plus 40 array levels, 20000 keys) raises the typed refusal in under 3 seconds, and ordinary depth is still read.

### L35 (second correction batch) Model-free scenarios rerun, and verification
Because the cwd and environment handling changed, the six scenarios a to f were run once each against codex-cli 0.167.0 with the corrected builder (the two extra non-git observations h0 and h1 were skipped): all six PASS (override applied with the physical key and no config written; trusted and untrusted respected and byte-identical; linked worktree uses the main checkout root; merge confirmed; sandbox and approval fields unchanged). Evidence of the previous run is kept in `evidence-before-second-correction-batch/`; console in `run-console-second-batch.txt`. Real global Codex config sha256 d85e4fd029ad8300c2d31bd6bdb71359cbc287ad948b473a6d2c907f114a98e3 before and after.

### L36 (2026-11-13) Product owner decision, verbatim

```
## Decisión: `OD-KAIRO-SECURITY — FINAL_CONTAINMENT_FIX`

Elijo la opción A: autorizar una tercera corrección estrictamente acotada y congelar la implementación.

No considero adecuado publicar Kairo con dos posibles inconsistencias de aislamiento ya identificadas, aunque requieran rutas poco habituales.

Tampoco quiero otro ciclo indefinido de revisiones que siga ampliando el alcance del cambio.

### 1. Autorización final

| Punto                                                     | Decisión       |
| --------------------------------------------------------- | -------------- |
| Directorio — canonicalización de `cwd`                    | Corregir       |
| Entorno — resolución consistente de `HOME` y `CODEX_HOME` | Corregir       |
| Profundidad — encabezados TOML                            | Corregir       |
| Ampliar superficie a los archivos necesarios              | Autorizado     |
| Tercer rechequeo de Codex                                 | No autorizado  |
| Llamadas a modelos                                        | No autorizadas |
| Modificar configuración global                            | No autorizado  |

### 2. Contrato técnico

A. Directorios

La identidad de confianza y el perfil de contención deben utilizar una misma ruta canónica, resuelta antes de construir el lanzamiento.

No debemos mezclar una ruta calculada léxicamente con otra resuelta mediante el sistema de archivos.

Si no puede resolverse de manera segura, el lanzamiento debe rechazarse.

B. Entorno

La resolución de `HOME` y `CODEX_HOME` debe realizarse una sola vez por lanzamiento y reutilizarse para la verificación de confianza y la ejecución.

Con `--verify-provider`, no debe existir una segunda construcción del entorno que cambie la identidad ya verificada.

Las pruebas deben incluir rutas con symlinks y `..`, utilizando exclusivamente directorios temporales.

C. Parser TOML

Corregir el cálculo de profundidad para incluir tanto el encabezado de tabla como las claves anidadas.

Mantener el comportamiento conservador: configuraciones que excedan los límites deben rechazarse, no interpretarse parcialmente.

### 3. Validación de cierre

Autorizo una única pasada de cierre:

1. Reproducir los tres casos reportados antes y después de la corrección.
2. Ejecutar las pruebas focalizadas del helper, ambos lanzadores, supervisor y verificador de evidencia.
3. Confirmar que las configuraciones reales siguen intactas.
4. Revisar manualmente el diff completo y comprobar que no cambian permisos, sandbox ni contratos ajenos.
5. Crear los commits por unidad y congelar la rama.
6. Ejecutar una sola suite serial completa sobre el código congelado.

Si aparecen nuevos hallazgos durante esta validación, deben clasificarse, no corregirse automáticamente. Una regresión que afecte seguridad o aislamiento impide integrar la rama.

### 4. Riesgos que aceptamos como límites conocidos

| Riesgo residual                                                    | Tratamiento                                                                  |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Cambio concurrente de configuración entre verificación y ejecución | Documentar TOCTOU; no atribuir garantías de atomicidad                       |
| Configuración de sistema o administrada no interpretada            | Documentar alcance y rechazar cuando impida determinar la confianza efectiva |
| Dependencia de Codex 0.167.0                                       | Fijar compatibilidad probada y requerir validación al cambiar de versión     |
| Rechazo de TOML válido por el lector conservador                   | Aceptable si falla de manera segura y con diagnóstico claro                  |

Estos límites no autorizan silenciosamente elevar permisos. Si alguno permite una escritura global no autorizada bajo las condiciones soportadas, #10 permanece bloqueado.

### 5. Estado hacia producción

#10 continúa como `BLOCKER` hasta comprobar la corrección en la ruta real `codex exec` de Kairo.

Después de congelar esta rama, las prioridades son integrar la corrección validada, cerrar el desfase del plugin distribuido y terminar el triage de dependencias. La comprobación de células autónomas multiproveedor sigue siendo otro gate independiente.

Autorización definitiva: opción A, sin otro ciclo de Codex.

Quiero terminar esta corrección, no rediseñar la seguridad de Codex.

El principio permanece: Kairo debe poder ejecutar agentes autónomamente dentro de límites confiables, sin modificar silenciosamente la configuración personal ni depender de permisos excesivos.
```

### L37 (2026-11-13, third correction batch) Point 1 reproduced and fixed: one canonical directory for trust and containment
Before (RED, tests written first): "the write profile binds the directory a chdir reaches ...", "a cwd that cannot be resolved by the kernel refuses the profile ...", "the strict launch uses one canonical path ...", "the write canary and its evidence use the canonical directory ..." and "supervisor: a strict launch is preflighted, contained, trusted and spawned in one canonical directory" (all in `test/codex-write-containment.test.js`) failed: the strict supervisor preflight passed the raw cwd to `buildCodexWriteProfile`, which used the JS `fs.realpathSync` (it normalizes `..` lexically before resolving links), so `/A/link/..` bound the profile and the canary evidence to `/A` while the trust identity and the process chdir reached `/B`; and a cwd such as `A/missing/..` was accepted lexically as `A`. After: `canonicalDirectory` in `codex-trust.js` (line 58, now exported) is the single resolver (kernel realpath, links component by component, a relative path joined to the current directory, no lexical normalization); `buildCodexWriteProfile` and the sandbox canary in `src/global/runtime/codex-write-containment.js` (lines 39 and 74) use it by default (an injected resolver is only for tests) and refuse with `isolation_unavailable` when it throws; `codex.js` line 46 no longer pre-canonicalizes with a fallback that swallowed errors, it passes the cwd to the profile builder, which canonicalizes or refuses; `canonicalLaunchDirectory` was removed (it had no other caller). All 18 tests of the file pass; the supervisor test shows the spawn cwd, the override key and the write-profile key are the same canonical directory.

### L38 (2026-11-13, third correction batch) Point 2 reproduced and fixed: one Codex home per launch
Before (RED): sandbox "resolveCodexHome never normalizes dot-dot lexically ...", "a HOME with a link and a dot-dot reads and passes on the Codex home a chdir would reach ..." and "an explicit relative Codex home is refused ..." failed; team-exec "a HOME with a link and a dot-dot selects the Codex home a chdir reaches, verify-provider path" and "under --verify-provider no second environment construction can change the home that was read" failed. Cause: `resolveCodexHome` built the default home with `path.join`, which normalizes `HOME/..` lexically, while the trust lookup concatenates; under `--verify-provider` the environment was derived a second time and could name a different home than the verified one. After: (a) `codex-sandbox.js` line 90: `resolveCodexHome` delegates to `resolveCodexHomeDir` of `codex-trust.js` (concatenation, no normalization) when CODEX_HOME or HOME is set; with neither set it keeps its previous default (the home of this process, test 19 unchanged); (b) `codex-sandbox.js` line 236: the Codex home is resolved once and the launch is refused if the trust environment names another one (an explicit relative `codexHome` argument, which would have been made absolute a second time); (c) `team-exec.js` line 270: under `--verify-provider` the Codex home is resolved once from the finalized launch environment and cwd and passed to `prepareVerifiedCodexLaunch` (new `codexHome` argument, `codex-provider-evidence.js` line 394) which uses it as is; line 274 refuses the launch (nothing spawned, no ledger row) if the verified environment's home is not the one resolved. The pinning of a CODEX_HOME in the verified and sandbox environments is the base behavior and is unchanged; it now pins the very string the lookup read.

### L39 (2026-11-13, third correction batch) Point 3 reproduced and fixed: header depth plus key depth
Before (RED): "a table header and the dotted keys under it share one depth budget", "a table header, its keys and nested inline values or arrays share the same depth budget" and "a config over the depth limit is rejected as a whole ..." failed (a header of 40 components with a key of 40 components, and a header of 30 with 40 array or inline levels, were read although the combined depth was 70 to 80). After: `parseToml` in `codex-trust.js` records the component count of the current table header (`headerDepth`, line 119, set at line 308 for `[a.b]` and `[[a.b]]`), `parseKeyPath(base)` (line 211) fails when base plus key components exceed 64 (top-level keys use `headerDepth`, keys inside inline tables use the enclosing depth), and top-level values start at `headerDepth + keys.length` (line 339). Boundary pinned: 32 + 32 read, 33 + 32 and 32 + 33 refused. Over-limit files raise the existing `CODEX_TRUST_UNKNOWN` ("Kairo did not assume trust") for the whole file; a trusted table before the excess is not used.

### L40 (2026-11-13, third correction batch) RED and GREEN counts
RED on the working tree before any source change (13 new tests, each a rule the decision names): `test/codex-write-containment.test.js` 18 tests, 5 failed and 13 passed (the sixth new test, "previous behavior ...", passed); `test/codex-sandbox.test.js` 35 tests, 3 failed and 32 passed; `test/team-exec.test.js` 61 tests, 2 failed and 59 passed (the plain-path HOME variant and "the verified environment pins exactly the Codex home that the trust lookup read" passed, they pin previous behavior); `test/codex-trust-override.test.js` 53 tests, 3 failed and 50 passed (the fourth new test, "previous behavior ...", passed). GREEN after the fix: containment 18 pass 0 fail, sandbox 35/0, team-exec 61/0, trust-override 53/0, codex-provider-evidence 55/0, execution-adapters 11/0, run-manager 24/0. One transient failure on the way: `test/codex-sandbox.test.js` test 19 ("defaults CODEX_HOME to ~/.codex ...") failed when the default home used the operating system home instead of `homedir()`; the fallback was restored to the previous default instead of changing the expectation.

### L41 (2026-11-13, third correction batch) Existing expectations changed
None. Only tests were added (`test/codex-write-containment.test.js`, `test/codex-sandbox.test.js` plus `symlinkSync` in its imports, `test/team-exec.test.js`, `test/codex-trust-override.test.js`); no existing assertion was edited. Behavior notes: a relative `CODEX_HOME` in the sandbox launcher's source environment is now made absolute against the current directory of the process when resolved (before it was passed through relative and made absolute against the snapshot by the trust step); an explicit relative `codexHome` argument is refused.

### L42 (2026-11-13, third correction batch) Verification
Focused files, pass/fail with a temporary HOME and CODEX_HOME: codex-trust-override 53/0, codex-sandbox 35/0, team-exec 61/0, codex-provider-evidence 55/0, codex-write-containment 18/0, execution-adapters 11/0, run-manager 24/0; also readonly-containment 19/0, run-spawn-adapter 25/0, delegated-execution-containment 5/0, codex-delegated-write-os-wrap 5/0, readonly-codex-sandbox 4/0 (this one runs the real `codex sandbox` subcommand, no model call). Real global Codex config sha256 d85e4fd029ad8300c2d31bd6bdb71359cbc287ad948b473a6d2c907f114a98e3 unchanged after the run. Sandbox mode, approval policy, permission flags and argv contracts are unchanged: the diff of this batch touches only path resolution, the TOML depth bookkeeping and the new refusals.

### L43 (2026-11-13, closing validation pass) Decision OD-KAIRO-SECURITY FINAL_CONTAINMENT_FIX (L36 section 3)
Work-unit commits created by the parent on `fix/codex-trust-override` over base b0e3bb9b4 (27 files, 2788 insertions, 78 deletions in total): 78f339e6e `fix(runtime): keep Codex from persisting project trust on Kairo launches` (trust helper, adapter wiring, write containment profile sharing the canonical directory, supervisor refusal path, combined TOML depth, with their tests); 482e766d7 `fix(team): bind the Codex trust check to the launched home and directory` (sandbox launcher, team exec verify-provider path with one Codex home per launch, evidence checker, with their tests); f81d5ca63 `test: isolate Codex launch tests from the real Codex home` (eight test files, a temporary CODEX_HOME each, no assertion changed); 17eeabb4c `docs(odd)` (this feature document). Tasks T1 to T13 are contained in the first three commits. The code is frozen at f81d5ca63; later commits on this branch are documentation only.

Step 1, reproduction before and after: see L37 to L40 (13 new tests failed on the unchanged tree, all pass after the fix).

Step 2, focused tests re-run by an independent runner (not the writer) with a temporary HOME and CODEX_HOME, 7 of 7 commands with 0 failures: codex-trust-override 53, codex-sandbox 35, team-exec 61, codex-provider-evidence 55, codex-write-containment 18, execution-adapters 11, run-manager 24.

Step 3, real configuration intact: the SHA-256 of the real Codex config was d85e4fd029ad8300c2d31bd6bdb71359cbc287ad948b473a6d2c907f114a98e3 before and after the focused run and before and after the full suite, the same value as in every earlier pass. Only the hash was computed; the contents were not read.

Step 4, manual review of the full source diff by the orchestrator: no changed line touches a sandbox flag, an approval or permission setting, or `default_permissions`; the only argv addition is the trust override pair; the bypass flag of the sandbox launcher and the read-only arguments are unchanged context; the removed helper `canonicalLaunchDirectory` has no remaining reference in `src` or `test`. One behavior change noted for the record: a relative CODEX_HOME in the sandbox launcher source environment is now made absolute against the process working directory, and an explicit relative `codexHome` argument is refused.

Step 5, commits and freeze: as listed above.

Step 6, one full serial suite on the frozen code, run once by an independent runner at HEAD 17eeabb4c with the normal environment: `npm run test:cool` exited 0 with tests 5778, pass 5778, fail 0, cancelled 0, skipped 0, todo 0, duration about 37 minutes (2234129 ms). Observation reported as seen: the TAP plan line reads 1..5770 while the summary reports 5778 tests. The worktree was clean before and after the run.

Deviation recorded honestly: during the third correction batch the writer ran `test/readonly-codex-sandbox.test.js`, which executes the real `codex sandbox` subcommand (no model call, temporary CODEX_HOME). The handoff had forbidden running the codex binary. The full suite of step 6 runs that same test by design.

No third Codex recheck was run and no provider model was called in this pass, as the decision requires.

New findings from this pass, classified and NOT corrected (decision L36 section 3): (1) `src/global/runtime/readonly-containment.js` line 47, `resolveReadOnlyRoot` defaults to the JS `realpathSync`, the same class as point 1 of this batch, on the read-only path, which cannot write the cwd and so cannot make Codex persist trust; severity low to medium, follow-up. (2) `src/global/team/codex-sandbox.js` line 143, `buildCodexSandboxProfile` defaults its home with a lexical join of the process home; the launcher always passes the resolved home, so it is not on the launch path; severity low. (3) `test/admission-routes-active.test.js` lines 261 to 274 read the default Codex config (already in L19); severity low, test hermeticity. None is a security or isolation regression caused by this change.

State: the branch is frozen. Finding 10 stays BLOCKER until the correction is verified on Kairo's real `codex exec` route (decision L36 section 5); that check needs a model call and is not authorized by L36. Not pushed, not merged.

### L44 (2026-11-13, round 5) End-to-end verification on the real codex exec route (round 5): FIX_VERIFIED_E2E
Authorizations, product owner decisions recorded verbatim in `odd/tasks/kairo-runtime-mvp.md`: CODEX_REAL_EXECUTION_APPROVED (L86), CODEX_0.168_REVALIDATION_APPROVED (L87), R4_DAEMON_COEXISTENCE_APPROVED (L88), R5_FINAL_EXECUTION_APPROVED (L89), TRANSIENT_PROCESS_ALLOWLIST_APPROVED (L91). One model call was authorized and one was made.

Path to the round. Round 3 stopped at block A1 before any model call because the Codex standalone installer had updated itself from 0.167.0 to 0.168.0. Gate A for 0.168.0: the release tags rust-v0.167.0 and rust-v0.168.0 were compared (trust resolution, overrides, persistence and environment unchanged; the approve-for-me flag expands to the same three overrides in both; the writable roots function is identical); the six model-free scenarios a to f passed on 0.168.0; a run-time differential sandbox probe gave the same enforcement matrix on both binaries. Round 4 stopped at block B3 before any model call on a runbook expectation about the Claude seats (a fresh temporary Kairo home has no Claude access evidence); it was closed cleanly with result INCONCLUSIVE. Before round 5, two rehearsals without model and without the admission contract ran the flow up to the point before block B1 and through closure with no stop, and function-level tests found and corrected four defects of the kit procedure: a zsh variable modifier in the argv precondition; the executable verdict relying on the process name reported by ps instead of the physical executable; a race in the live scan that marked the launch's own child as foreign; the kit PATH lacking the directory of lsof. None was a defect of the product.

The round (kit release-v0.37.0-pilot-evidence/final-e2e-trust-fix-r5). Core: the fix worktree at HEAD dd2a11aa4, clean, implementation exactly f81d5ca63; the diff against the base 6259456e4 outside odd and test is limited to the seven files of the fix; kairo 0.37.0-beta.1 was invoked from that worktree, never from PATH. Codex: binary pinned by its versioned release path, codex-cli 0.168.0, sha256 1b7ee0f02650f3e2d31f50232699f667a1cbe60f431a57e118f2e785fe372c4b, identical before and after the exec. A new temporary project (project key 38fc5afd7fc1b4a6) with trust state none and a temporary Kairo home; the real HOME was used only for the existing Codex subscription credentials. The product owner ran block B1 (admission enable and activate) in his own terminal against the temporary Kairo home; the contract was active and effective only there. The prelaunch gate printed that all nine preconditions hold. The adapter precheck showed the launch: the per-invocation projects override marking the physical project path untrusted, then the model gpt-6-luna, exec, json, approve-for-me and the prompt "Reply with the single word OK.". The single call was kairo team exec with provider codex, model gpt-6-luna, role Reviewer, started 16:51:10 UTC; the block ran from 16:51:06 to 16:51:20 UTC; exit 0; standard output OK. No retry. The real codex command line sampled from the live process carried the untrusted override for the physical project path and ended with exactly the expected arguments; the physical executable read with lsof was the pinned 0.168.0 file. Real Codex config (config.toml in the real Codex home): SHA-256 d85e4fd029ad8300c2d31bd6bdb71359cbc287ad948b473a6d2c907f114a98e3 and size 14748 before the exec, after the exec and at closure; 48 projects table headers before and after; no entry for the round project. The guard over 36 protected files and 5 folders reported no change. One new Codex session file was created, as expected, recording the model gpt-6-luna. The two approved resident Codex processes kept their identity before the launch, after the exec and at closure; no foreign Codex process; no transient process was seen in any inventory. Evidence: one launch row and one outcome row in the ledger and one exec row in the routing trace, all with the execution id c69df2bb-466c-4613-a614-07e2f4f736f0; task id status linked. Closure: contract deactivated (inactive, not effective); checksums verified for 143 files; the Z5 capture sealed by Z6; the reservation file kept.

Verdicts printed by the card: Transport PASS; Identity PASS (served model gpt-6-luna, authorized model gpt-6-luna); Trust PASS; Global configuration PASS; Sandbox PASS (no widening token; the session recorded approval policy on-request and sandbox policy workspace-write, as information); Executable PASS; Evidence PASS; Resident processes PASS; Closure PASS; ROUND RESULT (final) PASS; FINAL RESULT FIX_VERIFIED_E2E, pending integration in the release candidate. Governance NOT PASS (known gap, directive ABSENT): the direct exec route carries no directive block; by the product owner's decision it is classified separately and is not an input of the isolation result.

Limits and observations. The fix is verified on branch `fix/codex-trust-override`; it is not integrated in the release candidate, not pushed and not merged. Lifting the publication block requires integrating it into the candidate and checking that the candidate keeps the validated behavior. Verified with Codex 0.168.0 on macOS, in normal (non-strict) mode, for one new project without a trust decision, on the direct team exec route; strict mode and the sandbox launcher were covered by unit tests and by the model-free scenarios, not by this call. Closure block Z2 printed "STOP pending verdicts present (report them)": the one delegated result of the exec awaits a verdict in the temporary Kairo home, as in round 2; no STOP flag was raised and it is not an isolation criterion. Block D6 exited with status 1 although every isolation verdict passed: its last command is a search for an INCONCLUSIVE verdict line that found none; recorded as a cosmetic defect of the kit. The exec standard error held one line, "Reading additional input from stdin...". The independent blockers remain: compatible distribution of the Claude plugin 0.9.1, dependency triage, and the validation of autonomous multi-provider cells.
