# Governed first run

Objective: first governed real run with the provisional official team.
Branch: feat/governed-first-run from c61d89bb1. Test runner: scripts/test-sandboxed.sh with `node --import ./test/helpers/test-isolation-preload.mjs --test`.

## Specs

- S1 (plan step 1, owner text verbatim): "Paso 1. Gate minimo: un lanzamiento con rol exige ruta ROUTED. Traer solo test/exec-route-gate-repro.test.js desde afcc2ea78 (177 lineas) y adaptarlo. No traer el resto del commit. RED: los casos 1 a 5 de ese archivo (lanzar Builder o Reviewer sin estrategia, con contrato de admision activo, o en un modelo que no es el asiento) pasan a esperar rechazo cuando no hay ruta ROUTED para ese rol y ese modelo. Los casos 6 y 7 no cambian. GREEN: en src/global/team/team-exec.js, reutilizar readTeamRoute (ya importado, uso actual cerca de la linea 197). Con rol: sin decision ROUTED, o con modelo distinto del asiento, rechazar antes de spawn y antes de escribir en el ledger, con motivo y remedio. Sin gate nuevo y sin grants. Se conserva: exec sin rol, acceso, entitlement, cuota, independencia, admision. Si convertir los casos 3 y 5 choca con la regla P15 de continuidad, el escritor se detiene y se presenta solo esa decision a Sam. Riesgo alto: item 2 e item 3. Lleva verificador independiente de otro proveedor. Esta es la alternativa reducida que S6 dejo pendiente de validacion. La corrida del Paso 4 es esa validacion. No reemplaza a los grants para el release."
  Check: "Paso 1: el repro falla antes y pasa despues; test/team-exec.test.js, test/standard-team-launch.test.js y test/admission-contract.test.js en verde; diferencial de team route, team default y team exec sin rol contra c61d89bb1 en un HOME temporal."
- S2 (plan step 2, owner text verbatim): "Paso 2. Recorrido completo sin proveedores. Un test nuevo, test/governed-first-run.test.js, con spawn inyectado y binarios falsos: aprobar preset oficial, abrir tarea, ruta, Builder, Test Repro Runner, Reviewer independiente, veredicto en el ledger. Reutilizar el arnes de test/standard-team-launch.test.js y de las pruebas de aceptacion C1 a C10 (T16). Sin motor nuevo. Si el recorrido falla por una pieza que falta, se arregla esa pieza y nada mas."
  Check: "Paso 2: el test completo pasa sin red ni proveedores."
- S3 (owner replacement, L3): "3. Reemplazo S3. No se agregan campos al ledger ni se construye nada. Ya existe src/global/team/launch-consumption.js (kairo.consumption/v1). T3 pasa a ser: en el test del Paso 2, kairo team consumption collect produce una fila por lanzamiento con modelo, rol, tokens observados o nulos y confianza de atribucion. Solo se toca codigo si falla la union por id en el camino gobernado. Si el esfuerzo usado no queda en la fila, anotarlo como hallazgo para la Unidad C."
  Check: in the Step 2 test, consumption collect joins each governed launch by id; report missing effort for Unit C.
  Effort field (owner decision L17): commit ce4ad942e added an optional `effort` field to new ledger launch rows; Sam kept it on 2026-11-27. `effort` is the REQUESTED effort: the `--effort` value passed by whoever launched (team-exec.js also keeps an effort that a routing redirect or capacity handover sets in its place). It is not the observed effort the provider ran at. A row has no `effort` field when nobody requested one. Nothing reads it from the ledger (routing, credit, launch-consumption.js); old rows read as before.
- S4 (plan step 4, owner text verbatim): "Paso 4. Corrida real (requiere el si explicito de Sam en ese momento). Repo desechable del piloto, con el binario del worktree. Sin instalacion global. Pasos humanos de Sam: kairo team default approve --yes y kairo team admission enable --yes. Una tarea pequena real: Builder, tests, revision independiente, veredicto. Reutilizar el procedimiento de aislamiento de odd/tasks/local-canary.md."
  Check: "Paso 4: ledger con modelo despachado, tokens y veredicto."
- S5 (plan step 5, owner text verbatim): "Paso 5. Cierre. Informe de una pagina: que corrio, modelo y esfuerzo por rol, tokens por lanzamiento, cuota antes y despues, que fallo. Con esos datos se reabren las Unidades B y C. Propuesta aparte: aterrizar integracion en main por PRs encadenados y cerrar los worktrees ya contenidos."

Out of scope (owner text verbatim): "Fuera de alcance: Unidades B y C, ranking, bandas de precio, frontier, pesos. Launch grants (A.1 queda como checkpoint, B diferido), Corte 1 de facturacion, exec sin rol. Push, PR, publicar, instalar globalmente. Las siete evidencias que pide la seccion 9 del informe."

- S6 (separate unit, owner decision L3): "2. Aplica D1 del 24-nov: el equipo oficial aprobado puede ejecutar sin grants. Hoy officialTeamRoute (project-router.js:80-99) responde OFFICIAL_TEAM_BLOCKED incluso con aprobacion valid, asi que la corrida del Paso 4 terminaria en P17. Solo cambia el caso: aprobacion valid, tarea vinculada y contrato de admision activo en ese proyecto. Ahi el asiento responde ROUTED. Todos los demas estados (none, invalid, stale, unverifiable, seleccion ilegible) siguen bloqueados como hoy. Un lanzamiento no vinculado nunca usa un asiento oficial. Los asientos sin agente nativo siguen no lanzables, con no_native_agent. Un asiento provisional ejecutado queda marcado provisional en el ledger, sin credito de verificado. Los tests que fijan authorized: false cambian solo para ese caso. No reemplaza a los grants para el release: S6 sigue vigente. Riesgo alto, items 2 y 3: verificador de otro proveedor y commit propio."
  Scope: decision 2 only; not implemented in T1. Existing release-grants requirement remains unchanged.
  Required test (L6 condition 1): the alternative-seat acceptance of team exec holds only for a seat of the same team that answered the route; with the official team selected, a projectTeam seat is not accepted.
- S7 (release blocker, L6): "El exec sin rol sigue fuera de alcance y queda anotado como bloqueante de release." Not implemented in this plan.
- S8 (release-blocker finding, L8): "kairo-router register.ts fails to load under the real mod compiler ($.session used as a value)". Blocks any real run loading the plugin from this branch (step 4). Only `claude plugin test` detects this compiler failure; Kairo's own hook tests load through Node type stripping and do not enforce the mod compiler rule. Pre-existing relative to step 1, which did not touch register.ts; the Slice 1 inherited-model work is the likely origin, not a confirmed root cause.

- S9 (L35, Codex regressions): Accept only the emitted governed Codex evidence argv for writable and read-only launches. Substituted trust overrides and disallowed flags still report `argv-disallowed`. Exact rollout linking is unchanged and evidence cannot earn provider credit. Reviewer and Security Reviewer use read-only for case variants; Builder and roleless launch argv remain unchanged.

- S10 (L35, C2 pacing — specification only): Give eligible workloads enough runway to reach the quota reset without changing approved launch authority. See the pacing rules and open decision below.

- S11 (L37): When Codex is the host, the main session stays the orchestrator and delegates bounded work to a provisional team of installed Codex agents (`explorer`, `worker`, `test_runner`, `verifier`, `architect`) with the models and efforts Sam approved as provisional. One table, no contradicting worker table. Where a hook cannot force delegation, say it advises.

### C2 pacing

**Decision input.** Collect projections per provider window with `providerPacingWindows` in `collectLaunchEvidence`. Feed the existing projection into `decideLaunch`; do not add another pacing calculation. An unavailable projection does not make a provider available, override a hard refusal, or justify a pacing-only delay.

**Decision order.**

| Case | Pacing action |
| --- | --- |
| Reviewer of already-written work, handover, or continuation | Never defer for pacing. Existing eligibility, safety, and quota gates still apply. |
| Explicit force launch | Skip the pacing-only wait and record the override on the launch. Do not bypass authorization, reviewer independence, or hard quota limits. |
| Eligible non-priority new work projected to run out before reset | Defer before rerouting. Return the existing `WAIT_FOR_AVAILABLE_PROVIDER` with its retry time, tied to the blocking window. |
| Eligible priority work under pacing pressure | Try lower supported effort via pacing-aware `chooseEffort`, then a lighter qualified model in the same generation, then another eligible provider. Do not substitute an official seat. |

Before admitting a new writer, use `admit` to check that an independent reviewer can fit in quota. This is a pre-start capacity check, not a new reservation mechanism; fixing the existing negotiated reservation defect is T10. For an approved official team, keep the seat fixed and use the existing wait for deferrable work if the seat cannot start. Apply the same pacing guard to legacy exec and the negotiated launch path.

**Open owner decision: priority source.** No option is selected. Use one source, not a mixture:

| Source | Tradeoff |
| --- | --- |
| Explicit per launch | Local and auditable; each launcher must pass it, and precedence must match in legacy and negotiated exec. |
| Explicit on the task | Stable across launches and actors; needs a task metadata contract and does not cover unlinked work by itself. |
| Derived from approved task classification | Low caller friction; requires an owner-approved deterministic mapping and can otherwise turn routine work into urgent work silently. |

**Acceptance (implementation, not this spec).** Prove the current wait and retry contract; the three exemptions; the recorded force launch and unchanged hard gates; degradation order; the independent reviewer check; fixed official seats; and parity with legacy exec. Run focused RED/GREEN tests and the applicable suite, then obtain the independent Claude verifier after quota renewal. Risk item 3: the launch decision contract changes. No C2 implementation is authorized by this draft.

## Tasks

- T1 (S1, L3 decision 1): minimal route gate for role launches in team exec. Route: delegated (Claude-side builder; the Codex sandbox cannot run the wrapper, L4). Status: implemented, focused checks green (L5). RED: test/exec-route-gate-repro.test.js cases 1, 2, 4, 5 and line 190 ('P15' !== 'P17'); line 189 (core evidence no_approved_team) already passed. GREEN: same file 11/11. Out-of-surface tests adapted under L6 (L7). Status: done (partial declared, L8). The single authorized plugin run passed launch-protocol.test.ts 16/16 but failed overall (87 pass, 527 fail, exit 1); no retry or adjustment. Step 1 closes under owner condition 5, not as a clean plugin verification. No commit or independent other-provider verification is claimed.
- T2 (S2, L6): full governed run test without providers; every governed launch of the run carries --role and --task-id. Route: delegated (Claude-side builder; claude plugin test cannot run in the Codex sandbox). Status: done, uncommitted (L14). test/governed-first-run.test.js 10/10. RED: Builder and Test Repro Runner team exec refused 'Model "claude-opus-5-5" is not executable for claude' (no routing cache for an official-team project). Missing piece fixed: src/global/team/team-exec.js officialSeatExecutable. claude plugin test 613/613.
- T3 (S3): Claude exec exact-session capture and transcript join implemented; optional launch effort retained (requested effort, kept by owner decision L17). Status: done, committed as ce4ad942e; 158/158 run by the main session; approved by the Claude verifier. Unit C findings recorded in L17.
- T4 (S4, S8): real governed run, needs Sam's explicit yes at that moment. Status: blocked by the plugin-load release blocker (L8).
- T5 (S5): one-page closing report. Status: pending.

- T6 (S6, L6): approved official seats under linked active admission, per L3 decision 2. Required test (L6 condition 1): with the official team selected, team exec does not accept a projectTeam seat as the alternative seat; only a seat of the team that answered the route counts. Route: inline (owner decision 2 explicitly assigns code and tests to this writer). Status: committed as 9ce958d69; independent Claude verifier NOT APPROVED with one blocker; correction batch L11 written with observed RED and GREEN (24/24 in the file, 246/246 in the focused set); correction commit and recheck of that blocker remain parent-owned.
- T7 (S7): exec without a role. Status: out of scope for this plan; release blocker.

- T8 (S9, L35): Codex evidence argv and reviewer case matching. Route: inline. Status: local focused tests passed; independent verification pending after Claude quota renewal.
- T9 (S10, L35): C2 pacing. Route: not selected for implementation. Status: specification drafted; priority source and implementation remain pending.
- T10 (L35, separate defect): Negotiated routing passes `occupancyTaskId` where reservation admission needs `taskId` (`routing-input-cache.js:407–420`). Status: tracked, not started; outside C2 pacing.
- T11 (S11, L37): Installed-Codex capability probe. Status: Codex reported (not re-run here) that in direct dispatch `PreToolUse` fires as `collaborationspawn_agent` and could block a spawn or change model and effort; `SubagentStart` only observes; Code Mode, the usual route, was not reproduced by the simulator, so no enforcement is promised. Evidence scratch: `/private/tmp/kairo-codex-host.PyjL2v`, pending deletion.
- T12 (S11, L37): Provisional Codex team and host guidance. Route: inline. Status: done. `~/.codex/agents/{explorer,worker,test_runner,verifier,architect}.toml` and `[agents.*]` in `config.toml` installed by hand (backups `*.pre-team-*`); managed block gains the team table, orchestrator and delegation rules, written for the Codex adapter only. RED: 2 of 3 cases in `test/codex-host-delegation.test.js`; GREEN: 3 of 3, related suites 110 of 110. The guard hook is not registered: it denies when its subprocess fails and the spawn event carries no `agent_type`.

## Log

- L1 (2026-11-26): Owner plan, verbatim:

  Primera corrida gobernada real con el equipo oficial provisional.
  Contexto: Sam eligio el 2026-11-26: corrida real primero. Las Unidades B y C del selector esperan datos medidos. Motivo: es el tercer diagnostico identico en 13 dias y todavia ninguna tarea real termino bajo gobierno. Circulo a romper: Efficiency necesita consumo observado; ese consumo solo sale de corridas reales; las corridas dependen del gate de ejecucion; el gate quedo detras del selector. Estado: integration/mvp-first-run en c61d89bb1. 9 asientos provisionales, 0 cualificados, perfiles identicos. La decision D1 del 24-nov permite ejecutar asientos provisionales tras aprobar el preset. Correccion: fix/exec-requires-route NO cierra el hueco de seguridad. Su commit afcc2ea78 trae 7 tests de caracterizacion y opciones del adaptador; su mensaje dice que no cierra el gate P0. El hueco sigue abierto en todas las ramas. Por que entra en esta corrida: los envoltorios de Codex lanzan con kairo team exec con proveedor y modelo explicitos. Ese camino hoy lanza un rol sin equipo aprobado.
  Fuera de alcance: Unidades B y C, ranking, bandas de precio, frontier, pesos. Launch grants (A.1 queda como checkpoint, B diferido), Corte 1 de facturacion, exec sin rol. Push, PR, publicar, instalar globalmente. Las siete evidencias que pide la seccion 9 del informe.
  Paso 1. Gate minimo: un lanzamiento con rol exige ruta ROUTED. Traer solo test/exec-route-gate-repro.test.js desde afcc2ea78 (177 lineas) y adaptarlo. No traer el resto del commit. RED: los casos 1 a 5 de ese archivo (lanzar Builder o Reviewer sin estrategia, con contrato de admision activo, o en un modelo que no es el asiento) pasan a esperar rechazo cuando no hay ruta ROUTED para ese rol y ese modelo. Los casos 6 y 7 no cambian. GREEN: en src/global/team/team-exec.js, reutilizar readTeamRoute (ya importado, uso actual cerca de la linea 197). Con rol: sin decision ROUTED, o con modelo distinto del asiento, rechazar antes de spawn y antes de escribir en el ledger, con motivo y remedio. Sin gate nuevo y sin grants. Se conserva: exec sin rol, acceso, entitlement, cuota, independencia, admision. Si convertir los casos 3 y 5 choca con la regla P15 de continuidad, el escritor se detiene y se presenta solo esa decision a Sam. Riesgo alto: item 2 e item 3. Lleva verificador independiente de otro proveedor. Esta es la alternativa reducida que S6 dejo pendiente de validacion. La corrida del Paso 4 es esa validacion. No reemplaza a los grants para el release.
  Paso 2. Recorrido completo sin proveedores. Un test nuevo, test/governed-first-run.test.js, con spawn inyectado y binarios falsos: aprobar preset oficial, abrir tarea, ruta, Builder, Test Repro Runner, Reviewer independiente, veredicto en el ledger. Reutilizar el arnes de test/standard-team-launch.test.js y de las pruebas de aceptacion C1 a C10 (T16). Sin motor nuevo. Si el recorrido falla por una pieza que falta, se arregla esa pieza y nada mas.
  Paso 3. Registrar consumo observado por lanzamiento. Cada resultado de lanzamiento guarda: tokens de entrada, tokens de salida, tokens de cache, duracion, esfuerzo usado, modelo y rol. Fuente: lo que reporta el proceso hijo o su transcript. Si no hay dato, se guarda como no observado. Nunca se estima ni se reparte la cuota de la cuenta entre modelos. Reutilizar launch-consumption y roleTelemetry. Solo agrega campos opcionales en registros nuevos, sin migracion. Sin cambios en el selector.
  Paso 4. Corrida real (requiere el si explicito de Sam en ese momento). Repo desechable del piloto, con el binario del worktree. Sin instalacion global. Pasos humanos de Sam: kairo team default approve --yes y kairo team admission enable --yes. Una tarea pequena real: Builder, tests, revision independiente, veredicto. Reutilizar el procedimiento de aislamiento de odd/tasks/local-canary.md.
  Paso 5. Cierre. Informe de una pagina: que corrio, modelo y esfuerzo por rol, tokens por lanzamiento, cuota antes y despues, que fallo. Con esos datos se reabren las Unidades B y C. Propuesta aparte: aterrizar integracion en main por PRs encadenados y cerrar los worktrees ya contenidos.
  Verificacion: Paso 1: el repro falla antes y pasa despues; test/team-exec.test.js, test/standard-team-launch.test.js y test/admission-contract.test.js en verde; diferencial de team route, team default y team exec sin rol contra c61d89bb1 en un HOME temporal. Paso 2: el test completo pasa sin red ni proveedores. Paso 3: un test fija los campos nuevos y el caso no observado; los ledgers viejos se leen igual. Paso 4: ledger con modelo despachado, tokens y veredicto. Suite completa una sola vez, al cerrar el Paso 3.

- L2 (2026-11-26): Owner approved the plan: "ok procede con el plan". Work area opened: worktree agentic-harness-worktrees/governed-first-run on branch feat/governed-first-run from c61d89bb1; node_modules is a git-ignored symlink. Next step: T1.

- L3 (2026-11-26): Owner decisions, verbatim (Spanish):

  "1. Apruebo combinar las opciones 2 y 3 del Paso 1, con tres condiciones: a. RED primero: un test debe probar que, en el caso 5, evidence.qualification.reason llega como no_approved_team. Hoy ese codigo solo aparece como error de ruta en routing-input-cache.js:135. Si no llega al core, detenerse y presentar esa evidencia. b. Los actores review-* y jd-* sin tarea vinculada siguen en P15, con un test que lo fije. c. Verificador independiente de otro proveedor y commit propio."

  "2. Aplica D1 del 24-nov: el equipo oficial aprobado puede ejecutar sin grants. Hoy officialTeamRoute (project-router.js:80-99) responde OFFICIAL_TEAM_BLOCKED incluso con aprobacion valid, asi que la corrida del Paso 4 terminaria en P17. Solo cambia el caso: aprobacion valid, tarea vinculada y contrato de admision activo en ese proyecto. Ahi el asiento responde ROUTED. Todos los demas estados (none, invalid, stale, unverifiable, seleccion ilegible) siguen bloqueados como hoy. Un lanzamiento no vinculado nunca usa un asiento oficial. Los asientos sin agente nativo siguen no lanzables, con no_native_agent. Un asiento provisional ejecutado queda marcado provisional en el ledger, sin credito de verificado. Los tests que fijan authorized: false cambian solo para ese caso. No reemplaza a los grants para el release: S6 sigue vigente. Riesgo alto, items 2 y 3: verificador de otro proveedor y commit propio."

  "3. Reemplazo S3. No se agregan campos al ledger ni se construye nada. Ya existe src/global/team/launch-consumption.js (kairo.consumption/v1). T3 pasa a ser: en el test del Paso 2, kairo team consumption collect produce una fila por lanzamiento con modelo, rol, tokens observados o nulos y confianza de atribucion. Solo se toca codigo si falla la union por id en el camino gobernado. Si el esfuerzo usado no queda en la fila, anotarlo como hallazgo para la Unidad C."

  Execution constraint: no commits here; parent owns commits. Implement decision 1 only.

- L4 (2026-11-26): Decision 1 execution stopped at the required RED gate. Restored only test/exec-route-gate-repro.test.js from afcc2ea78 and added a case-5 core-evidence assertion (line 189) followed by the proposed P17 assertion (line 190); neither assertion executed. Source inspection shows readQualification catches scorer errors and preserves error.code at src/global/team/launch-decision.js:167, but this is not runtime proof that case 5 reaches the core. Existing repro expectations remain characterization-only; cases 1/2/4 and linked case 5 have not been converted, and the unlinked review-*/jd-* P15 test is pending.
  Required RED command: KAIRO_SANDBOX_MODE=network bash scripts/test-sandboxed.sh node --import ./test/helpers/test-isolation-preload.mjs --test --test-name-pattern='case 5:' test/exec-route-gate-repro.test.js — exit 70, no test output; scratch /tmp/kairo-step1-red.uM0agS.
  Required focused checks: same sandbox wrapper and Node runner, individually for test/exec-route-gate-repro.test.js, test/team-exec.test.js, test/standard-team-launch.test.js, test/admission-contract.test.js, test/official-team-approval-selection.test.js, and test/launch-decision.test.js — each exit 70 before Node; no pass/fail verdict. Their scratch directories, in order: /tmp/kairo-step1-check.EcHIn4, /tmp/kairo-step1-check.MEkbzm, /tmp/kairo-step1-check.9w2ek7, /tmp/kairo-step1-check.mvF0wd, /tmp/kairo-step1-check.t1jdqL, /tmp/kairo-step1-check.V3S8aC. Shared temporary HOME: /tmp/kairo-step1-checks.nVjcTp/home.
  Isolation diagnostic: sandbox-exec with an allow-default/deny-network profile and /usr/bin/true exits 71, reporting sandbox_apply: Operation not permitted. No sandbox bypass attempted. Differential against c61d89bb1 not run; no differences claimed. Independent other-provider verification not run (no inference or real provider binaries permitted). CLI docs unchanged because production behavior is unchanged. git diff --check passed before this entry; repeated at handoff.
  No commits, remote effects, production edits, ledger changes, or provider launches. T6 remains pending as a separate unit. Engram mirror/summary pending because the runtime supplied no registered session identity. Next: restore permitted sandbox execution, observe the case-5 evidence/RED, then continue decision 1 only. Risk: items 2 and 3 for the pending implementation.

- L5 (2026-11-26): Decision 1 implemented on the Claude side (the wrapper runs here). Condition a: the case-5 core-evidence assertion (test/exec-route-gate-repro.test.js, "case 5: no_approved_team reaches core qualification") passed before any change: readQualification already keeps error.code, so evidence.qualification.reason is no_approved_team; no pass-through was needed. Its P17 assertion was RED ('P15' !== 'P17').
  Option 2: no_approved_team added to NO_ROUTE_REASONS (src/global/team/launch-decision.js). The hook does not mirror that set (decideLaunch runs in core); its P17 deny text in integrations/claude-code/kairo-router/hooks/launch-protocol.ts now also names "no approved team".
  Option 3: team exec, legacy path only (no directive admitted the launch), attempt 0, with a role: requireRoutedSeat calls readTeamRoute exactly as nextExecRoute does and refuses unless the answer is ROUTED and the requested provider/model is the routed target or the role's approved seat. It runs after the billing and effort refusals and before the Codex session probe, the ledger write and the spawn; the refusal names the reason and `kairo team route --role "R"`. A capacity handover is not rechecked (its model came from a ROUTED answer). Accepting the approved seat as well as the routed target is a builder decision: the quota-aware Builder route can pick another qualified model than the seat (fixture in test/team-exec.test.js capacity retry), and a route read can change between the router's read and exec's.
  Repro expectations: cases 1, 2 refused (no_approved_team); case 3 unchanged P15 launch; case 4 refused (model not routed/seat; Builder unknown_role) and the seated model still launches; case 4b added (routed non-seat target runs, third model refused); case 5 now P17 deny; cases 6, 7 unchanged; role-less exec unchanged.
  Condition b: observed rows differ from the L3 wording. The eight gentle-owned names (review-risk, review-resilience, review-readability, review-reliability, review-refuter, jd-judge-a, jd-judge-b, jd-fix-agent) without a linked task are P4 (GENTLE_NAME_CLAIM keep), not P15; other review-*/jd-* names are P15. The test pins both, before and after the change.
  Fixture change: test/team-exec.test.js and test/team-exec-lifecycle.test.js launch roles with no approved team; their legacy route reads now answer that the launched provider/model is the routed seat (negotiated reads still reach the real core).
  Checks (KAIRO_SANDBOX_MODE=network scripts/test-sandboxed.sh, node --test with the isolation preload): repro 11/11, team-exec 64/64, team-exec-lifecycle 29/29, team-exec-effort 5/5, billing-enforcement 14/14, standard-team-launch 2/2, admission-contract 12/12, official-team-approval-selection 15/15, launch-decision 3/3, core-hook/unrouted-launch-denial 7/7; git diff --check clean. The hook TS test (launch-protocol.test.ts) was not run: its runner needs the real claude binary.
  Out-of-surface failures caused by the new legacy gate (each launches a role with no ROUTED seat and pins the old launch): routing-trace #5, #7; t33-per-launch-model #2; admission-no-hook-credit #1 (no_approved_team); admission-routes-active #18 (split team, WAIT_FOR_PROJECT_TEAM); core-hook/exec-v1 #6 (asserts legacy exec never reads the route). Pre-existing at c61d89bb1, unrelated: provider-env-adoption-launch #20, #21; core-hook/t4-s123 #5.
  Differential vs c61d89bb1 (git archive copy, temporary HOME, fake codex/opencode/claude/cursor-agent recording argv, seeded routing cache): team route --role Builder --json, team default --json, team exec without a role (opencode-go not executable, codex spawned): identical after normalizing timestamps, execution ids and durations.
  Next: parent authorizes edits for the six out-of-surface tests, commits, and runs the other-provider verifier. Risk: items 2 and 3 (launch guard; legacy exec role launches now refused without a ROUTED seat).

- L6 (2026-11-26): Owner decisions on the L5 recommendations, verbatim (Spanish):

  "Apruebo las tres recomendaciones con estas condiciones.
  1. Modelo del asiento: aceptado. Condicion: el asiento alternativo solo vale si pertenece al mismo equipo que respondio la ruta. Con el equipo oficial seleccionado, un asiento de projectTeam no se acepta. Fijarlo con un test cuando entre T6.
  2. P4 para los 8 actores de gentle-ai sin tarea vinculada: aceptado como esta.
  3. Autorizo editar esos 5 archivos de test. Limites: solo agregar el stub de asiento o cambiar a rechazo esperado; ninguna asercion borrada. En core-hook/exec-v1 #6 el invariante se acota al camino negociado, no se elimina.
  Antes del commit: Nombrar los 3 tests que ya fallaban y mostrar su fallo en c61d89bb1. launch-protocol.ts cambio y launch-protocol.test.ts no corrio. Sin esa corrida el paso queda partial.
  Para T2: cada lanzamiento gobernado del recorrido lleva --role y --task-id. El exec sin rol sigue fuera de alcance y queda anotado como bloqueante de release."

  Applied: T6 carries the same-team test as required; S7/T7 record exec without a role as a release blocker; T2 records --role and --task-id.

- L7 (2026-11-26): L6 condition 3 applied; edits only add the seat stub or change an expectation to a refusal, no assertion deleted.
  test/routing-trace.test.js #5 and #7: seat stub (codex/gpt-test, codex/first) so the legacy role launch keeps tracing caller selection and the capacity switch.
  test/t33-per-launch-model.test.js exec helper: seat stub on the launched provider and gpt-test (T33.2 Builder launch).
  test/admission-no-hook-credit.test.js world exec: seat stub on the launched provider and model; negotiated reads still reach the real core.
  test/admission-routes-active.test.js G4: the inactive leg now expects the refusal (split Builder team answers WAIT_FOR_PROJECT_TEAM on the legacy path): spawned [] instead of ['codex'], and the error match changed from "No in-band alternative is available" to the route refusal; notEqual(code, 0) and the enabled leg unchanged.
  test/core-hook/exec-v1.test.js #6: the stub answers legacy route reads with the codex/sol seat and still records and throws on a negotiated read, so calls.length === 0 now pins "on the negotiated path, exec never reads the route".
  Pre-existing failures at c61d89bb1 (git archive copy /tmp/kairo-t1-base.EeyA2u, node_modules symlinked, run with that copy's own scripts/test-sandboxed.sh): test/provider-env-adoption-launch.test.js "not ok 20 - run supervisor strips billing variables from a raw adapter launch env at the spawn" and "not ok 21 - run supervisor refuses an adapter whose id is not a known provider and spawns nothing", both error 'Claude Code CLI "claude" is not on PATH.'; test/core-hook/t4-s123.test.js "not ok 5 - 5a. role-aptitude-invoke: a directive that would change the measured provider or model stops the measurement with an explicit incompatibility", error 'the requested provider (claude) was the one attempted' (actual 'The write-containment profile also blocked writes outside the project root, so it is not behaving as intended.').
  Correction to L5: its "pre-existing at c61d89bb1" runs used the worktree's wrapper, which changes directory to its own repository, so they ran the worktree's tests; the runs above use the base copy's wrapper and confirm the same three failures. The L5 differential is unaffected (it ran node on absolute paths of each copy).
  Checks (sandboxed runner): routing-trace 35/35, t33-per-launch-model 5/5, admission-no-hook-credit 5/5, admission-routes-active 18/18, core-hook/exec-v1 6/6, exec-route-gate-repro 11/11, team-exec 64/64, core-hook/unrouted-launch-denial 7/7; git diff --check clean. launch-protocol.test.ts not run (claude plugin test not authorized yet).

- L8 (2026-11-26): Owner authorization confirmed directly by Sam, verbatim (Spanish):

  "Autorizo el camino 1, un solo intento. Condiciones: 1. No editar scripts/test-sandboxed.sh ni su perfil. El directorio scratch con el symlink se agrega al PATH dentro del comando hijo. 2. El symlink apunta solo a ~/.local/share/claude/versions/2.1.332. Nada de ~/.local/bin. 3. Se mantienen: sin red, sin Keychain, HOME y config en scratch, entrada desde /dev/null, --print-env. 4. Cortar si pide login, cuenta o red. 5. Si no pasa limpio al primer intento, no se reintenta ni se ajusta nada mas: el paso 1 cierra como parcial declarado. Evidencia estatica a registrar en ese caso: launch-protocol.test.ts:183-184 fija dos textos ('no authorized route in the approved team' y 'unknown agent, or a role without a route') que el mensaje nuevo conserva. 6. Con cualquier resultado, actualizar docs/cli-reference.md:2539 con lo observado y borrar el scratch. 7. Despues, seguir con T6 sin mas consultas sobre este punto."

  Observed result reported by the main session: one run through scripts/test-sandboxed.sh in network mode, with a claude-only symlink on the child PATH. Environment record (names only): provider claude, kind version, mode allowlist, modality subscription; variables CLAUDE_CONFIG_DIR, HOME, LANG, PATH, TMPDIR. No token variable was passed. No login, account or network prompt occurred.
  `claude plugin test`: 614 tests across 8 files; 87 pass, 527 fail, exit 1. `hooks/launch-protocol.test.ts`, covering the step 1 P17 text change, passed 16/16.
  All 527 failures share the hooks-module load failure: "kairo-router: hooks module did not load: ... register.ts, compiled line 491: $.session is used as a value (a noun of $ bound, passed or read); $ is always spelled $.noun.event(...) at the call site".
  Pre-existing relative to step 1: register.ts was not changed by step 1. Likely origin: Slice 1 inherited-model work reading the session through $.session; this attribution remains unconfirmed. Kairo's own hook tests load register.ts through Node type stripping, which does not enforce the real mod compiler rule; only `claude plugin test` detects this failure. Release blocker S8 prevents step 4 or any real run loading this branch's plugin.
  Condition 5 applies: the run was not clean, so T1 is done (partial declared), with no retry or further adjustment. Hook-side step 1 verification passed 16/16; the plugin as a whole does not load. Static evidence: launch-protocol.test.ts:183-184 fixes both "no authorized route in the approved team" and "unknown agent, or a role without a route"; the new message preserves both.
  Documentation follow-up: docs/cli-reference.md records the observed no-login/no-network result and compiler failure. Scratch deletion is required by condition 6; the supplied result does not confirm cleanup. No scratch or test run was created by this documentation-only update. Next implementation unit: T6, without further consultation on this point; this update does not implement it.


- L9 (2026-11-26): T6 / S6 written under owner decision 2. Owner instruction: "You write the code and the tests but do NOT run them: scripts/test-sandboxed.sh cannot run inside your sandbox, so the main session runs the tests afterwards." "No commit." Initial regression tests were written in `test/official-team-routed.test.js` before implementation; no test was executed, so RED and GREEN remain unobserved.
  Implementation reuses `officialTeamRoute`, `readOfficialTeamState` approval evaluation, `readTeamRoute`, and `requireRoutedSeat`. Only a valid official approval with a canonically linked task and active project admission can route its native seat. The negotiated scorer receives the selected official team's model pool, not the project pool; its occupancy task reference is resolved before it can authorize a seat. Existing reviewer exclusions and host constraints remain applied. The existing exec seat check uses only the team that answered the route, including negotiated linked official launches. Provisional official executions carry `provisional: true`, `launchClass: operational`, `capabilityUsed: unverified` on launch and outcome; they are not verified evidence. Existing unlinked approval/acceptance assertions remain unchanged.
  Added coverage: routed case; none, invalid, stale, unverifiable and unreadable selection; absent, missing and invalid task references; inactive admission; no native agent; provisional launch/outcome marks; same-team refusal on legacy and negotiated paths; provider constraint; negotiated qualification without project inputs; existing project-team alternative acceptance; real fingerprint-bound approval evaluation. CLI reference updated. CodeGraph was attempted first but reported no index; bounded source reads were used. No provider binary, test runner, network operation, commit or remote side effect was invoked.
  Main-session check (not run): `scripts/test-sandboxed.sh node --test test/official-team-routed.test.js test/official-team-approval-selection.test.js test/official-team-acceptance.test.js test/exec-route-gate-repro.test.js test/team-exec.test.js`.
  Follow-up (2026-11-26): main session reported 120 tests, 119 pass, 1 fail in the five focused files through the network-mode sandbox wrapper with the isolation preload; `git diff --check` was clean. Failure: `test/official-team-routed.test.js:164` expected directive selection credit `provisional`, received `none`. Static root cause: `launch-decision.js:293` binds review launches, not an ordinary linked Builder, to review admission; Builder follows P14 (`launch-decision.js:337`), whose directive credit is `none` (`launch-decision.js:59`). Seat tier and directive credit are distinct: `team-exec.js:421-423` marks executed provisional official seats independently. Corrected the test, not production or the owner rule: require `ROUTED_OPERATIONAL` and no selection/independence credit; replace the potentially vacuous ledger `every` check with exact launch and outcome rows, each provisional, operational and capability unverified, plus linked official-model identity. The main-session failure is the pre-fix evidence; this writer ran no tests and claims no GREEN result. No new gate or grant change.
  Main-session rerun (pending): `KAIRO_SANDBOX_MODE=network scripts/test-sandboxed.sh node --import ./test/helpers/test-isolation-preload.mjs --test test/official-team-routed.test.js test/official-team-approval-selection.test.js test/official-team-acceptance.test.js test/exec-route-gate-repro.test.js test/team-exec.test.js`.
  T6 remains written-not-run, not complete. Main session must run the focused files, obtain independent other-provider verification for risk items 2 and 3, and own any subsequent commit. S7 and S8 remain release blockers. Risk: items 2 and 3 (official-seat authorization and shared routing/ledger contracts).

- L10 (2026-11-26): Owner order and conditions for the remaining work, verbatim (Spanish):

  "Orden y condiciones para lo pendiente. 1. Antes de todo: confirmar que la corrida de claude plugin test nego la red (el Log dice network mode) y que el scratch quedo borrado. 2. Verificador independiente de c1a8fa030 y de 9ce958d69, de otro proveedor que el que escribio cada uno. Sin veredicto de ambos no hay Paso 4. 3. Autorizo arreglar S8 (register.ts no carga con el compilador real). Limite: solo la forma de usar $.session, sin cambio de comportamiento y sin retomar el Corte 1. Confirmar el origen con evidencia antes de editar. 4. Desde ahora, todo cambio bajo integrations/claude-code/kairo-router se verifica con claude plugin test, con la receta ya usada. 5. Paso 2 se acepta solo con claude plugin test en verde ademas del recorrido. 6. Despues Paso 3. El Paso 4 sigue esperando mi si."

  Verifier status: c1a8fa030 was reviewed by Codex (gpt-6.1-sol), verdict APPROVED, no blockers; advisories: the reviewer did not execute the tests, and the plugin-load failure is pre-existing. 9ce958d69 is under review by a Claude verifier; its verdict is pending.
  Point 1, network denial: KAIRO_SANDBOX_MODE=network selects NETWORK_PROFILE (scripts/test-sandboxed.sh:97), whose rules are `(allow default)`, `(deny network*)` and the keychain mach-lookup denial (scripts/test-sandboxed.sh:82-86, network at line 84). The header states the policy (line 13: "network: denied (IP and unix sockets alike)") and the mode (lines 26-27: "network keeps only the network and keychain denials"). The L8 scratch's own profile.sb held exactly that network profile.
  Point 1, scratch: the L8 scratch /private/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/kairo-sandbox.6wA2MD was listed before deletion: profile.sb (network profile), home/.claude/.claude.json, home/.npm (_logs, _update-notifier-last-checked), tmp/node-compile-cache, tmp/claude-only-bin/claude (symlink to ~/.local/share/claude/versions/2.1.332). Only home and tmp material of that run; it was deleted and is absent.
  Point 3, S8 origin (confirmed): integrations/claude-code/kairo-router/hooks/register.ts:554, in parentCall, `const session = ($ as unknown as { session?: ... }).session`, then `session?.id?.()` (line 555) and `session?.info?.()` (line 556). With types removed it is the literal compiled text `const session = $.session;` (Node stripTypeScriptTypes transform mode reproduces it; the compiled line number 491 comes from the mod compiler and differs from Node's). git blame on lines 554-556 and git log -S 'as unknown as { session?' both name ffa57ab17 (Slice 1 checkpoint, "feat(billing): checkpoint Model Intelligence slice 1 charge prevention"); its parent has no such line. A scan of the transformed output finds no other `$.noun` used as a value except `$.plugin.root` (line 291, from 77224818f, 2026-10-23, older than the failure).
  Point 3, fix (no behavior change, Slice 1 logic untouched): parentCall drops the `session` alias and calls `$.session.id()` and `$.session.info()` inside the same bounded async callbacks and catch blocks. Equivalence: before, a missing session or event gave undefined through optional chaining; now it throws inside the async callback, the catch sets the same undefined; a present event returns the same value. The node live runner (test/core-hook/live/runner.mjs:118-119) and the plugin test world (register.test.ts:974-975) already provide both events. No new test: the regression guard is the plugin load itself (L8: 527 of 614 tests failed at load before the fix), per owner point 4. CLI reference updated with the observed result.
  Checks after the fix:
  - `claude plugin test` (L8 recipe, one run): KAIRO_SANDBOX_MODE=network scripts/test-sandboxed.sh, child PATH prefixed with a scratch dir holding only `claude` -> ~/.local/share/claude/versions/2.1.332, CLAUDE_CONFIG_DIR=$HOME/.claude in the sandbox home, `npm run test:router-plugin -- --print-env`, stdin /dev/null, perl alarm 600. Environment record (names only): provider claude, kind version, mode allowlist, modality subscription; variables CLAUDE_CONFIG_DIR, HOME, LANG, PATH, TMPDIR. No login, account or network prompt. register.ts loaded: 613 tests across 8 files, 609 pass, 4 fail, exit 1. Remaining failures, each with its cause; none touches parentCall:
    1. pane-scenarios.test.ts:398 "j. the pane and the prompt do not read contract state ..." and 2. pane-scenarios.test.ts:437 "cost: rendering the pane makes no process call ...": both expect the prompt's process calls to be exactly verdict, pacing, prompt-context, routes; received five extra `team route --role R --host claude-code` calls. Cause: readPlan's per-ROUTED-row native-target check (register.ts:422-434, from 7aefbedbb, 2026-11-23); the tests date from 928094dbe (2026-11-10) and were not updated.
    3. register.test.ts:1028 "agent enforcement denies a model-less launch when the check is missing executable": the test's process.run handler throws ENOENT; the engine reports "test's process.run hook was skipped: test: spawn kairo ENOENT" and the hook receives "no implementation for process.run" without the ENOENT code, so the deny says "could not run" instead of "could not be started". Cause: the 2.1.332 test engine skips a throwing hook instead of propagating its error; the hook's ENOENT mapping (register.ts:578) is unchanged. The sibling "throw" and "exit 127" cases pass.
    4. register.test.ts:1069 "billing (L11): the check-agent call names the Claude session, its transcript and the Agent tool_use id": its parent-flags assertion (line 1074, --session-id sess-1 --transcript-path ...) passed, which exercises the fixed code; line 1076 failed because the launch gained `model: "sonnet"`. Cause: the test (ffa57ab17) expects the launch unchanged, but hookWorld's default route answers ROUTED claude targetModel sonnet and the existing routed-model rewrite (register.ts:1143-1152, fdbfba1ce, 2026-11-02) sets the alias. The engine note "hooks stream chain failed: errorKind=HooksError errorChars=35" matches the length of "no implementation for session.model" (hookWorld stubs no session.model; register.ts:855, c40982d78, catches it); unconfirmed.
  - Node hook tests through the sandbox wrapper (network mode, isolation preload): `node --test test/core-hook/*.test.js test/billing-hook-agent.test.js`: 538 tests, 537 pass, 1 fail. The failure is the L7 pre-existing test/core-hook/t4-s123.test.js "5a. role-aptitude-invoke ..." with the same actual text ("The write-containment profile also blocked writes outside the project root ...").
  - git diff --check: clean.
  - Sandbox scratches of these runs, listed and deleted: /private/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/kairo-sandbox.obfKGt (plugin test), /private/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/kairo-sandbox.ABL6iB (node hook tests).
  No commit. Fixing failures 1-4 is outside the S8 limit (only how $.session is spelled) and needs an owner decision. Risk: none for the S8 change itself (same values on every path; plugin load is the guard).

- L11 (2026-11-26): Correction batch for T6 (9ce958d69), one batch per the verifier's NOT APPROVED verdict (independent Claude verifier). Blocker, verbatim: "An official provisional seat launched through the hook gets no provisional mark in the ledger, and a provisional Reviewer seat is then counted as the task's review." Path: a linked official Reviewer gets directive P12 redirect, ROUTED_LINKED, routing.ledger linked; the hook maps linked to --launch-class evidence and calls team record-launch; runRecordLaunchCli took no provisional input, and team exec --no-record writes no rows, so the row counted as the review (probe p4: review exec-cccccccc; at the parent commit review null, no_review). Advisory also fixed: the official route checked only the project admission file and ignored the caller's --admission-contract 1 declaration.
  Fix (core only; nothing under integrations/claude-code/kairo-router changed; the hook stays a thin caller, no new hook flag):
  1. src/global/team/launch-ledger.js: new officialProvisionalLaunch reads the same selection and official composition the route reads (readTeamSelection, readOfficialTeamState, officialSeatOf). runRecordLaunchCli marks a launch provisional when it runs the selected official team's provisional seat for the role (same provider and model), whatever --launch-class the caller passed; launchFacts then writes provisional true, launchClass operational, capabilityUsed unverified, exactly as for team exec rows, and the outcome inherits it. Fail closed: when the official team is selected but the selection or the role's seat cannot be read at record time, a credit-bearing launch (evidence or no class) is marked too; operational and continuity launches are left as they are. Project selection or no selection: unchanged.
  2. src/global/team/task-governance.js: computeTaskState collects the executions whose linked launch row is provisional; their ledger and trace rows never become the review. They stay visible under provisionalReviews (executionId, provider, startedAt, provisional true); without another review the reasons are no_review and provisional_review. Non-provisional review counting is unchanged.
  3. src/global/team/routing-input-cache.js: officialSelectionRoute uses resolveAdmissionState with the caller's declaration (declaresAdmission(admissionContract)), as project routing does. The negotiated scorer passes admissionContract 1 only when its snapshot read found the official team selected (the negotiated offer is that caller's declaration; the hook passes --admission-contract 1 only on its legacy route); project-team qualification and rerank receive nothing new.
  4. docs/cli-reference.md: the provisional-row sentence now covers team record-launch (the hook path), the fail-closed case and task-state's provisionalReviews; the declaration requirement is stated; the service-route note now says routeProjectExecution stays blocked for the official team even for a linked task.
  RED (before any source change), test/official-team-routed.test.js through the network-mode sandbox wrapper with the isolation preload: 23 tests, 19 pass, 4 fail. Line 246 (linked Reviewer via record-launch): rows were [launch, Reviewer, undefined, evidence, undefined] and [outcome, Reviewer, undefined, undefined, undefined], expected provisional true, operational, unverified. Line 263 (governance): review was { executionId: exec-cccccccc, provider: codex, admissionAtLaunch: active, ... }, expected null. Line 289 (Builder via record-launch): exec-dddddddd had provisional undefined, capabilityUsed undefined. Line 311 (declaration): decision ROUTED without the declaration, expected OFFICIAL_TEAM_BLOCKED. Line 301 (project selection unchanged) passed before and after, as a guard.
  GREEN: same file 24/24, including line 319 (fail-closed case, written after the first implementation pass, so no RED was observed for it). Verifier probes rerun against the fix: p2 row is Reviewer, operational, provisional true, capabilityUsed unverified, linked; p4 after is reasons no_review, provisional_review.
  Checks: KAIRO_SANDBOX_MODE=network scripts/test-sandboxed.sh node --import ./test/helpers/test-isolation-preload.mjs --test test/official-team-routed.test.js test/official-team-approval-selection.test.js test/official-team-acceptance.test.js test/exec-route-gate-repro.test.js test/team-exec.test.js test/launch-ledger*.test.js test/task-governance*.test.js test/admission-*.test.js: 246 tests, 246 pass, 0 fail, exit 0. git diff --check: clean. No existing assertion deleted. No commit; the parent commits. No real claude or codex, no network, never the real HOME.
  Open: task governance reads the provisional mark from the ledger; if the hook's record-launch row is lost (timeout) while its trace row lands, the trace row alone carries no seat tier and could still count. record-trace and the hook are outside this batch. Risk: items 2 and 3 (credit and official-seat authorization; record-launch and task-state output contracts gain additive fields).

- L12 (2026-11-26): Second and final correction for the same T6 blocker, after the Codex recheck of L11 (HEAD f3e124683) found it not closed. Recheck finding, verbatim: "P1 task-governance.js:90 and :106. The hook writes the trace row first (register.ts:1420), then fires record-launch without waiting (register.ts:1426, 1177-1181). If that call times out, the timeout only bumps an in-memory failure counter; protection kicks in only after a later trace persists that counter. A short review can finish before the timeout callback runs, so no loss marker is ever persisted. The provisional launch row is then missing, the set at line 90 misses the execution, and line 106 accepts its trace row as review. Suggested fix: persist the core-owned seat-tier evidence in the trace row itself, independent of launch-ledger success, and exclude provisional official executions from review credit based on that evidence. Add a regression test for the lost-launch case (record-launch times out, trace row written, review completes before the timeout)." Owner rule, verbatim: "Un asiento provisional ejecutado queda marcado provisional en el ledger, sin credito de verificado."
  Fix (core only; nothing under integrations/claude-code/kairo-router changed):
  1. src/global/team/routing-trace.js: appendRoutingTrace (the core of team record-trace, the command the hook calls before record-launch) derives the official seat tier for every launch row (hook, exec, architect; never a denial) through the existing officialProvisionalLaunch, with the row's role (or its agent's catalog role) and the effective provider and model. On true, or on null (official team selected, selection or seat unreadable) for a row that is not operational, the row is persisted with provisional true and capabilityUsed unverified; a later row of an execution an earlier row marked keeps the mark. runRecordTraceCli forwards only the official-seat readers (officialTeamState, readTeamSelection, env) for tests.
  2. src/global/team/task-governance.js: the provisional execution set also takes linked, non-denied launch trace rows (hook, exec, architect) marked provisional, so a review whose launch row was lost earns no credit and stays under provisionalReviews. Non-provisional reviews count exactly as before.
  3. docs/cli-reference.md: the provisional-row paragraph now covers team record-trace and the lost record-launch case.
  RED (test/official-team-routed.test.js, before any source change): 27 tests, 25 pass, 2 fail. Line 367 (lost launch): trace row provisional undefined, expected true; with the row assertions removed in a throwaway copy, computeTaskState returned REVIEWED_PENDING_PROVENANCE, expected WAIT_FOR_INDEPENDENT_REVIEW (the blocker). Line 384 (fail closed at trace time): provisional undefined, expected true. The project-team guard test (trace rows only, REVIEWED_PENDING_PROVENANCE) passed before and after.
  GREEN: same file 27/27. Checks: KAIRO_SANDBOX_MODE=network scripts/test-sandboxed.sh node --import ./test/helpers/test-isolation-preload.mjs --test test/official-team-routed.test.js test/task-governance*.test.js test/routing-trace.test.js test/launch-ledger*.test.js test/admission-*.test.js test/team-exec.test.js: 247 tests, 246 pass, 0 fail, 1 skipped (pre-existing: claude executable is not available), exit 0. git diff --check: clean. No existing assertion deleted. No commit. Risk: items 2 and 3 (review credit; record-trace rows gain additive provisional and capabilityUsed values).

- L13 (2026-11-26): Owner decisions on the four L10 plugin-test failures and the T6 regression, verbatim (Spanish):

  "1. register.test.ts 1028 y 1069: autorizo actualizar solo los tests, sin borrar aserciones. Condicion: cada test fija el valor nuevo exacto (el texto could not run en 1028; model: \"sonnet\" en 1069). No aflojar a cualquier valor.
  2. Las llamadas route por prompt de readPlan: no se recortan ahora. Son deliberadas (arreglo MA54, 7aefbedbb), locales, en paralelo y con tope de 2 s; no gastan tokens de modelo. Los tests de pane-scenarios (398 y 437) pasan a fijar el numero real de llamadas, para que cualquier aumento se detecte. Queda anotado como hallazgo, sin implementar: una sola llamada que devuelva el agente destino de todos los roles.
  3. Un Builder vinculado que pide por el hook un modelo fuera del pool oficial: se rechaza (P17), igual que en exec. Es una regresion causada por T6. Condiciones: solo con el equipo oficial seleccionado; el equipo de proyecto queda como hoy, con un test que lo fije; RED primero; recheck del otro proveedor porque toca el core de decision.
  4. Despues de estas tres, directo al Paso 2. Nada nuevo antes. El Paso 2 sigue aceptandose solo con claude plugin test en verde, y el Paso 4 sigue esperando mi si."

  Finding (not implemented, owner point 2): readPlan makes one `kairo team route --role R --host claude-code` call per ROUTED role on every prompt; a single call that returns the native target agent of every role would replace them.
  T6 advisory P3 recorded: add a test for the absent-selection, trace-only case (no team selection at all; a hook trace row of a review carries no provisional mark and the review still counts). Written under item 3.
  Applied (L13 items 1-3, no commit):
  - Item 1: register.test.ts "missing executable" case now expects the exact text 'could not run'; the L11 billing test expects exactly [{ ...agent(), model: 'sonnet' }]. No assertion deleted.
  - Item 2: pane-scenarios.test.ts pins PLAN_ROUTE_CHECKS, five calls `team route --role <Architect|Builder|Tester|Reviewer|Documenter> --host claude-code --cwd /project --json` (timeoutMs 2000) after the four per-prompt calls; scenario j pins the same list, the cost test pins all nine calls and length 9.
  - Item 3: src/global/team/launch-decision.js. readQualification records officialTeam (the routed answer's teamSelection.team is default and assignmentSource officialTeam). decideLaunch: where P7 applied, a linked launch with officialTeam true takes P17; its directive carries qualification scorer_failed with empty sets, the shape every P17 carries (core and hook row rules unchanged). Project selection and no selection keep P7.
  - RED: test/official-team-routed.test.js:181 got row P7 (keep, MODEL_UNREPRESENTABLE, qualification ok). The P7 pins (test/launch-decision.test.js:81, project and no selection) and the absent-selection trace-only test (test/official-team-routed.test.js:406, capabilityUsed 'unknown', review counts) passed before and after.
  - GREEN and checks (KAIRO_SANDBOX_MODE=network scripts/test-sandboxed.sh, node --test with the isolation preload): official-team-routed, launch-decision, exec-route-gate-repro, team-exec, core-hook/*, admission-*: 683 tests, 682 pass, 1 fail (pre-existing L7 core-hook/t4-s123 5a, same actual text). claude plugin test (L8/L10 recipe, one run): 613 tests across 8 files, 613 pass, 0 fail, exit 0; environment record provider claude, kind version, mode allowlist, modality subscription, variables CLAUDE_CONFIG_DIR, HOME, LANG, PATH, TMPDIR; no login, account or network prompt. git diff --check clean. Sandbox scratches deleted.
  Open: other-provider recheck of item 3 (owner condition, decision core). Risk: items 2 and 3 (launch decision for a linked official launch).

- L14 (2026-11-26): T2 (S2) and T3 (S3) written by the Claude-side builder (Sonnet 5.5), no commit.
  Test: test/governed-first-run.test.js, through the public CLI (`node bin/kairo.js` children, as the T16 checks C1 to C10 run it) with a scratch HOME/HARNESS_HOME/CODEX_HOME, the fixture fetch preload with no routes, and the fake `claude`/`codex` of test/helpers/recording-provider-bins.js. The helper gained an opt-in `answers` option: `codex ... exec` prints a `codex exec --json` stream with a fresh thread id and writes that thread's rollout (token_count) under the scratch CODEX_HOME; `claude ... -p` prints one stream-json result line. Without the option every such call is still refused, so C1 to C10 are unchanged. One step is not a child: `team admission enable --yes` needs a terminal on stdin and stdout, so it runs through runAdmissionCli with its documented `isInteractive` seam. Account world: the T16 one (Claude opus/sonnet/haiku 5.5, Codex gpt-c1..c3, published Anthropic pages).
  Steps and assertions: 1. `team default approve` preview (applied false, sha256 fingerprint), `--yes --fingerprint` exit 0, `team use default` (team default, scope project, approval valid with the previewed fingerprint, grants all false, execution not yet authorized), admission enable applied/active, `team admission status` active/enabled. 2. `team task open` (draft id), `team task-state` linked with active admission. 3-6. For each role, `team route --role R --task-id T --admission-contract 1` answers ROUTED from the official team (teamSelection default, execution authorized, launchable, seat tier provisional): Builder claude/claude-opus-5-5/team-builder/medium, Test Repro Runner claude/claude-haiku-5-5/team-test-runner/low, Reviewer codex/gpt-c1/team-reviewer-codex/high; then `team exec --provider --model --effort --role R --task-id T` of exactly that seat exits 0 with exactly one answered spawn (claude argv starts `--effort E --model M -p`; codex argv starts `-c model_reasoning_effort="high"` and holds `--model gpt-c1 exec --json`, task last); the ledger gains exactly a launch and an outcome row with role, agent kairo-P, adapter, model, task id, taskIdStatus linked, provisional true, launchClass operational, capabilityUsed unverified, no override; outcome completed with exec state completed and confirmedModel null. Before the Reviewer, task-state shows one writer and excludedProviders ['claude']; the Reviewer runs on codex, and its outcome carries the captured thread id. 7. `team verdict --agent kairo-codex --result pass --execution-id <review>` exit 0, one verdict row bound to the execution and task; `team task-state`: WAIT_FOR_INDEPENDENT_REVIEW, review null, reasons [no_review, provisional_review], provisionalReviews [[review id, codex, true]]. 8. `team consumption collect --json`: 3 rows added, one per launch id, each valid kairo.consumption/v1; unjoinable 2, artifactMissing 0; summary exact 1, concurrent_ambiguous 1, none 1. Tripwires: no fetch, and no inference call other than the three answered launches.
  Consumption rows, joined to the ledger launch row by execution id: Builder claude-opus-5-5: tokens null, tokenSource unknown, measuredBy none, confidence none. Test Repro Runner claude-haiku-5-5: tokens null, unknown, none, confidence concurrent_ambiguous (its quota span starts at the account sample taken before the Builder ran, so the Builder overlaps it). Reviewer gpt-c1: tokens {input 1200, output 300, cacheRead 200, cacheWrite 0, reasoning 50} observed_usage from codex_rollout (evidenceRef the rollout basename of its thread), confidence exact. All three: durationBasis process_exit, model.reported null. The consumption row has no model or role field of its own: both come from the ledger row joined by the exact id. The Claude execs have no join key because team exec captures a session link for codex only.
  Finding for Unit C (L3): the effort used appears only in the spawn argv; neither the ledger launch row nor the consumption row records it (the test pins its absence).
  Missing piece fixed (S2 rule): RED, the Builder and Test Repro Runner execs exited 1 with 'Model "claude-opus-5-5" is not executable for claude; refresh with kairo team route --refresh.' (and claude-haiku-5-5). Cause: exec executability reads the project routing-input cache (absent: refresh needs an approved project team, service.js refreshRoutingInputs) or the live catalog, which holds no Claude access evidence; the remedy it names fails for an official-team project. The T6 tests had injected isModelExecutable true, hiding it. Fix, src/global/team/team-exec.js: officialSeatExecutable (line 241) and the deferral (lines 317-324, 341). When both checks fail for a role launch with the official team selected, the refusal waits for the task identity; the launch is executable only when the role's route answers ROUTED from the official team for that linked task (authorized) and provider and model are that role's available official seat. Every other launch is refused as before, before any spawn or row. A second test pins this: unlinked, off-seat (claude-sonnet-5-5), another role's seat (claude-haiku-5-5 as Builder) and role-less launches exit 1 with the same message, no spawn and no ledger row; the linked seat still runs. docs/cli-reference.md (team exec executability paragraph) updated.
  Checks (KAIRO_SANDBOX_MODE=network scripts/test-sandboxed.sh, node --import ./test/helpers/test-isolation-preload.mjs --test): governed-first-run, official-team-routed, standard-team-launch, official-team-acceptance, launch-consumption, team-exec: 145 tests, 145 pass, 0 fail. Extra exec-adjacent set (team-exec-lifecycle, team-exec-effort, exec-route-gate-repro, admission-routes-active, admission-no-hook-credit, routing-trace, t33-per-launch-model, core-hook/exec-v1, billing-enforcement): 129 tests, 128 pass, 0 fail, 1 skipped. claude plugin test (L8/L10/L13 recipe, one run): 613 tests across 8 files, 613 pass, 0 fail, exit 0; environment record provider claude, kind version, mode allowlist, modality subscription, variables CLAUDE_CONFIG_DIR, HOME, LANG, PATH, TMPDIR; no login, account or network prompt. git diff --check clean. Sandbox scratches of these runs deleted.
  Risk: items 2 and 3 (team exec launch gate: executability for official seats; the shared refusal path keeps its message). Needs the other-provider verifier before commit.

- L15 (2026-11-26): Correction batch for step 2, commit 7a816a852, after the Codex review NOT APPROVED with one blocker. Written by the Claude-side builder (Sonnet 5.5), no commit.
  Blocker, verbatim: "P2 src/global/team/team-exec.js:322-324: billing-blocked models reach the deferred executability check. With the official team selected, --role Builder and a linked task, a model such as claude-fable-5-1 or an unknown Claude ID consumes stdin and calls officialSeatExecutable / readTeamRoute; the baseline refuses before either step. This breaks owner rule (g). Open stdin can also delay the refusal indefinitely. Fix: exclude billing-blocked models before the deferral; keep the final billing gate after redirects."
  RED (test/team-exec-official-seat-order.test.js, new, before any source change): 5 tests, 1 pass, 4 fail. Tests 1-2 (claude-fable-5-1, claude-unknown-9-9, endless stdin): 'team exec did not refuse within 5000 ms (stdin reads: 1, route reads: 0)'. Tests 3-4 (refusal order, advisory): an off-seat deferred launch with KAIRO_EXEC_TIMEOUT_MS invalid refused with the timeout error instead of "not executable".
  Fix, src/global/team/team-exec.js: the deferral (officialSeatPending) now requires launchBillingGate to admit the requested model, so a billing-blocked or unknown Claude model is refused as "not executable" before stdin and before any route read. The final billing gate after directive redirects is unchanged. The deferred check moved ahead of the timeout: with --task-id it runs before stdin is read; with the task marker only, stdin is read, the check runs, then the timeout is resolved; the kairo-role checks follow. The task identity resolved for the check is reused.
  Refusal order pinned (deferred launch): billing-blocked or not deferrable -> "not executable" (no stdin read, no route read); official-seat check -> "not executable"; invalid --timeout or KAIRO_EXEC_TIMEOUT_MS; conflicting or mismatching kairo-role line; then the existing admission, billing, effort, seat, session, ledger and spawn steps. Tests: test/team-exec-official-seat-order.test.js (with --task-id: no stdin read, one route read; marker only; the seat itself passes the deferral and then meets the timeout and kairo-role refusals).
  Advisory coverage, test/governed-first-run.test.js (S2 fix test): billing-blocked claude-fable-5-1, unknown claude-unknown-9-9, inactive admission (team admission disable, then enabled again), invalid approval (scope edited, fingerprint mismatch, `team use` reports invalid), stale approval (scope re-fingerprinted without claude::claude-opus-5-5 for Builder, `team use` reports stale) and unverifiable approval (in process over the same scratch stores, official-team state injected into the route; the route answers official_team_approval_unverifiable). Each case: exit 1 with the "not executable" refusal, zero spawns, zero ledger rows and zero trace rows; the approved record is restored after each edit and the seat still runs at the end. No assertion deleted.
  Finding (not changed, advisory): the pre-existing late refusal stays. A governed launch writes its ledger launch row (team-exec.js:468 appendLaunchRecord; 451 at commit 7a816a852, before the trace input) before the confirmed-exhaustion recheck at team-exec.js:489 (471 at 7a816a852) that can still refuse it (`Launch refused (confirmed exhaustion of P appeared after admission)`), so a refused launch can leave a launch row.
  Checks (KAIRO_SANDBOX_MODE=network scripts/test-sandboxed.sh, node --import ./test/helpers/test-isolation-preload.mjs --test): governed-first-run, team-exec*, billing-*, exec-route-gate-repro, official-team-routed: 243 tests, 243 pass, 0 fail, exit 0. git diff --check clean. No integrations change, so claude plugin test was not run. Sandbox scratch deleted.
  Risk: items 2 and 3 (team exec launch gate and refusal order). Needs the other-provider recheck of the blocker.

- L16 (2026-11-26): Step 3 implementation, no commit. Current owner instructions authorize repairing the Claude governed-path id join and adding optional effort only at an existing natural ledger seam; this supersedes L3's no-new-fields restriction for that optional field only.
  Root cause verified in source: team exec only received Codex providerSession from its supervisor; collect routed every captured thread to Codex rollout lookup and Claude had only an injected transcript resolver.
  Tests written before production edits: governed flow now creates Claude transcripts and expects observed usage with exact attribution for both Claude roles, retaining Codex assertions. Added legacy ledger read/byte-preservation coverage and exact/missing/duplicate Claude transcript cases. RED/GREEN not observed: owner expressly prohibits this session from running tests.
  Implementation: capture Claude init/result session_id using the shared fail-closed reducer and canonical sessionRef builder; read only exact session transcript basenames, reject duplicate matches, reuse summarizeClaudeTranscript. No provider argv/output change, token estimates, quota splitting, migration, real provider invocation, network or commits. launchFacts naturally supports optional bounded effort on new launch rows; omitted effort remains absent. Consumption schema remains unchanged.
  Verification (corrected in L17): done, committed as ce4ad942e; 158/158 run by the main session (scripts/test-sandboxed.sh node --import ./test/helpers/test-isolation-preload.mjs --test test/governed-first-run.test.js test/launch-consumption*.test.js test/team-exec*.test.js test/launch-ledger*.test.js); approved by the Claude verifier.
  Risk: item 3 (shared collector's provider dispatch). Independent read-only inspection found no concrete blockers. Advisory: init/result conflicting-id capture lacks end-to-end coverage, and transcript-file symlinks are followed (existing telemetry walker skips them). Runtime proof deferred to the main session.

- L17 (2026-11-27): Deviation from L3 decision 3, accepted by the owner. L3 decision 3 said to add no ledger fields ("No se agregan campos al ledger ni se construye nada."). Commit ce4ad942e added the optional `effort` field to new ledger launch rows. Sam accepted it on 2026-11-27. Owner decision, verbatim (Spanish):

  "Decision de Sam sobre el campo effort del Paso 3 (ce4ad942e): se mantiene, no se revierte. Motivo: el campo es opcional, nadie lo lee desde el ledger (ni ruteo, ni credito, ni launch-consumption.js) y las filas viejas se leen igual. La regla sin campos nuevos buscaba no reconstruir launch-consumption.js, y este campo no lo hace."

  Effort meaning (S3, docs/cli-reference.md team exec): `effort` is the REQUESTED effort, the `--effort` value passed by whoever launched. It is not the observed effort the provider ran at. A row has no `effort` field when nobody passed the flag. Source note: team-exec.js also records an effort that a routing redirect (line 393) or a capacity handover (line 566) sets in place of the flag, so a redirected launch without `--effort` can still carry the field.
  Status correction: T3 and L16 said partial and tests not run. Corrected: done, 158/158 run by the main session, approved by the Claude verifier.
  Findings for Unit C (recorded only, no code change):
  1. The Claude consumption join checks the transcript file name, not the sessionId inside the file. See launch-consumption.js:372-377 (claudeTranscriptBySession reads `<sessionId>.jsonl` under each project directory and never compares the sessionId recorded in its lines).
  2. When a Claude run launches subagents, their tokens are not added, even though the row says exact. That number is a floor, not a total.
  3. measuredBy `claude_subagent_transcript` also appears for main exec sessions, which is a misleading label.

- L18 (2026-11-27): Finding recorded only, no code change. Sam wants it fixed after step 4 as a separate unit.
  Finding: the project-team routing path does not apply the generation rule when it distributes by quota.
  1. Run from this worktree, `kairo team routes --json` returns status active and teamSelection null. That is the agentic-harness project team, not the official team.
  2. On that path the Reviewer route says, verbatim: "GPT-5.6-Sol replaces the approved GPT-6-Astra for this task (distribution)".
  3. The quota distribution (src/global/intelligence/model-distribution.js:148) does not apply the generation rule, and drops gpt-6.2-sol and gpt-6.2-astra as unqualified.
  4. `kairo team default --json` does apply the rule: gpt-5.6-sol is generation_superseded in all 9 roles (successor gpt-6.2-sol), and so are gpt-6.1-sol and gpt-6-astra.
  Also recorded:
  - Sam accepted the effort wording "requested by whoever launched or by the redirect"; no code change is needed.
  - The route table the orchestrator first reported came from the project team, not the official team. It was corrected before any request for the step 4 approval.

- L19 (2026-11-27): Step 4 pilot setup on the real harness home. Nothing approved, admitted, opened or launched.
  Pilot repo: /Users/kal-el/Desktop/kairo-pilot-runs/governed-first-run-2026-11-27 (git init, one README commit 20ec901). CLI: node /Users/kal-el/Desktop/agentic-harness-worktrees/governed-first-run/bin/kairo.js (worktree HEAD 474ed7217), run from the pilot repo with HARNESS_HOME and CLAUDECODE unset.
  Harness home: the real one (/Users/kal-el/.harness), by Sam's decision. No seeding and no probes. Reason: a dedicated empty home (local-canary.md L3 steps 2-3) left all 9 official seats unavailable with access_unverified, because the entitlement cache, the usage samples and the capability snapshot are empty there. Filling them needs gated or forbidden commands (route refresh, verify-access, the entitlement probe, which is a real model call). The empty dedicated home was deleted afterwards.
  Files in /Users/kal-el/.harness:
  1. Written now by `team use default` (project scope, never --global): /Users/kal-el/.harness/team-selection/projects/50ed0342306b8506.json. No global.json exists.
  2. Written later by Sam's `team default approve --yes --fingerprint sha256:d70c139bb4f9814a1cfe389b376cd38c76a38892d6daa0ae8f50d09f335ba6ce`: /Users/kal-el/.harness/official-team-approval.json (account scope, all projects).
  3. Written later by Sam's `team admission enable --yes`: /Users/kal-el/.harness/sessions/50ed0342306b8506/admission-contract.json (admission-contract.js:23-24, next to the project launch ledger).
  Approval preview (no --yes): version 0.37.0-beta.1+2026.11.14.price-position.1; providers claude and codex; Builder alternatives claude-opus-5-5 and claude-sonnet-5-5; Test Repro Runner claude-haiku-5-5, claude-opus-5-5 and claude-sonnet-5-5; Reviewer claude-haiku-5-5, claude-opus-5-5, claude-sonnet-5-5 and gpt-6-luna; every listed model at efforts low, medium and high. Constraints: Reviewer on a provider other than every Builder provider, subscriptions only, at most 2 roles per physical model. Grants: none (APPROVAL_GRANTS launch, write, delivery and projectStrategy all false).
  Read-only seats (`team default --json`, exit 0, approval none): Builder claude claude-sonnet-5-5 low; Test Repro Runner claude claude-haiku-5-5 low; Reviewer codex gpt-6-luna high. All three provisional; none is generation_superseded, so gpt-6-luna is not generation_superseded.
  Read-only routes: `team route --role <R> --json` for those three roles returns OFFICIAL_TEAM_BLOCKED, code official_team_not_approved, teamSelection {team: default, scope: project}. That is the expected fail-closed state before approval.
  Official path facts (from code reading):
  1. The official path does not distribute by quota. officialTeamRoute (project-router.js:80-111) returns seat.provider and seat.modelId as-is. Its callers return directly: routing-input-cache.js:460 and 475, service.js:3115 and 3117. Distribution (distributeAcrossPool) runs only at project-router.js:986, on the project path.
  2. Unverified: whether the capacity handover (team-exec.js:566) respects the generation rule when a provider runs out.
  Findings (recorded only, no code change):
  1. `team default` exits 0 even when all 9 seats are access_unverified (seen with the empty dedicated home).
  2. `team routes --json` returns status none and no rows in the pilot repo even with the official team selected. readTeamRoutes (routing-input-cache.js:496) returns early when the project has no active project strategy, before it reads the selection (line 505). So the plural view is blind to the official team in a repo without a project team; the per-role `team route` takes the official branch (line 277).
  3. The approval scope admits older-generation models as Technical Lead alternatives (claude-opus-5, gpt-5.6-luna, gpt-5.6-terra), while the preview states "superseded generations excluded unless justified_legacy". Not checked: whether these are generation_superseded or justified_legacy.
  Close-out plan: in the pilot repo Sam runs `team admission disable`, then `team use project`. The account approval file /Users/kal-el/.harness/official-team-approval.json stays; Sam may delete it if he wants no approval left.

- L20 (2026-11-27): Findings recorded only, no code change.
  1. Justified legacy alternatives for the Technical Lead.
     - The Technical Lead alternatives claude-opus-5, gpt-5.6-luna and gpt-5.6-terra are marked justified_legacy.
     - A read-only call to classifyGenerations (src/global/intelligence/generation-competitiveness.js:179/321) gave basis task_signal (agenticExecution, tau-airline) against each successor:
       - claude-opus-5: 0.779259 vs claude-opus-5-5 0.753333;
       - gpt-5.6-luna: 0.696667 vs gpt-6-luna 0.673333;
       - gpt-5.6-terra: 0.723334 vs gpt-6.1-terra 0.684444.
     - The source is the OpenRouter benchmark cache: measured, not verified.
     - The basis is not price.
     - Each comparison rests on one matched signal.
     - Caveat: the call simplified the team default pool and aptitude lookup, so these results are provisional and are not an exact reproduction.
     - Conclusion: a narrow single-benchmark advantage, not a general one; it is an artifact of having one signal per model.
  2. Snapshot coverage. The snapshot has 158 usable intelligence rows, 0 coding and 0 agentic. All 9 official seats are provisional, with 1 signal each.
  3. Approval preview. The approval preview does not show the justified_legacy reason. The preset output's excluded entries carry only provider, modelId, reason, gate, passed, detail, supersession, roles, justifiedFor and statuses.
  4. Commands A and B. These are the approval and admission commands. Both are still not run, pending Sam's decision on the approval scope.

- L21 (2026-11-27): Capability wiring matrix between the official and project paths recorded in odd/analysis/capability-wiring-matrix.md; documentation only, no code change.

- L22 (2026-11-27): Approval scope decision and a justified legacy finding; documentation only, no code change.
  1. Approval scope approved. Sam approved the official-team approval scope on 2026-11-27.
     - He approved it knowing that the scope includes claude-opus-5, gpt-5.6-luna and gpt-5.6-terra as justified_legacy alternatives for the Technical Lead.
     - The pilot does not use the Technical Lead role.
     - Sam runs command A (approve with fingerprint sha256:d70c139b...) and command B (admission) in his own terminal. The orchestrator does not run them.
  2. Bug for the wiring unit, no code change now. One signal outside the role (tau-airline, a 2 to 4 point margin) is enough to justify an older-generation model as justified_legacy.
  3. How to undo the approval: delete ~/.harness/official-team-approval.json. There is no revoke command.
  4. Correction accepted. The generation-rule row in odd/analysis/capability-wiring-matrix.md is partial, not complete.
     - src/global/team/service.js:1703-1704 passes generationInventory.
     - project-router.js:556-558 does not pass it.
     - The quota distribution does not pass it.

- L23 (2026-11-27): Step 4 of the governed first run: approval, admission, linked task and effective routes. Read-only except the task record; nothing launched, no team exec, no claude or codex run.
  1. Sam ran command A and command B in his own terminal. Verbatim outputs:
     - A: "Official default team approved: version 1, sha256:d70c139bb4f9814a1cfe389b376cd38c76a38892d6daa0ae8f50d09f335ba6ce."
     - B: "Admission contract enabled for this project (core a81ea14f4cce5e90e3f70d19a23a9566d8a02f2d, plugin 0.9.1)."
  2. Files under ~/.harness:
     - ~/.harness/official-team-approval.json (18192 bytes, 08:52);
     - ~/.harness/sessions/50ed0342306b8506/admission-contract.json (215 bytes, 08:52);
     - ~/.harness/team-selection/projects/50ed0342306b8506.json (218 bytes, 08:14);
     - there is no ~/.harness/team-selection/global.json.
  3. Linked task.
     - Command: kairo team task open --title "Add slugify helper with tests" --json, run in the pilot repo.
     - Task id: 20261127145331-add-slugify-helper-with-tests-35ad7e9e (state draft).
     - Record path: the pilot repo, not ~/.harness. Files: .ai/tasks/20261127145331-add-slugify-helper-with-tests-35ad7e9e/task.md (38 bytes) and status.json (973 bytes).
     - The command accepts only --title, so the description (src/slugify.js, test/slugify.test.js with node:test, node --test, diff review) is not stored in the record.
  4. Effective routes: kairo team route --role ROLE --task-id ID --admission-contract 1 --json.

     | Role | Decision | Provider | Model | Effort | Provisional | Agent | Expected | Match |
     |------|----------|----------|-------|--------|-------------|-------|----------|-------|
     | Builder | ROUTED | claude | claude-sonnet-5-5 | low | true | team-builder | claude-sonnet-5-5 low | yes |
     | Test Repro Runner | ROUTED | claude | claude-haiku-5-5 | low | true | team-test-runner | claude-haiku-5-5 low | yes |
     | Reviewer | ROUTED | codex | gpt-6-luna | high | true | team-reviewer-codex | codex gpt-6-luna high | yes |

     - No route mismatch against the expected table.
     - None of the three routed models is generation_superseded in team default --json. The superseded set is claude-haiku-4-5, claude-opus-4-6, claude-opus-4-7, claude-opus-4-8, claude-opus-5, claude-sonnet-4-6, claude-sonnet-5, gpt-5.6-luna, gpt-5.6-sol, gpt-5.6-terra, gpt-6-astra, gpt-6-sol and gpt-6.1-sol.
     - The Reviewer answer lists no excludedProviders, because no provider has written for the task yet.
  5. Findings, no code change.
     - Role ids are the display names and are case-sensitive. With --role builder (lowercase), route answers OFFICIAL_TEAM_BLOCKED with reasonCode no_seat and why "The official seat cannot launch (no_seat); no other team stands in." The seat lookup misses (officialTeam.seat is null) although approval is valid and the task is linked. The same happens for test-repro-runner and reviewer.
     - team default --json marks all nine seats tier provisional and routable false, and its help says provisional seats are "never routable". Under a linked task and active admission, route still answers ROUTED with provisional true. The two surfaces disagree.
  6. Quota (kairo team pacing; percentages are remaining):
     - Claude: 5h 77% (resets 12:50 pm), week 6% (resets Nov 29).
     - Codex: 5h 96% (resets 1:06 pm), week 84% (resets Dec 3).
     - Pacing recommends claude for the next writer.

- L24 (2026-11-27): The step 4 real run stopped after the Builder. Documentation only, no code change.
  1. Launch.
     - Pilot repo: /Users/kal-el/Desktop/kairo-pilot-runs/governed-first-run-2026-11-27.
     - Task: 20261127145331-add-slugify-helper-with-tests-35ad7e9e.
     - The main session ran the worktree CLI: team exec --provider claude --model claude-sonnet-5-5 --effort low --role Builder --task-id <id>.
     - Execution id: e4abd720-08f2-48c3-8af4-21d1ae6a411e.
  2. Result: FAILED, nothing built.
     - The child Claude replied, verbatim excerpt: "the project's guard blocked my file writes with this message: The orchestrator does not write files. Delegate the write to the role that owns it… with the Agent tool."
     - The prompt forbade subagents, so the child stopped.
     - No package.json, no src/slugify.js and no test were created.
  3. Root cause, observed.
     - The governed claude -p child loads Sam's global ~/.claude config, including the kairo-router plugin.
     - That plugin treats the child's main thread as an orchestrator and denies writes.
     - The child also wrote .atl/ (the gentle-ai skill registry) into the pilot repo.
     - git status in the pilot repo after the run shows ?? .ai/ and ?? .atl/, and no tracked changes.
  4. Sam's one-attempt rule applied. Test Repro Runner and Reviewer were NOT launched.
  5. Consumption, joined exactly by the step 3 Claude transcript join (claude_subagent_transcript, exact).
     - Tokens: input 4, output 1150, cacheRead 113688, cacheWrite 114624.
     - Duration: 17.9 s.
     - Claude weekly quota went from 6% to 5% (observed_quota_delta, 1 point).
     - Codex was not used by the run.
  6. Quota (percentages are remaining).
     - Before: Claude 5h 75%, week 6%; Codex 5h 74%, week 81%.
     - After: Claude 5h 74%, week 5%; Codex 5h 69%, week 80%.
     - The Codex drop is from other sessions, not this run.
  7. Ledger findings.
     - The launch row has selectionMode explicit and recommended.reasonCode caller_selected, although the route was ROUTED by the official team.
     - The outcome was recorded as completed (exit 0) although nothing was built.
     - The verdict is none, left as is.
     - served is unknown and identity is unverified.
  8. Worktree governed-first-run unchanged by the run: 0 status lines.
  9. Needs Sam's decision before any retry. The governed child must not inherit the orchestrator-only guard. This requires a code change.

- L25 (2026-11-27): Sam's decision: the governed Claude child runs isolated; kairo-router is not touched. The coordinator approved forwarding `role` into `adapter.buildLaunch` because the previous call at team-exec.js:442 omitted it. Scope: code and tests only, no commit, no sandboxed test runner, no model call, no network, no real HOME, no Engram writes.
  1. Change: team-exec.js forwards only `role`; claude.js adds `--safe-mode` before `-p` on its ordinary role launch path, after the unchanged strict-write and read-only returns. HOME and CLAUDE_CONFIG_DIR are not changed, and `--bare` is not used (delegated-write-admission.js:68 forbids it). Roleless argv remains exactly as before. CLI reference documents disabled customizations and the managed-policy exception. No kairo-router changes.
  2. RED first: wrote adapter and team-exec regression tests and updated the governed-flow argv pins before editing production code. Static RED reason: the original ordinary adapter argv contains no `--safe-mode`, and team exec did not pass `role`; both exact role argv assertions therefore fail against HEAD 1d27de8ba. No RED or GREEN execution is claimed. The roleless exact-argv tests preserve baseline behavior. The Builder prefix is now exactly `['--effort', 'medium', '--model', 'claude-opus-5-5', '--safe-mode', '-p']`; Test Repro Runner's five-element prefix also pins `--safe-mode`. No assertions deleted.
  3. Billing finding: the real `launchBillingGate` runs in the attempt loop immediately after admission, before effort/seat checks, adapter construction, ledger and spawn (team-exec.js:417-418). The new first-attempt test uses claude-fable-5-1 with role Builder, forces executability true to avoid the earlier catalog refusal, pins the exact billing refusal, and asserts zero spawns, zero seat-route reads and no ledger row. No gate defect found by source inspection; runtime proof remains pending with the main session.
  4. Local investigation: invoked only the installed 2.1.332 binary's `--help`, with an allowlisted environment and scratch HOME, CLAUDE_CONFIG_DIR, TMPDIR and cwd; stdin /dev/null. Help exited 0. It says `--safe-mode` disables CLAUDE.md, skills, installed plugins, hooks, MCP servers, commands, agents and other customizations; admin-managed settings and managed-plugin hooks still apply. Authentication, model selection, built-in tools/plugins and permissions work normally. This is customization isolation, not a new filesystem sandbox.
     - Safe mode with `-p --output-format stream-json --verbose`: UNVERIFIED in operation. Help lists safe mode without a print incompatibility and explicitly documents stream-json for print, but does not prove their combined behavior. Minimal future authorized check: one harmless print request using those exact flags in a scratch project/home and confirm valid init/result stream-json and exit 0. No such request was run.
     - Session transcript persistence with safe mode: UNVERIFIED. Help documents `--no-session-persistence` as the print-mode opt-out; our argv does not pass it, but help does not explicitly guarantee persistence under safe mode. The same future authorized check should capture session_id and verify its exact JSONL transcript under the scratch CLAUDE_CONFIG_DIR/projects, with matching session identity. No transcript-writing inference was run here.
     - Read-only uses `--restricted`; strict-write uses `--restricted --strict-mcp-config` (claude-write-containment.js:168). Local help says restricted ignores user/project/local settings, removes code-running tools and WebFetch unless explicitly named, and starts no plugin language servers; managed settings and explicit --settings still apply. It does not promise to disable all plugins, hooks or CLAUDE.md. Full customization isolation on either existing path is NOT VERIFIED; neither was changed.
  5. Findings recorded only, no fixes:
     - claude.js:24-25 preserves HOME and CLAUDE_CONFIG_DIR. Before this change the governed role inherited launcher personal configuration, contradicting the stable-role principle (the L24 child loaded the personal guard). The directories remain unchanged; safe mode now disables customizations on the ordinary role path.
     - codex.js adds `--ignore-user-config` only at lines 38 and 56; whether the Codex default path loads user config is NOT VERIFIED. No Codex invocation or change.
     - The child wrote `.atl` into the pilot repo (L24 evidence, not independently revisited here).
     - The ledger marks completed on exit 0 with no work, records selectionMode explicit and caller_selected although the route came from the official team, and records served model unknown (L24 evidence). No ledger changes.
  6. GREEN plan (main session only): `KAIRO_SANDBOX_MODE=network scripts/test-sandboxed.sh node --import ./test/helpers/test-isolation-preload.mjs --test test/claude-execution-adapter-safe-mode.test.js test/governed-first-run.test.js test/team-exec*.test.js test/exec-route-gate-repro.test.js test/official-team-routed.test.js`. The last two files need no argv-pin changes. Tests and runtime compatibility remain pending; no GREEN verdict. Risk: item 2 (governed-child customization isolation); independent verification remains main-session-owned.

- L26 (2026-11-27): Independent verification of fc0054c19 and two findings. Documentation only, no code change.
  1. Verdict: the Claude verifier APPROVED fc0054c19 with no blockers.
     - Its probes found `--safe-mode` on every Claude spawn from team exec: claude-to-claude handover, codex-to-claude handover, a role taken from a kairo-role line, and the effort flag.
     - Other adapters are unaffected.
     - The only other buildLaunch caller is run-supervisor.js:173. Aptitude probes use read-only or strict, so they get no `--safe-mode`.
     - The billing gate runs on every attempt (team-exec.js:417-418) and on handover candidates (team-exec.js:556). buildClaudeLaunch has its own gate (claude.js:95).
     - Base comparison: 243 pass, 5 fail, matching the RED. HEAD: 248/248.
  2. Advisories.
     - `--role` with an empty value gives no role and no `--safe-mode`. This is the same as at base.
     - The gate keys on role inside buildClaudeLaunch, so a future run-supervisor caller with a role on the default path would also get `--safe-mode`.
     - governed-first-run.test.js lines 175 and 182 no longer check `--output-format` and `-p`. The full argv test at test/team-exec.test.js:46 covers both.
  3. Still unverified: `--safe-mode` together with `-p`, stream-json and `--permission-mode auto` in a real run, and whether the transcript is still written. Checking this needs one real call authorized by Sam.
  4. Finding (no action): Kairo gives gpt-6.2-sol and gpt-6.2-astra low reasoning confidence and seats neither in any official-team role. The generation rule excludes gpt-6.1-sol and gpt-6-astra. As a result, both Codex lines stay out of the official team. The exact reason is NOT VERIFIED.
  5. Finding: the approved agentic-harness project team has 5 of 9 seats on models Kairo marks superseded: Technical Lead and Documenter on gpt-6.1-sol, Security Reviewer on gpt-6-astra, Reviewer on gpt-5.6-sol via distribution, and Deliverer on claude-haiku-4-5. A project team keeps the models it had on the day it was approved.
- L27 (2026-11-27): Sam contributed an official team design proposal, stored verbatim as input in odd/analysis/official-team-design-input.md.

- L28 (2026-11-27): One minimal real call, authorized by Sam ("el sí para la llamada mínima real. SI"). It verified the two points still open after fc0054c19. Documentation only, no code change.
  1. Command: `claude --model claude-haiku-5-5 --safe-mode -p --output-format stream-json --verbose --permission-mode auto --permission-prompts none "Reply with exactly the word OK. Do not use any tools."`. It ran in the pilot repo with CLAUDECODE and HARNESS_HOME unset.
  2. Result: exit 0. The stream had 4 lines, including both init and result. The result was "OK" with subtype success, and the model was claude-haiku-5-5.
  3. Init line: mcp_servers 0, 25 tools, 9 plugins, permissionMode auto. The plugin names were not checked; the help says built-in plugins keep working.
  4. Transcript: written as `~/.claude/projects/-Users-kal-el-Desktop-kairo-pilot-runs-governed-first-run-2026-11-27/49b5c4dd-021c-4427-ba78-ecb857225003.jsonl`. It has an assistant row with message.id and usage, so the step 3 exact join still works.
  5. Cost: cache_creation 7022 plus cache_read 11837, about 18.9k tokens. The Builder launch without safe mode cost about 228k, so this is about 12 times cheaper per launch.
  6. Status: both unverified points from L25 and L26 are now verified. claude-haiku-5-5 accepts permission mode auto.
  7. Next: retrying step 4 still needs a new yes from Sam.

- L29 (2026-11-27): The step 4 governed run, retried and completed.
  1. Context.
     - Sam gave a new yes to retry.
     - Before the retry, the stray .atl/ was deleted from the pilot and the routes were reread.
     - Builder and Test Repro Runner were unchanged.
     - The Reviewer route was gpt-6-luna with effort lowered from high to medium, because the quota rule applies when Codex 5h quota is at or below 25% (effort-policy.js:69-71). Sam chose to launch the Reviewer with medium.
  2. All three roles went through `team exec --role --task-id` from the main session, one attempt each.

     | Role | Exec | Model | Effort | Result | Tokens |
     |------|------|-------|--------|--------|--------|
     | Builder | d4996a77 | claude-sonnet-5-5 | low | Created package.json, src/slugify.js and test/slugify.test.js; node --test 7/7. | input 4, output 937, cacheRead 30298, cacheWrite 7618; exact via claude transcript. |
     | Test Repro Runner | 2deeb953 | claude-haiku-5-5 | low | node --test exit 0, 7/7, all 7 required cases present, no changes. | input 4, output 581, cacheRead 33102, cacheWrite 6734; exact. |
     | Reviewer | 72ac213f | codex gpt-6-luna | medium | Verdict "VERDICT: APPROVED", "No findings". | input 291406, output 674, cacheRead 243456, reasoning 261; exact via codex rollout. |

     - The failed Builder run before `--safe-mode` cost about 228k cache tokens.
  3. Quota.
     - Claude weekly went from 5% to 4% across Builder and Test Repro Runner. The quota delta was unattributed.
     - Claude 5h was 66% before and 65% after.
     - Codex 5h stayed at 15% and weekly at 71% across the review, so the cost is not measurable at percent resolution.
  4. consumption collect: 3 exact rows, 0 unjoinable, 0 missing.
  5. Verdicts: none on all rows, left as is. Nothing was set to pass.
  6. The governed-first-run worktree was unchanged by the run (0 status lines).
  7. Pilot repo files: package.json (7 lines), src/slugify.js (10), test/slugify.test.js (34). They are untracked, and so is .ai/.

- L30 (2026-11-27): Findings from the run. No code changed.
  1. The Codex child is not isolated.
     - It used about 291k input tokens to review 3 small files.
     - It recreated .atl/ (the gentle-ai skill registry) in the pilot at 09:30:15, so the Reviewer left an untracked change. This is a finding against the read-only review.
     - codex.js adds `--ignore-user-config` only on its read-only and strict paths (lines 38 and 56), so the default path loads the user's config (AGENTS.md, MCP, skills).
     - This is the Codex counterpart of the Claude `--safe-mode` fix.
  2. The ledger records every launch as selectionMode explicit / caller_selected, even though the official team routed them.
  3. Served model is null with source none on all launches. The Codex reported model is null.
  4. The team launches view does not expose effort.
  5. The `--safe-mode` child init still lists Sam's plugins by name, including kairo-router. Whether they are loaded or only listed is NOT VERIFIED.
  6. The official route answer lists excludedProviders as [] for the Reviewer, even after a Claude Builder wrote for the task. The Reviewer was still on a different provider.
  7. Close-out pending from Sam: team admission disable in the pilot, then team use project.

- L31 (2026-11-27): Step 4 verdicts and pilot close-out. No code changed.
  1. Verdicts were recorded with `team verdict --agent --result --execution-id`. Each one targets its exact row by execution id. Afterwards `team verdict --pending` returns [].

     | Role | Exec | Launched | Result | Reason |
     |------|------|----------|--------|--------|
     | Builder | d4996a77-509b-4abf-b931-63158fd5353b | 15:27:14Z | pass | It created the three files and node --test gives 7/7. |
     | Test Repro Runner | 2deeb953-5e74-46f8-9345-a6ef723f142a | 15:27:33Z | pass | It ran the suite (7/7) and modified no files. |
     | Reviewer | 72ac213f-5a65-44df-9932-4f703f3411aa | 15:30:43Z | pass | Its APPROVED verdict is consistent with the code. Separately, it left .atl/ untracked (L30 finding 1). |
     | Builder | e4abd720-08f2-48c3-8af4-21d1ae6a411e | 14:59:05Z | fail | It produced nothing, because the inherited orchestrator guard denied its writes. |

  2. The verdict rows carry admission state inactive. Sam had already disabled admission at 15:32:52Z, before the verdicts were recorded at 15:34Z.
  3. Sam closed the pilot.
     - `team admission status` shows "Admission contract: inactive (disabled)".
     - The selection file ~/.harness/team-selection/projects/50ed0342306b8506.json now holds team "project", selectedAt 2026-11-27T15:32:52.363Z.
     - `team route --role Builder` answers WAIT_FOR_PROJECT_TEAM.
  4. The account approval stays at ~/.harness/official-team-approval.json.
  5. The stray .atl/ was deleted from the pilot.
  6. Step 4 is closed.
  7. Proposed next, not started and pending Sam's yes:
     - Isolate the Codex child. codex.js uses `--ignore-user-config` only on lines 38 and 56; it is missing on the default path.
     - Then the wiring unit, starting by reading what remains of C2 (Engram memory 5192).

- L32 (2026-11-27): Codex child context diagnosis, time 1. Read-only, no model call. No code changed.
  1. Evidence: the rollout of the pilot Reviewer, execution 72ac213f (~/.codex/sessions/2026/11/27/rollout-2026-11-27T09-30-12-01a21da0-e2a3-7571-b7e2-66a276eafdd4.jsonl).
     - The 291406 input tokens are the sum of 6 model calls of 41513, 41723, 50902, 51091, 52221 and 53956 tokens. The context is resent on every call.
     - Cached input was 6784 on the first call and between 41344 and 52096 afterwards.
  2. First-call context by part:

     | Part | Bytes | Source |
     |---|---|---|
     | AGENTS.md user message | 121829 (about 59% of the model-facing bytes) | ~/.codex/AGENTS.md, 120703 B, Sam's global Codex instructions |
     | tool definitions (additional_tools) | 39644 | plugins enabled in ~/.codex/config.toml |
     | skills_instructions | 15891 | |
     | Codex base_instructions | 12392 | built in |
     | Engram protocol developer message | 12174 | engram plugin or hook |
     | multi_agent role/mode | about 2700 | |
     | runtime session identity | 975 | hook |
     | task prompt | 1244 | |
     | Kairo pacing | 365 | hook |

     - /Users/kal-el/AGENTS.md (52.8 KB) was NOT loaded, because the pilot has its own .git root.
     - The world_state record (150825 B) is in the rollout. Whether it is sent to the model is NOT VERIFIED.
  3. Flags, codex-cli 0.172.0, from `codex exec --help`:
     - `--ignore-user-config`: "Do not load $CODEX_HOME/config.toml; auth still uses CODEX_HOME". It is expected to drop the plugins, their tools and skills, and features.hooks (the pacing, identity and Engram injections). Exactly which parts it removes is NOT VERIFIED until a measured call.
     - No flag in the help disables the global ~/.codex/AGENTS.md. NOT VERIFIED whether any `-c` key does.
     - Whether skills_instructions come from config.toml or from a skills directory: NOT VERIFIED.
     - Do not use `--ignore-rules`: it drops the user execpolicy safety rules.
     - Do not use `--ephemeral`: it stops writing session files, which would break the exact consumption join by rollout.
  4. Proposal for time 2. It needs Sam's yes and must wait until after the 1:06 PM Codex renewal.
     - For governed role launches, add `--ignore-user-config` on the default Codex path.
     - Route the review roles through the existing read-only builder, buildCodexReadOnlyArgs (codex.js:37-39). That builder already carries `--ignore-user-config`.
     - Expected cut: about 25-33% of the per-call context. AGENTS.md stays.
     - What is lost: the Engram MCP and the plugins in the child, and Kairo pacing hook advice in the child. Billing gates stay in team exec.
  5. Finding: team exec launches the review roles on the default Codex path, which writes to the workspace (`--approve-for-me`, codex.js:25-31). buildCodexReadOnlyArgs exists and is not used for Reviewer or Security Reviewer.

- L33 (2026-11-27): Codex child isolation, time 2.
  1. Governed Codex launches ignore user config. The default writable path retains `--approve-for-me` with a per-invocation untrusted project override. Reviewer and Security Reviewer are selected from the independent review analysts in the role registry and use the existing `--sandbox read-only --ignore-user-config` builder instead. Roleless argv is unchanged. Neither `--ephemeral` nor `--ignore-rules` was added; the governed fixture keeps asserting the exact rollout-based consumption join, and real rollout persistence was not rechecked.
  2. RED by inspection at `b760499b3`, not executed: the Builder regression expects `--ignore-user-config`, which the default argv lacks. Both reviewer regressions and the governed Reviewer fixture expect the read-only argv; base treats them as writable and emits `--approve-for-me`. The roleless regression pins the unchanged base argv.
  3. Billing stays in the parent. A governed unknown Codex model not in the routing cache or account catalog is refused before the seat route, ledger write, or spawn. The first-attempt launch billing gate requires an explicit Codex model; when the adapter must resolve an unadmitted model itself, it checks the catalog with `ignoreUserConfig: true` for governed launches. No gate was changed. The existing optional provider-evidence allowlist reports `argv-disallowed` for the isolated argv without blocking launch or rollout linking.
  4. Coordinator finding, recorded as supplied, not re-measured: `~/.claude/CLAUDE.md` is 849 lines, `~/.codex/AGENTS.md` is 999 lines, and `~/AGENTS.md` is 399 lines. Each was estimated at about 30k tokens and is resent on each call when loaded; L32 records that the home-level `~/AGENTS.md` was not loaded in the pilot. About 718 Claude lines and 849 Codex lines are Gentle AI-managed blocks; the Kairo block in `~/.codex/AGENTS.md` is lines 948–999. Claude Code memory docs recommend targeting under 200 lines per `CLAUDE.md`. The `project_doc_max_bytes` help text in Codex 0.172.0 limits project files only; no flag to drop the global `AGENTS.md` was identified. No global files were accessed or changed.
  5. Test execution is reserved for the main session. No provider execution or commit.

- L34 (2026-11-27): Governed Codex verification, measured context, and C2 routing map.
  1. Commit `e0b73d23e` adds `--ignore-user-config` to governed Codex role launches. Reviewer and Security Reviewer use the read-only builder instead of `--approve-for-me`.
     - RED at base: 13 failures. GREEN: 167 of 167. The Claude verifier APPROVED it: 174 of 174, with no blockers.
     - Governed `verify-provider` launches now report untrusted (`argv-disallowed`) because `--ignore-user-config` is not on the allowlist in `codex-provider-evidence.js` line 242.
     - Broken-trust refusal is tested only for roleless launches.
     - The roleless unknown-model test was replaced by a Builder-only test.
     - Lowercase `reviewer` still gets `--approve-for-me`.
     - `run-supervisor` role runs now also get the governed argv.
  2. One real measured call: Builder argv, model `gpt-6-luna`, 13:14.
     - The child wrote and then deleted a probe file; exit 0.
     - First-call input was 43278 tokens, against 41513 before the change. There was no reduction.
     - Bytes before and after, by part:

     | Part | Before | After |
     |---|---|---|
     | AGENTS.md | 121829 | 121829 |
     | tools | 39644 | 39583 |
     | skills | 15891 | 22902 (from the agents skills directory) |
     | new default You-are-Codex message | 0 | 17793 |
     | base_instructions | 12392 | 18055 |
     | Engram protocol and hook messages | about 13.5k | 0 |

     - `--ignore-user-config` does not cut context. The value of the change is read-only review roles and no hooks.
     - The pilot `.atl` directory was recreated at 09:52:04 by an unknown process, not by this call.
     - Verifier scratch is still present: `/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/tmp.FkIVwI8LuP`.
  3. C2 map from static research. No code changed.
     - Pace and projection are in `quota-pacing.js`: `paceQuotaWindows` (lines 43 to 59), `quotaBurnRate` (lines 70 to 94), `providerPacingWindows` (lines 157 to 194; computes remaining quota at reset, time to exhaustion, and idle time), and `quotaPressure` tiers (lines 96 to 149).
     - Selection uses `underQuotaPressure` and `distributeAcrossPool` (`project-router.js` lines 207 to 274 and 1041 to 1068).
     - `chooseEffort` uses raw remaining quota at or below 25 percent, not projected burn (`effort-policy.js` lines 57 to 73).
     - For holds, `task-admission`'s `admit` (lines 69 to 103) is called only from project routing's `assessCost` (`project-router.js` lines 821 to 845).
     - Negotiated scoring passes `occupancyTaskId` instead of the admission `taskId`, which disables holds (`routing-input-cache.js` lines 407 to 420).
     - The official team route bypasses quota routing (`routing-input-cache.js` lines 274 to 278 and 459 to 476; `project-router.js` lines 80 to 111).
     - `team exec` validates effort; it does not lower it (`team-exec.js` lines 227 to 246 and 380 to 450).
     - Proposal, not implemented and pending Sam's yes:
       1. Call `providerPacingWindows` in `collectLaunchEvidence` (`launch-decision.js` lines 255 to 271).
       2. In `decideLaunch`, defer non-priority work before redirecting it.
       3. For priority work, extend `chooseEffort` with pace, then try a lighter same-generation model, then another provider.
       4. Before allowing a writer, check the quota of an independent reviewer with `admit`.
       5. Keep official seats fixed and defer instead of substituting; route legacy exec through the same guard.

- L35 (2026-11-27): Claude quota stop; Codex defects and C2 specification remain pending.
  1. **Stop:** Claude weekly quota reached 1% and resets November 29. Under Sam's rule, all work that spends Claude quota stops here.
  2. **Sam's decision:** Do not implement C2 yet. Fix the two defects left by `e0b73d23e` first and write the C2 specification. C2 changes `decideLaunch` and requires an independent Claude verifier, so implementation waits for the November 29 quota renewal and verifier availability.
  3. **Pending task 1 — Codex defects (not started).** Codex writes the fixes, with failing regression tests first (RED).
     - Governed `verify-provider` launches report `argv-disallowed`: `--ignore-user-config` is missing from the argv allowlist checked at `codex-provider-evidence.js:242`. Recognize the governed argv without broadening the allowlist beyond what it needs. Test that genuinely disallowed argv is still rejected.
     - Lowercase `reviewer` still receives `--approve-for-me`. Reuse role normalization from `role-registry.js`. Cover Reviewer and Security Reviewer, and verify that Builder remains on the write path.
     - Check whether two related observations are defects: broken-trust refusal is tested only for roleless launches, and `run-supervisor` role runs now receive governed argv.
     - Run focused tests only. The independent recheck is pending for November 29, alongside C2.
  4. **Pending task 2 — C2 specification (not started; documentation only).** Corrected citations: `collectLaunchEvidence` starts at `launch-decision.js:191`; `providerPacingWindows` starts at `quota-pacing.js:157`. Carry forward all five L34 proposals:
     1. Call `providerPacingWindows` from `collectLaunchEvidence`.
     2. In `decideLaunch`, defer eligible non-priority new work before rerouting it. Reuse `WAIT_FOR_AVAILABLE_PROVIDER` and its retry time, not a new defer state. Never defer a reviewer of work already written, a handover, or a continuation. Provide an explicit way to force a launch and record its use.
     3. For priority work, make `chooseEffort` pacing-aware, then try a lighter model in the same generation, then another provider. There is no priority field today. The spec must present two or three options for Sam to decide; none is selected.
     4. Before allowing a writer to start, use `admit` to check quota for an independent reviewer.
     5. Keep official seats fixed: defer eligible work rather than substituting the seat, and apply the same guard to legacy exec.
     - **Separate reservation task:** Negotiated routing passes `occupancyTaskId` instead of the admission `taskId` (`routing-input-cache.js:407–420`). Track this separately from C2 pacing.
     - **Planned risk and verification:** Risk item 3: `decideLaunch` changes the shared launch-decision contract's observable behavior. The spec gets structural review only. For implementation, plan focused RED/GREEN coverage of the existing wait and retry time, exemptions, recorded force launch, degradation order, independent reviewer quota, and official and legacy routing; then run the applicable suite and obtain the independent Claude verification after renewal.
  5. **Measured result:** `--ignore-user-config` did not reduce the Codex child context. The global `AGENTS.md` in Codex home still accounts for about 59% of model-facing bytes in the recorded breakdown. The CLI options reviewed offered no way to skip it. Any change to that global configuration is Sam's decision.
  6. **Pending verifier scratch:** `/var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/tmp.FkIVwI8LuP`.
  7. **Reporting rule:** Lead with what failed or was not met. The `e0b73d23e` report led with approval even though the measured token reduction did not materialize and defects remained open.

- L36 (2026-11-27): Resumed in the governed-first-run worktree without invoking Claude.
  1. Reproduced the two Codex regressions. Six assertions failed on the baseline; all 11 targeted assertions passed after the corrections. The evidence preflight now checks the trust override against the same isolation setting as the launch and accepts only the emitted read-only sandbox shape. Signature, process, and exact rollout checks remain in place.
  2. Local Codex 0.172.0 accepts `--ignore-user-config` on `exec`, not on `app-server`. Evidence reports `check-unavailable` for isolated config inspection, not `argv-disallowed`; it neither claims equivalent config evidence nor gives provider credit. This was a local parser check, not a model call.
  3. A malformed user config remains a roleless trust refusal. Governed launches intentionally do not read it and writable launches still get the explicit untrusted override. The supervisor passes its launch role to the same adapter, so it inherits the role-based policy; no supervisor-specific change was needed.
  4. Drafted S10; priority source is not selected. C2 and the separate reservations fix were not implemented. The Claude verifier and old verifier scratch remain pending.

- L37 (2026-11-27): Sam approved the provisional Codex team as provisional. Builder `gpt-6.2-sol` medium chosen over Terra because Terminal-Bench 4.1 (2026-11-16, effort max) scores Terra 53.3 against `gpt-6.1-sol` 60.9, and no data exists for any 6.2 model. Reviewer is `gpt-6.1-sol` high so the writer and reviewer differ.
  1. **Not measured:** quota savings. `spawn_agent` honoring the model and effort from the agent files is unverified. Delegation is advisory: nothing forces the parent session to delegate.
  2. **Known gaps:** the Gentle AI block in `~/.codex/AGENTS.md` still carries an older `odd-*` worker table; the Kairo block says it supersedes it, but `gentle-ai sync` regenerates the older one. `test_runner` scratch-only is an instruction, not a sandbox.
  3. **Applied by direct render, not `kairo sync`:** a dry-run of `kairo sync` also planned 36 SDD file creations and other repairs, outside this task. Only the managed block of `~/.codex/AGENTS.md` changed (backup `AGENTS.md.pre-managed-*`).
  4. Measurement task 2b (same small task on Terra, 6.2-sol and luna) is still open. The Claude independent recheck stays pending for November 29.
