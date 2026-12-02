# Stage 03 — 03.0 preparation and 03A governance and fundamental intelligence

Objective: 03.0 prepared stage 03 without new inference (backup, A1 viability, Codex identity, baseline, aptitude-plan dry run, decisions import status, F1, requirements index); 03A (owner plan of 2026-12-01, at most three development launches) delivers launch 1 "Entorno A1" (host isolation, no real writes, isolated activation of admission and authority, offline aptitude-plan, aptitude-run help, evidence of the six A1 points, the 03.0 suite results and the bounded() inventory), then launch 2 (shared authority and substitution) and launch 3 (authorship, independence, evidence and identity). Checkpoint of 03A and stop; 03B is not authorized.
Branch: integration/runtime-stage-03 from 8150cbfd9 (integration/runtime-stage-02 tip); 03A launch 1 starts at 17f8d0e6c; 03A launch 2 (delivered by the retry, ledger launch 3 of 4) starts at 9656c3683; 03A launch 4 (ledger launch 6 of 6, the last of the owner-extended budget, no retry) starts at 95d31f5ca. Delivery: ask-on-risk, local work-unit commits (one per high-risk unit), no push. Test runner: `node --import ./test/helpers/test-isolation-preload.mjs --test FILE` per file, `npm test` for the full suite (run by the orchestrator after each launch).

## Owner decisions

Owner definitive decision of 2026-12-01, section "6. Respuesta definitiva para Claude Code", items 1-7, verbatim (Spanish). Provenance: the owner's user message in Claude session bc19181f-b7be-45b8-9a1f-87f0e94bd2ed (transcript line index 2232, 2026-12-01T15:06:22Z). Its opening line: "Apruebo la dirección general de la Enmienda 1, con las siguientes decisiones y precisiones."

```text
**1. Estrategia C**

Apruebo formalmente la Estrategia C como dirección arquitectónica de Kairo Systems.

Kairo conserva la autoridad de integración, inteligencia, routing, recursos y gobernanza. ECC aporta contenido selectivo sin hooks ni orquestación paralela. Gentle AI conserva la metodología y el ciclo de revisión. Engram conserva memoria y continuidad. PStack aporta calidad estructural y verificación.

AgentShield se contempla bajo demanda, fuera de la ruta de hooks.

Esta aprobación no sustituye las revisiones pendientes ni autoriza indiscriminadamente instalaciones, migraciones o eliminación de componentes.

Registra la decisión con su fecha y procedencia.

**2. Entorno A1**

Selecciono A1 como candidato preferente.

Autorizo comprobar su viabilidad sin inferencia durante 03.0.

HARNESS_HOME debe aislar el estado de Kairo, pero también debes comprobar los efectos sobre configuraciones reales, permisos, procesos, autenticación, identidad del runtime y facturación.

No copies credenciales, no utilices el runtime antiguo como fallback y no desactives guards.

Las ejecuciones reales de revisión requieren autorización posterior.

**3. Independencia y evidencia**

No autorizo una degradación general de las garantías de revisión de seguridad.

Distingue la acreditación de Kairo como sistema operativo de agentes de la revisión independiente de su código.

Determina qué evidencia puede obtenerse realmente de Codex y presenta, si resulta necesario, una alternativa acotada de evidencia para las revisiones del candidato. No etiquetes como confirmed una identidad que no pueda verificarse.

Mantén pendientes las revisiones cuyas condiciones obligatorias no puedan satisfacerse.

Incluye también las dos revisiones independientes pendientes de la auditoría ECC, conservando sus diferentes autores y alcances.

**4. Delegación proporcional**

Sustituyo la política de prohibición absoluta de escritura del orquestador.

El Master podrá resolver directamente tareas sencillas y realizar escrituras acotadas de bajo riesgo cuando la política y el alcance aprobado lo permitan.

Reutiliza el write guard y los mecanismos de autorización existentes. No elimines la protección.

Las operaciones críticas, cambios de seguridad, ampliaciones de permisos y acciones externas mantienen sus garantías específicas.

Toda escritura inline debe registrar autoría y quedar sujeta a los requisitos correspondientes de revisión. El Master nunca puede declarar independiente una revisión de su propio trabajo.

Gentle AI determina cuándo corresponde delegar; Kairo gobierna quién ejecuta y bajo qué condiciones.

**5. SkillEvaluator**

Fuente oficial:

[https://github.com/NVIDIA/SkillEvaluator](https://github.com/NVIDIA/SkillEvaluator)

Documentación:

[https://docs.nvidia.com/skills/skillevaluator/](https://docs.nvidia.com/skills/skillevaluator/)

Licencia Apache 2.0. Evaluación inicial limitada a Tier 1 sin inferencia y Harness Check.

Comandos de referencia:

skillevaluator tier1 ./my-skill --no-llm

skillevaluator harness-check ./my-skill

Fija una versión o commit verificable cuando corresponda evaluar su adopción.

No habilites Tier 2, Tier 3, proveedores de inferencia ni instalación global.

Úsalo como candidato para evaluar skills de Kairo, ECC y PStack, no como otro hook permanente ni como sustituto de Model Intelligence.

**6. Presupuesto y comienzo de 03.0**

Apruebo un máximo de un lanzamiento de desarrollo para 03.0.

Reserva los tres lanzamientos de revisión propuestos, pero no los ejecutes hasta demostrar la viabilidad del entorno A1 y resolver las condiciones de evidencia, independencia y cuota.

No apruebo todavía el presupuesto completo de las entregas posteriores.

Recupera las decisiones mediante el Registry existente, corrige F1, actualiza el respaldo, establece la línea base disponible y prepara el índice trazable de requisitos.

Si la importación de decisiones sigue bloqueada, conserva el guard y reporta el bloqueante. No utilices bypass.

La línea base de 03.0 no debe generar inferencia nueva.

**7. Criterios adicionales**

Performance y Efficiency deben optimizar calidad y consumo observado, no depender exclusivamente de bandas de precio de API.

Conserva MA55 y los demás bloqueantes de seguridad y entrega de la auditoría anterior hasta cerrarlos con evidencia propia.

No declares 03B operativa únicamente por resultados deterministas. La acreditación real pertenece a la etapa 04.

No amplíes el alcance, no abras otra auditoría general, no hagas push, no instales globalmente y no actives configuraciones reales.

Procede únicamente con 03.0 y presenta su checkpoint, resultados y bloqueantes antes de comenzar 03A.
```

- Decision 1 (Estrategia C, 2026-12-01) supersedes odd/tasks/ecc-consolidation-audit.md:39 (L9, "Strategy C is not yet approved; both independent reviews stay pending") on branch docs/ecc-consolidation-audit (tip 8160645f6). That branch is not changed by this document.
- Decision 4 (Delegación proporcional) supersedes the absolute orchestrator write prohibition. In 03.0 the installed write guard stays unchanged; see `## Substitutions`.
- Decision 5 cites `skillevaluator tier1 ./my-skill --no-llm` and `skillevaluator harness-check ./my-skill`. These commands are not verified (verifier precision below): verify them with `--help` at the pinned version before recording them as usable.

### Owner decisions of 2026-12-01 15:43Z (checkpoint of 03.0, section A)

Section "A. Decisiones sobre el checkpoint de 03.0", items 1-7, verbatim (Spanish). Provenance: the user message at line 820 of Claude session transcript 3457b332-28cc-43ad-a584-1fd1f7c86932 (timestamp 2026-12-01T15:43:29.741Z), titled "DECISIONES DEL OWNER Y PLAN DE ACCIÓN — cierre de 03.0 y entrega 03A (2026-12-01)". The pasted content holds a partial earlier copy and then the line "Sam, este bloque reemplaza todo lo anterior: pegale solo esto a la otra sesión."; the text below is quoted from the block after that line.

````text
1. Acepto el checkpoint de 03.0, condicionado a la validación del paso B.
2. D3. requested_echo es evidencia indirecta de la configuración solicitada. Nunca es
   identidad servida confirmada ni acredita por sí sola la aptitud de un modelo.
   Acepto diseñar una política excepcional solo para la revisión independiente del código
   del candidato: proveedor verificado, autoría conocida, contexto independiente, permisos
   de solo lectura, commit exacto y hallazgos con evidencia reproducible. No califica
   modelos. No se extiende a la acreditación operativa de Security Reviewer ni satisface
   requisitos de evidencia confirmada. De las unidades pendientes solo la Unidad 3 no es de
   seguridad: definí el alcance por revisión y presentalo antes de revisar.
3. Revisiones. Reservo un máximo inicial de cuatro lanzamientos: los tres grupos de R1 y
   ECC-B aparte; ECC-A se agrupa con un grupo de Codex. No las ejecutes. Veredictos
   separados por superficie. R1 y R2 se coordinan después de resolver A1, verificar la
   cuota y recibir mi autorización.
4. Probes. No autorizo ninguno. No prepares una campaña de probes de Codex mientras la
   política de evidencia no defina qué vale un pass con identidad sin confirmar.
5. El cambio del write guard pasa a 03D, junto con la delegación proporcional. La decisión
   arquitectónica sigue aprobada.
6. Veredictos. Reutilizá el contrato existente de kairo team verdict: --pending para
   listar y --execution-id para apuntar a un resultado. Verificá que el CLI instalado lo
   soporte. Si hay que modificarlo, va en 03C. No generes veredictos ficticios ni cierres
   artificialmente los pendientes.
7. Continuidad. MANIFEST.txt queda donde está. No modifiques ~/.claude/CLAUDE.md. La
   importación de decisiones sigue bloqueada, sin bypass. Registrá que node_modules depende
   del worktree evidence-standard-team (lockfile idéntico). Registrá MA20: 79 componentes y
   65.243 bytes hoy, 71 al cierre de MA20; distinguí ese presupuesto estático del contexto
   real de las sesiones.
````

- Decision A3 reserves four review launches (the three R1 groups and ECC-B apart; ECC-A grouped with a Codex group); this supersedes the open difference between owner decision 6 of 15:06Z (three) and verifier precision 4 (four) below.
- Decision A5 moves the write guard change to 03D with proportional delegation; the `## Substitutions` row "Absolute prohibition of orchestrator writes" now reads 03D, not 03A, for the guard change.
- Decision A7 is recorded in `## Log` 03A-L2 (node_modules dependency, MA20 static budget). MANIFEST.txt was not moved and ~/.claude/CLAUDE.md was not modified by this launch.

### Verifier precisions (not owner text)

Source: assistant text of Claude session bc19181f-b7be-45b8-9a1f-87f0e94bd2ed, transcript line index 2275 (2026-12-01T15:08:20Z), a verifier pass over the owner's answer. These are verifier precisions, not owner decisions. Owner acceptance: unconfirmed. Precision 4 (4 reserved review launches) differs from owner decision 6 (three reserved review launches); the owner decides.

```text
1. **`HARNESS_HOME` no aísla todo.** Hay 18 módulos que leen el home real directamente. Algunos apuntan a `~/.codex` (`codex-sandbox.js:83`), `~/.claude/projects` (`agent-session-telemetry.js:200`) y `~/Library/LaunchAgents` (`monitor-platform.js:13`). La prueba de viabilidad de A1 tiene que revisar cuáles escriben.
2. **La escritura inline no rige todavía.** El guard instalado la sigue negando. Cambiarlo es tocar un mecanismo de seguridad, así que va en 03A con su revisión, no en 03.0.
3. **Tu regla global dice lo contrario.** El punto 1 de `~/.claude/CLAUDE.md` prohíbe toda escritura del orquestador. Ese archivo es tuyo: si no lo cambiás vos, cada sesión va a seguir aplicando la regla vieja.
4. **Las revisiones de ECC no entran en las 3 reservadas.** La revisión B (texto de Codex) necesita un revisor que no sea Codex, así que no se agrupa con las otras ni depende de la cuota de Codex. Serían 4 reservadas.
5. **"Bajo riesgo" ya está definido.** Conviene usar la lista de alto riesgo de ODD en vez de crear otra clasificación.
```

Proposed addition for the owner's answer (verbatim, same source):

```text
Precisiones adicionales:
- A1: HARNESS_HOME no cubre todo. Hay módulos que usan el home real directamente
  (~/.codex, ~/.claude/projects, ~/Library/LaunchAgents, reglas de Cursor, instalación
  de MCP). La prueba de viabilidad debe listar cuáles escriben fuera del home aislado.
- Escritura inline del orquestador: registrá la decisión ahora. El cambio del write guard
  es un cambio de seguridad y va en 03A, con revisión independiente. Durante 03.0 rige el
  guard actual. "Bajo riesgo" se define con la lista de alto riesgo de ODD.
- Revisiones de ECC: la revisión A (análisis de Claude) necesita un revisor de otro
  proveedor. La revisión B (texto de Codex) necesita un revisor que no sea Codex y no
  depende de la cuota de Codex. Reservá 4 lanzamientos de revisión, no 3.
- SkillEvaluator: no des por buenos los comandos citados. Verificá los comandos exactos
  con --help en la versión fijada antes de registrarlos.
- Si el hook niega crear la rama y el worktree de la etapa 03, reportalo. No uses bypass.
```

## Requirements index

Sources: the stage 03 plan (Claude session bc19181f, transcript line index 2150, "Etapa 03 — Official Team, Model Intelligence & Engineering Efficiency"; cited "Plan §n"), Amendment 1 (same session, line index 2228; cited "Am. §n"), odd/tasks/runtime-stage-02.md "## Requirements for stage 03" (lines 77-174), and docs/audits/ecc-gentle-kairo-capability-matrix.md sections 9.1 (14 capabilities) and 9.4 (9 requirements) on branch docs/ecc-consolidation-audit at 8160645f6. Delivery follows Am. §3 (03.0 preparation; 03A governance and fundamental intelligence; 03B functional official team; 03C resources; 03D context; 03E ecosystem; 03F integrated validation; 04 operational MVP) and the Am. §7 budget lines; a delivery marked "(mapped)" is not named for that item by its source and is this document's assignment, open to the owner. Status: open (not started), decided (owner decision recorded, not implemented), done-03.0 (closed in this stage with evidence in `## Log`), partial, blocked, kept (exists, keep).

### Stage 03 plan, section 3 inventory (Plan §3)

| ID | Source | Title | Delivery | Status |
| --- | --- | --- | --- | --- |
| PL-01 | Plan §3 "Decision Registry y CLI" | Import docs/decisions and load the stage 02 decisions (L6 1-4, L14, L15) | 03.0 | blocked (T5) |
| PL-02 | Plan §3 "Decision Guard" | Move the decision guard rule into the core to cover Codex (register.ts:650-662) | 03D | open |
| PL-03 | Plan §3 "Context Compiler" | Integrate context-compiler.js; coverage unverified | 03D | open |
| PL-04 | Plan §3 "Context hydrate" | Integrate context-hydrate.js; coverage unverified | 03D | open |
| PL-05 | Plan §3 "Context Gateway" | Implement only what compiler and hydrate do not cover | 03D | open |
| PL-06 | Plan §3 "Presupuesto de contexto (MA20)" | Keep the MA20 context budget (tests keep passing) | 03D | kept |
| PL-07 | Plan §3 "Diagnóstico de contexto (MA21)" | Reuse kairo doctor context diagnosis | 03D (mapped) | open |
| PL-08 | Plan §3 "Reducción de arranque (MA15)"; Am. §5 | MA15 stays a non-blocking experimental objective | 03D | kept |
| PL-09 | Plan §3 "Puente de probes" | Accredit the two-stage probe bridge; fix the help of src/cli.js:120 | 03A (help, Am. §7) | partial (help fixed in 03A launch 1, T9, e8afdee54; accreditation open) |
| PL-10 | Plan §3 "Identidad servida Claude" | Accredit the client-reported Claude identity with a real probe | 03A model; real run 04 (mapped) | open |
| PL-11 | Plan §3 "Identidad servida Codex" | Implement or define alternative evidence for the Codex served identity | 03A (D3) | partial (03A-L10 unit 4: describeCodexPass and evidencePolicy define the treatment; requested_echo only, never a confirmed served identity; no probe run; 03A-L11 unit 4: the policy statement is reachable per role; the Codex requested_echo ceiling is stated, still never a confirmed served identity) |
| PL-12 | Plan §3 "Probes por rol" | Implement only the probes the evidence policy requires | 03B | open |
| PL-13 | Plan §3 "Generaciones" | Fix findings M1 and M2 of generation-competitiveness.js | 03A | done (deterministic, 4b9d72de7; M1 and M2 are the route-matrix findings of runtime-stage-02-matrix.md; 03A-L8 D) |
| PL-14 | Plan §3 "Aptitud estratégica, operativa y de revisión"; Am. §3, §4 | Strategic, operational and review aptitude criteria | 03A | open |
| PL-15 | Plan §3 "Equipo oficial (9 asientos)" | Accredit the official team; close the T16 gaps | 03B | open |
| PL-16 | Plan §3 "Aprobación oficial" | Migrate the fixed 8-model approval list to a policy | 03A | partial (policy recorded and read by the evaluator, 185b44b43, cf1c78371; the listed alternatives stay in the scope: 03A-L8 pending 5) |
| PL-17 | Plan §3 "Router de proyecto" | Project router and official approval read one authority | 03A | partial (one shared module, cf1c78371; corrected in 03A-L10, interpretation open: 03A-L8 pending 1 and 2) |
| PL-18 | Plan §3 "Confianza en asiento aprobado" | Re-evaluate the approved seat (project-router.js:762-766) | 03A | partial (seats approved with recorded qualification are re-scored; other seats report the verdict: cf1c78371, 03A-L8 pending 2) |
| PL-19 | Plan §3 "Regla de reaprobación F5" | Replace F5 with the four L15 rules (project-router.js:1057-1091) | 03A | partial (997fbe0de; corrected in 03A-L10, rule 4 retries are data only: 03A-L8 pending 4) |
| PL-20 | Plan §3 "Independencia" | Authors per change and per model, not per team | 03A | partial (03A-L10 units 1 and 3: authors per execution with requested, reported and served ids; independence against every effective author; the project router and register.ts do not read it yet; 03A-L11 unit 1 and 2: the effective authors reach the router and the independence is decided on them; the official-team route and register.ts do not read them) |
| PL-21 | Plan §3 "Riesgo implícito del rol" | Implicit role risk in the role registry; caller cannot lower it | 03A | partial (03A-L10 unit 2: registry field, decision and admission gate; project-router.js does not pass the role yet; 03A-L11 unit 2: the router passes the role and the implicit risk closes the review route on an incomplete authorship) |
| PL-22 | Plan §3 "Ledger de lanzamientos" | Launch ledger as the authorship source | 03A | partial (03A-L10 unit 1: provider, requested model, effort, execution, reported and confirmed served model from the ledger; trace-only rows carry the requested model only; 03A-L11 unit 1: the ledger authorship reaches the route record; a ledger writer for observedSource still does not exist) |
| PL-23 | Plan §3 "Células dinámicas" | Per-task cell composition | 03B | open |
| PL-24 | Plan §3 "Roles bajo demanda" | Fix coverage of the 5 unknown_role roles | 03B | open |
| PL-25 | Plan §3 "Reserva de capacidad" | Capacity reservation (holds) for reviewers | 03B | open |
| PL-26 | Plan §3 "Histéresis" | Hysteresis also under capacity rotation | 03C | open |
| PL-27 | Plan §3 "Modelo y esfuerzo conjuntos" | Joint model and effort selection | 03C | open |
| PL-28 | Plan §3 "Consumo por proyecto y tarea aceptada" | Consumption per project and accepted task (depends on verdict flow) | 03C | open |
| PL-29 | Plan §3 "Autoridad de lanzamiento"; Am. §3 (04) | Accredit and activate the launch authority in a controlled way | 04 | open |
| PL-30 | Plan §3 "Paridad de hosts (4 direcciones)"; Am. §3, §7 | Accredit the four host directions with real runs | 04 | open |
| PL-31 | Plan §3 "Instalación y rollback" | Accredit runtime status, install and rollback | 03F | open |
| PL-32 | Plan §3 "Varios proyectos gestionados" | Several managed projects (managed-runtime.js:271) | 03F | open |
| PL-33 | Plan §3 "PStack" | Selective PStack integration pinned to a commit | 03E | open |
| PL-34 | Plan §3 "ECC"; Am. §1 | ECC is Everything Claude Code; adoption follows Strategy C | 03E | decided (owner 1) |
| PL-35 | Plan §3 "SkillEvaluator, AgentShield"; Am. §1, §6 | Evaluate before adopting; AgentShield on demand outside hooks; SkillEvaluator Tier 1 only | 03E | open |
| PL-36 | Plan §3 "Gentle AI, ODD, RDD, Engram" | Integrate without duplicating | 03E (mapped) | open |
| PL-37 | Plan §3 "Aislamiento de la suite"; Am. §3 | F1: no deterministic suite starts a real provider CLI | 03.0 | done-03.0 (T6) |

### Amendment 1 additions (Am.)

| ID | Source | Title | Delivery | Status |
| --- | --- | --- | --- | --- |
| AM-01 | Am. §1 | Contrast violations V1-V6 with what stage 02 already fixed | 03A (mapped) | open |
| AM-02 | Am. §1; Plan §5 D10 | D10: the 2026-11-30 decision governs; no models or generations written in code | 03A | decided; lineage families read from the id (4b9d72de7); billing family list and data files left (03A-L8 pending 7) |
| AM-03 | Am. §2 | Review points R1 (stage 01-02 pending, in 03.0 when Codex quota returns), R2 (03A diff), R3 (03B-03E diffs) | 03.0 / 03A / 03F | open (R1 not run) |
| AM-04 | Am. §2; owner 2 | A1 environment viability without inference | 03.0 / 03A launch 1 | partial (T1; 03A launch 1 T11-T13, 03A-L5) |
| AM-05 | Am. §3, §4 | Five-identity model (requested, authorized, dispatched, client-reported, served) | 03A | partial (03A-L10 unit 5: launchIdentities and identitiesFromEffectiveLaunch; no confirming served source exists for Codex; 03A-L11 unit 1 and 6: requested, reported and served stay separate to the route record; authorized and dispatched are not author facts and are not carried there) |
| AM-06 | Am. §4 | Aptitude dimensions extend the existing per-role weights; no new evaluators | 03A | open |
| AM-07 | Am. §4 | Master Orchestrator recommended by the active host, apart from the official team (MA56, G3) | 03B | open |
| AM-08 | Am. §4 | Performance and Efficiency: apply the price band on every route | 03B | open |
| AM-09 | Am. §4 | Two persistent responsibilities per physical model (modelRoleCap: 2) | 03B | kept |
| AM-10 | Am. §4 | All current and future families by discovery, no lists in code | 03A (mapped) | open |
| AM-11 | Am. §4 | Reusable global official team; team use default\|project without redundant analysis | 03B | open |
| AM-12 | Am. §4 | Learning from confirmed operational outcomes (173 pending verdicts) | 03C | open |
| AM-13 | Am. §4 | Evidence proportional to responsibility, risk and effects; no probes for the 28 roles | 03A (D1) / 03B | partial (03A-L10 unit 4: evidencePolicy defined and tested, consumed by no caller yet; no probe run; 03A-L11 units 4 and 5: reached through the seat policy and the offline plan coverage as information; no operational consumer, no probe run) |
| AM-14 | Am. §5; owner 4 | Proportional delegation; write guard change with independent review | 03A (guard) / 03D | decided |
| AM-15 | Am. §5 | 03D acceptance against a comparable baseline measured at the start of 03.0 | 03.0 baseline / 03D | partial (T3) |
| AM-16 | Am. §6 | Engineering cycle per unit from 03A: prevent, check, demonstrate, question, review, learn | 03A-03F | open |
| AM-17 | Am. §6 | 03E acceptance: observable effect and a negative check per adopted capability | 03E | open |
| AM-18 | Am. §7 | Real accreditation: 4 runs, one per direction | 04 | open |

### Stage 02 requirements for stage 03 (odd/tasks/runtime-stage-02.md)

| ID | Source | Title | Delivery | Status |
| --- | --- | --- | --- | --- |
| ST-13 | runtime-stage-02.md:89 | PStack strategy is a cross-cutting capability | 03E | open |
| ST-14 | runtime-stage-02.md:92 | Kairo engineering cycle 01-07 with continuous feedback | 03A-03F (mapped) | open |
| ST-15 | runtime-stage-02.md:103 | Testing strategy: prevent, check, demonstrate, question, review | 03E | open |
| ST-16 | runtime-stage-02.md:112 | Capabilities to consider (Trust Pyramid, root causes, proportional TDD, verification skills, consumption per accepted task) | 03E | open |
| ST-17 | runtime-stage-02.md:119 | Benefit every role without a parallel team | 03E | open |
| ST-18 | runtime-stage-02.md:123 | Reuse what exists before adopting; no parallel framework, no full PStack | all | open |
| ST-19 | runtime-stage-02.md:134 | PStack single source pinned to a commit, MIT provenance; no unofficial ports | 03E | open |
| ST-20 | runtime-stage-02.md:139 | PStack initial classification; uninspected skills evaluated in stage 03 | 03E | open |
| ST-21 | runtime-stage-02.md:152 | Adopted capabilities adapted to Claude Code and Codex CLI under Kairo | 03E | open |
| ST-22 | runtime-stage-02.md:156 | Kairo computes the Codex capacity to preserve, reusing launch-authority reservations | 03B / 03C (mapped) | open |
| ST-23 | runtime-stage-02.md:166 | Per-role accreditation of authority roles with confirmed evidence | 03B / 04 (mapped) | open |
| ST-24 | runtime-stage-02.md:167 | Per-role accreditation of approved seats; insufficient evidence blocks real operation | 03A | partial (a recorded-qualified seat that loses qualification is substituted or blocked; the other seats report seatQualification; confirmed-evidence accreditation stays with 03B) |
| ST-25 | runtime-stage-02.md:168 | Hysteresis: a provider with no capacity is never a destination | 03C | open |
| ST-26 | runtime-stage-02.md:169 | Efficiency: the launch ledger records no session or directory | 03C (mapped) | open |
| ST-27 | runtime-stage-02.md:170 | Authorized set is a dynamic eligibility policy (L6-Q2, L15 item 1) | 03A | decided |
| ST-28 | runtime-stage-02.md:171 | Four substitution and reapproval rules (L15 item 2) | 03A | decided; implemented (997fbe0de, cf1c78371, 185b44b43) |
| ST-29 | runtime-stage-02.md:172 | Shared authority for router and official approval; fix F5 (L15 item 4) | 03A | decided; implemented (cf1c78371, 997fbe0de) |
| ST-30 | runtime-stage-02.md:173 | Continuous evaluation policy and budget for owner approval (L15 item 5) | 03B (D4) | open |
| ST-31 | runtime-stage-02.md:174 | A CLI version bump updates default-preset.manifest.json in the same commit | 03F (mapped) | open |

### ECC capability matrix, section 9.1 (14 capabilities)

| ID | Source | Title | Delivery | Status |
| --- | --- | --- | --- | --- |
| CAP-01 | matrix 9.1 row 1 | Dynamic model discovery (catalog adapters, Codex model/list reader) | 03A (mapped) | open |
| CAP-02 | matrix 9.1 row 2 | Lifecycle, generations and substitution (P0; V1-V3) | 03A | partial (substitution rules, M1, M2, lineage families in 03A launch 2; V1-V3 activation is not part of it) |
| CAP-03 | matrix 9.1 row 3 | Joint model and effort selection; per-effort evidence | 03C | open |
| CAP-04 | matrix 9.1 row 4 | Task and responsibility aptitude | 03A | open |
| CAP-05 | matrix 9.1 row 5 | Dynamic team composition | 03B | open |
| CAP-06 | matrix 9.1 row 6 | Performance versus Efficiency (price band on every route path) | 03B | open |
| CAP-07 | matrix 9.1 row 7 | Recommended Master selection (MA56, G3) | 03B | open |
| CAP-08 | matrix 9.1 row 8 | Subscription quota adaptation (P0; V4, MA57) | 03C (mapped) | open |
| CAP-09 | matrix 9.1 row 9 | Total consumption per accepted task (close the verdict loop) | 03C | open |
| CAP-10 | matrix 9.1 row 10 | Initial and accumulated context; ECC content with measured cost | 03D / 03E | open |
| CAP-11 | matrix 9.1 row 11 | Proportional delegation | 03A (guard) / 03D | decided (owner 4) |
| CAP-12 | matrix 9.1 row 12 | Outcome-based learning | 03C | open |
| CAP-13 | matrix 9.1 row 13 | Provider independence (V5, V6; MA55) | 03A; activation 04 | open |
| CAP-14 | matrix 9.1 row 14 | Host parity | 03F / 04 | open |

### ECC capability matrix, section 9.4 (9 requirements)

| ID | Source | Title | Delivery | Status |
| --- | --- | --- | --- | --- |
| REQ-01 | matrix 9.4 item 1 | One generation and lifecycle filter on every route path | 03A | open |
| REQ-02 | matrix 9.4 item 2 | Distribution excludes superseded models and utility-0 configurations | 03A | open |
| REQ-03 | matrix 9.4 item 3 | Missing evidence does not disqualify a successor by itself | 03A | open |
| REQ-04 | matrix 9.4 item 4 | Selector uses the pacing quota observations with source and time | 03C (mapped) | open |
| REQ-05 | matrix 9.4 item 5 | Admission active before a review counts as independent; writer provider excluded; analysis and text reviews admitted separately | 03A; activation 04 | open |
| REQ-06 | matrix 9.4 item 6 | Role-class price band on every route path | 03B | open |
| REQ-07 | matrix 9.4 item 7 | Every launch leaves a trace with model, lifecycle and selection reason | 03A (mapped) | open |
| REQ-08 | matrix 9.4 item 8 | ECC enters as content only: no hooks, per-file license, measured context cost | 03E | open |
| REQ-09 | matrix 9.4 item 9 | Section 9.2 open items (MA52-MA58, G1-G5, release blockers) stay open until closed by own evidence | all | open |

## Substitutions

| Earlier | Later | Status |
| --- | --- | --- |
| odd/tasks/evidence-standard-team.md:38 (S24: a superseded version stays eligible while accessible and supported) | D10: owner decision of 2026-11-30 (odd/tasks/runtime-stage-02.md:39, "Mantén los modelos superseded fuera de la selección ordinaria."), resolved in Am. §1 | Decided; ordinary selection keeps a superseded row only as justified_legacy, and lineage families come from the id (stage 02 S3 slice 10; 03A launch 2, 4b9d72de7) |
| odd/tasks/ecc-consolidation-audit.md:39 L9 on docs/ecc-consolidation-audit ("Strategy C is not yet approved") | Owner decision 1, Estrategia C, 2026-12-01 | Decided; the audit branch is not edited |
| Absolute prohibition of orchestrator writes (owner global rule; installed write guard) | Owner decision 4, Delegación proporcional, 2026-12-01 | Decided. The installed write guard stays unchanged during 03.0; the guard change is a security change and goes to 03A with independent review (verifier precision 2, owner acceptance unconfirmed); superseded by owner decision A5 of 15:43Z: the write guard change goes to 03D with proportional delegation |
| official-team-readiness.md:221 point 4 (approval identifies models) | D-OD1 and L15: the authorized set is a policy (Plan §4) | Decided; implemented as a recorded policy plus policy-based evaluation (185b44b43, cf1c78371); the listed alternatives remain in the scope (03A-L8 pending 5) |
| Rule F5 | Four substitution rules of L15 (Plan §4) | Decided; implemented in 03A launch 2 (997fbe0de). The F5 pins that encoded "a lasting loss always asks reapproval" now use an alternative outside the policy; the four rules are tested in test/stage03a-substitution-rules.test.js |
| MA15 as a 50% goal | M35: non-blocking objective (Plan §4) | Task line outdated; kept non-blocking |

## Specs

Quotes from L1 (the 03.0 action plan, verbatim, Spanish).

- S1. Paso 1: "Rama integration/runtime-stage-03 desde 8150cbfd9, en ~/Desktop/agentic-harness-worktrees/runtime-stage-03." "Si el hook lo niega, reportalo y esperá."
- S2. Paso 2a: "Rehacé el bundle con 8150cbfd9 y verificá la restauración en un directorio scratch."
- S3. Paso 2b: "Viabilidad de A1. Demostrá con evidencia, sin lanzar modelos:" the seven points of L1 (own runtime version; no change of real Kairo state; modules that use the real home and those that write outside the isolated home; provider auth without copying credentials; own admission, billing and authorization; reviewer limited to the authorized scope; no fallback to the installed runtime).
- S4. Paso 2c: "Identidad de Codex: qué evidencia del modelo servido expone realmente su transporte."
- S5. Paso 2d: "Línea base con datos existentes: presupuesto MA20, tiempo de la suite, lanzamientos de la etapa 02, veredictos pendientes y matriz de rutas."
- S6. Paso 2e: "Dry run de kairo intelligence aptitude-plan sobre una copia aislada, para proponer una evaluación mínima. No ejecutes aptitude-run."
- S7. Paso 2f: "Estado de la importación de docs/decisions. Si el guard la bloquea, conservá el guard y reportá el bloqueante."
- S8. Paso 3: "odd/tasks/runtime-stage-03.md: decisiones del owner textuales y con fecha (Estrategia C, entorno A1, evidencia, delegación proporcional, SkillEvaluator, presupuesto), índice trazable de requisitos, sustituciones, tareas y Log." "Fuentes del índice: las del plan de la etapa 03 más las secciones 9.1 y 9.4 de docs/audits/ecc-gentle-kairo-capability-matrix.md (rama docs/ecc-consolidation-audit)."
- S9. Paso 3: "Corrección de F1, con test primero: ninguna suite determinista inicia el CLI real de opencode."
- S10. Paso 3: "Importación de decisiones al Registry, solo si el guard lo permite."
- S11. Paso 4: "Tests focalizados de F1 y después la suite completa una vez." "Compará contra el conjunto conocido: 9 fallos de base y 2 de timing." "Registrá el tiempo nuevo de la suite frente a los 21.7 minutos anteriores."
- S12. Paso 5: "Un commit para F1 y otro para el documento. Conventional Commits, sin atribución." "Actualizá el espejo de Engram del documento."
- S13. Paso 6: "Presentá, antes de 03A:" the checkpoint items of L1. "No empieces 03A."
- Scope (L1): "Un lanzamiento de desarrollo como máximo. Cero revisiones, cero probes, cero inferencia fuera de ese lanzamiento. Sin push, instalación global, activación de guards ni bypass."

Quotes from 03A-L1 (the owner's section C of 15:43Z and plan v2 of 17:09Z, verbatim, Spanish). 03A launch 1 specs:

- S14. Section C, launch 1: "Incorporá al documento los resultados de la suite de 03.0."
- S15. Section C, launch 1: "Ayuda desactualizada de aptitude-run (src/cli.js:120)."
- S16. Section C, launch 1: "Modo offline de aptitude-plan: reutiliza la caché copiada, sin refrescos de red ni llamadas a proveedores. El plan debe cubrir ambos proveedores, los nueve asientos, los roles bajo demanda, el Master y la evidencia exigida por riesgo."
- S17. Section C, launch 1: "Aislamiento de hooks y configuraciones del host. Evaluá --setting-sources como parte de la solución, no como garantía suficiente."
- S18. Section C, launch 1: "Ninguna escritura en configuraciones reales: ~/.codex/config.toml (trust_level) ni ~/Library/LaunchAgents."
- S19. Section C, launch 1: "Comando de activación de admisión y autoridad, solo para el home aislado. Reutiliza los mecanismos existentes, valida el alcance y falla cerrado. No es un bypass y no puede activar configuraciones reales."
- S20. Section C, launch 1: "Demostrá con evidencia: identidad del runtime candidato y ausencia de fallback; aislamiento de hooks y configuraciones; ausencia de escrituras reales; autenticación sin traslado de credenciales; admisión y autoridad efectivamente conectadas; restricciones de permisos, facturación e independencia."
- S21. Plan v2, Paso 5: "Inventario de cada llamada a `bounded()` con `path:line`, su categoría según la política del owner y qué hace hoy ante un timeout (permite, niega o degrada). Incluí los cinco puntos "sin establecer"." "Declaración explícita: qué garantías necesita A1 para una revisión real y si alguna depende de una rama que hoy permite ante timeout." "Si corregir el fail-open es indispensable para garantizar A1, presentá el alcance mínimo de la corrección en el checkpoint antes de ampliar la implementación. No lo corrijas dentro de L1 sin autorización del owner."
- S22. Plan v2, Paso 4: "Documento: el resultado de B, el bloqueante de seguridad, la deuda estructural y este plan entran en `odd/tasks/runtime-stage-03.md` dentro del lanzamiento 1 de 03A. Sin lanzamiento adicional." Plan v2, header: "No consumas un lanzamiento para actualizar ese archivo: el registro entra en L1 de 03A." Plan v2, "Bloqueante de seguridad y deuda estructural": "Registro, con el siguiente ID libre de la serie de hallazgos del documento".
- S23. Section C, launch 2: "El router de proyecto y la aprobación oficial leen una sola autoridad."
- S24. Section C, launch 2: "El scorer reevalúa los asientos aprobados."
- S25. Section C, launch 2: "Las cuatro reglas de sustitución reemplazan el bloqueo F5." Stage 02 L15: "Alternativa elegible dentro de la política: sustitución automática y registrada." "Alternativa fuera de la política: propuesta de cambio material y reaprobación." "Ninguna alternativa elegible: bloquear la responsabilidad afectada y explicar la causa. No solicitar reaprobación si no existe una modificación concreta que resuelva el problema." "Acceso desconocido: actualizar evidencia mediante mecanismos existentes y reintentos limitados."
- S26. Section C, launch 2: "La aprobación oficial registra una política; la huella de composición queda como historia."
- S27. Section C, launch 2: "Generaciones según la decisión del 2026-11-30, sin modelos escritos en el código."
- S28. Section C, launch 2: "Correcciones M1 y M2."
- S29. Section C, launch 3: "Autoría por cambio: proveedor, modelo, esfuerzo y ejecución, desde el ledger. Un modelo solicitado no se registra como servido."
- S30. Section C, launch 3: "Riesgo implícito del rol declarado en el registro de roles. El llamador no puede bajarlo. Con ese riesgo, no_recorded_author no se acepta."
- S31. Section C, launch 3: "Independencia según los autores efectivos del cambio." "La composición comprueba la disponibilidad de revisores antes de repartir escrituras críticas."
- S32. Section C, launch 3: "Política de evidencia por responsabilidad, riesgo y efectos. Debe definir el tratamiento de un pass de Codex con identidad sin confirmar, distinguiendo procedencia, comportamiento observado, identidad y aptitud atribuible al modelo."
- S33. Section C, launch 3: "Cinco identidades separadas: solicitada, autorizada, despachada, reportada y servida."
- S34. Owner instruction of launch 3: "La ausencia o pérdida de registros de autoría debe producir una respuesta cerrada cuando la política de riesgo lo exija."
- Scope (03A-L1, section C rules and E): "Un writer por lanzamiento, test primero y documentación en el mismo lanzamiento." "Commit propio para cada unidad de alto riesgo. Conventional Commits, sin atribución." "Lo que no entre se registra como pendiente. No sacrifiques calidad, cobertura ni seguridad por el presupuesto." "Sin push, instalación global, activación de configuraciones reales, desactivación de guards, bypass, traslado de credenciales, probes, revisiones ni inferencia fuera de los tres lanzamientos. Kairo selecciona modelos y esfuerzos. Sin otra auditoría y sin ampliar el alcance de 03A."
- Assignment note (03A-L1, not owner text): M1 and M2 belong to launch 2; the aptitude-run help belongs to launch 1.

## Tasks

| ID | Specs | Route | Status | Evidence |
| --- | --- | --- | --- | --- |
| T0 | S2 | delegated (this launch, team-builder, claude-sonnet-5-5); the inline attempt was denied by the orchestrator write guard | done | L3 Task A: ~/kairo-backups/2026-12-01/harness-stage02-8150cbfd9.bundle, verify ok, restore HEAD 8150cbfd9, fsck exit 0 |
| T1 | S3 | inline orchestrator (read-only, no inference) | partial | L2 2b: A1 partially viable; three points not demonstrated |
| T2 | S4 | inline orchestrator (read-only, no inference) | done | L2 2c: no served-model field; bounded alternative "requested_echo", never "confirmed" |
| T3 | S5 | inline orchestrator (read-only, no inference) | done (available data only) | L2 2d |
| T4 | S6 | delegated (this launch, team-builder, claude-sonnet-5-5) | done (dry run; aptitude-run not run) | L3 Task B and the minimal evaluation proposal |
| T5 | S7, S10 | inline orchestrator | blocked (guard kept) | L2 2f |
| T6 | S9, S11 (focused part) | delegated (this launch, team-builder, claude-sonnet-5-5) | done (RED then GREEN, focused files) | L3 Task C. Commit: the commit immediately before this document's commit. Full-suite result: pending, recorded by the parent in the checkpoint and the Engram mirror |
| T7 | S8, S12 | delegated (this launch, team-builder, claude-sonnet-5-5) | done (document); commit and Engram mirror by the parent | this document |
| T8 | S14, S22 | delegated (03A launch 1, single writer) | done | 03A-L2 (suite results, B focused check, node_modules, MA20), 03A-L3 (MA59, MA60), 03A-L1 (owner texts); document commit: the commit after 909b99d5d |
| T9 | S15 | delegated (03A launch 1, single writer) | done (RED then GREEN) | e8afdee54; 03A-L5 C |
| T10 | S16 | delegated (03A launch 1, single writer) | done (RED then GREEN); real-data coverage with Claude candidates pending | e8afdee54; 03A-L5 D |
| T11 | S17, S18 | delegated (03A launch 1, single writer) | partial: built and tested deterministically; the effect of the Claude flags on a real Claude CLI is pending a real launch | 42e03138b; 03A-L5 E |
| T12 | S19 | delegated (03A launch 1, single writer) | done (RED then GREEN); applying needs the owner's interactive terminal | 909b99d5d; 03A-L5 F |
| T13 | S20 | delegated (03A launch 1, single writer) | partial: five points shown by tests and isolated-home commands; hook isolation effect on a real CLI pending | 03A-L5 G |
| T14 | S21 | delegated (03A launch 1, single writer) | done (read-only inventory; register.ts not touched; fail-open not fixed) | 03A-L4 |
| T15 | S23, S24 | delegated (ledger launch 3 of 4, the retry of launch 2, single writer, team-builder claude-sonnet-5-5) | partial (RED then GREEN; the shared module is the one authority both read; corrected in 03A-L10: the cell said done while 03A-L8 pending 1 (interpretation of "una sola autoridad") and pending 2 (S24 only for seats approved with recorded qualification) are open) | cf1c78371; 03A-L8 A |
| T16 | S25 | delegated (ledger launch 3 of 4, single writer, as T15) | partial (RED then GREEN; corrected in 03A-L10: the cell said done while 03A-L8 pending 4 is open, rule 4 bounded retries are data only and no persisted attempt counter exists) | 997fbe0de; 03A-L8 B |
| T17 | S26 | delegated (ledger launch 3 of 4, single writer, as T15) | done (RED then GREEN on the previous code; additive persisted format, a pre-change file loads) | 185b44b43; 03A-L8 C |
| T18 | S27, S28 | delegated (ledger launch 3 of 4, single writer, as T15) | done (RED then GREEN); M1 explained, not a gate leak (03A-L8 D) | 4b9d72de7; 03A-L8 D |
| T19 | S29 | delegated (03A launch 3, single writer, team-builder claude-sonnet-5-5) | partial (RED then GREEN; authorship per execution from the ledger; a trace-only row carries the requested model only; register.ts and project-router.js not touched) | a7a058448; 03A-L10 unit 1; wired into the route path in 03A launch 4: T26 |
| T20 | S30 | delegated (03A launch 3, as T19) | partial (RED then GREEN; registry field, decision and admission gate; project-router.js does not pass the role to reviewIndependenceDecision: outside the surfaces) | d694c7994; 03A-L10 unit 2; wired into the route path in 03A launch 4: T27 |
| T21 | S31 | delegated (03A launch 3, as T19) | partial (RED then GREEN; independence against every effective author and checkReviewerAvailability as a pure check; not wired into the composition in project-router.js: outside the surfaces) | 12e668aa5; 03A-L10 unit 3; wired into the route path in 03A launch 4: T28 |
| T22 | S32 | delegated (03A launch 3, as T19) | partial (RED then GREEN; policy defined and tested, consumed by no caller yet; no probe run) | c9bf6936e; 03A-L10 unit 4; wired into the route path in 03A launch 4: T29 |
| T23 | S33 | delegated (03A launch 3, as T19) | partial (RED then GREEN; the five identities as a pure model; no confirming served source exists for Codex) | 8caa63c8d; 03A-L10 unit 5; wired into the route path in 03A launch 4: T30 |
| T24 | S34 | delegated (03A launch 3, as T19) | partial (RED then GREEN; the launch decision closes with P5 for a role with implicit risk; fixture tests only, MA59 and MA60 open) | 778739594; 03A-L10 unit 6; wired into the route path in 03A launch 4: T27 |
| T25 | S8, S12 (documentation of 03A launch 3) | delegated (03A launch 3, as T19) | done (document) | the commit that holds this document; 03A-L10 |
| T26 | S29, S31, S33 | delegated (03A launch 4, single writer, team-builder claude-sonnet-5-5) | partial (RED then GREEN; the effective authorship of a linked task (provider, requested, reported and served model, effort, execution, provenance) reaches resolveProjectRoute from team route and the conversation service; a candidate the independence level refuses no longer re-enters through the independent-review pool; register.ts and the official-team route not touched) | 701f1fd5b; 03A-L11 unit 1 |
| T27 | S30, S31, S34 | delegated (03A launch 4, as T26) | partial (RED then GREEN; the router passes role and authorsComplete; authorsComplete defaults to false in reviewIndependenceDecision; a cross-provider risk, explicit or implicit, closes the review route on an unknown, lost or incomplete authorship; MA59 and MA60 open) | 43c808a85, plus the composition-level correction in the commit that holds 03A-L11; 03A-L11 unit 2 |
| T28 | S31, S34 | delegated (03A launch 4, as T26) | partial (RED then GREEN; checkReviewerAvailability is called before a critical write is assigned, with every effective author; no available independent reviewer: the write is not assigned; the reviewer set is the review seats of the approved team judged by the existing access predicate) | 3966e5ce3; 03A-L11 unit 3 |
| T29 | S32 | delegated (03A launch 4, as T26) | partial (RED then GREEN; one authority: the evidence policy is reached through the existing seat policy of default-team-bootstrap.js and default-preset.js; tiers, seats and rankings unchanged; operational consumers outside the surfaces) | d90f7e7ca; 03A-L11 unit 4 |
| T30 | S32 | delegated (03A launch 4, as T26) | partial (RED then GREEN; the offline aptitude plan states the evidence policy per role; evidencePolicy.final stays false) | 023b784a9; 03A-L11 unit 5 |
| T31 | S29, S33 | delegated (03A launch 4, as T26) | done (tests through resolveProjectRoute and readTeamRoute; real ledger in an isolated home; the five identities stay separate, requested_echo is not served identity, observedSource is never invented) | a3c53dc97; 03A-L11 unit 6 |
| T32 | S8, S12 (documentation of 03A launch 4: pending items, L3 timing note, accounting) | delegated (03A launch 4, as T26) | done (document) | the commit that holds this document; 03A-L11 units 7 and 8 |

Launch ledger for 03.0: cap 1 development launch (owner decision 6); used 1 (this launch). Review launches: 0 run.

Launch ledger for 03A (owner final answer, 03A-L7: "Máximo 4 lanzamientos; consumidos 2; restantes 2, para completar L2 y L3."), as it stood after launch 2: budget 4; used 3 (launch 1 done; launch 2 attempt by Codex stopped by the usage limit; the retry, ledger launch 3 of 4, delivered launch 2). Corrected accounting recorded in 03A-L10 (the orchestrator instruction of launch 3): budget max 5; 4 consumed before launch 3; 5 of 5 with launch 3, none left. The classes stay distinct: (1) development launches: launch 1, the launch 2 Codex attempt, the launch 2 retry and launch 3 (this one) = 4; (2) the unauthorized documentary execution = 1 (counted in the budget, not a development launch); (3) the exceptional entitlement renewal and its maintenance operation are recorded separately (03A-L10) and are not development launches or aptitude probes. Review launches: 0 run; aptitude probes: 0; inference outside the development launches: the maintenance operation of 03A-L10 only. Tokens, quota, reserves and estimates are recorded separately in 03A-L9; the consolidation of this accounting belongs to the checkpoint session.

Launch ledger for 03A after launch 4 (owner-extended budget, as stated to this writer by the orchestrator in the launch 4 instruction: max 6; 6 of 6 consumed with launch 4, none left, no retry): (1) development launches: launch 1, the launch 2 Codex attempt (stopped by the usage limit), the launch 2 retry, launch 3 and launch 4 (this one) = 5; (2) the unauthorized documentary execution = 1 (counted in the budget, not a development launch, not authorized); 5 + 1 = 6 of 6. The entitlement maintenance operation (variant 1, claude-sonnet-5-5, `allowed` at 2026-12-01 17:10 CST, 03A-L10) stays a separate class: it is not a launch and not an aptitude probe, and it is not counted in the 6. Aptitude probes run: 0. Review launches: 0. This writer observed no quota, received no Pacing line and made no estimate; tokens are in the parent's harness usage report. The orchestrator reconciles this reading with the owner's own count.

## Log

- L1 (2026-12-01, owner, verbatim; the text inside the pasted_content tags of the first user message of Claude session 3457b332-28cc-43ad-a584-1fd1f7c86932):

```text
PLAN DE ACCIÓN 03.0 — Preparación y continuidad

Alcance: solo 03.0. Un lanzamiento de desarrollo como máximo. Cero revisiones, cero
probes, cero inferencia fuera de ese lanzamiento. Sin push, instalación global,
activación de guards ni bypass.

Paso 1. Rama y worktree
- Rama integration/runtime-stage-03 desde 8150cbfd9, en
  ~/Desktop/agentic-harness-worktrees/runtime-stage-03.
- Si el hook lo niega, reportalo y esperá.

Paso 2. Trabajo inline, sin inferencia
a. Rehacé el bundle con 8150cbfd9 y verificá la restauración en un directorio scratch.
b. Viabilidad de A1. Demostrá con evidencia, sin lanzar modelos:
   - que el candidato corre solo con su propia versión del runtime;
   - que no modifica el estado real de Kairo;
   - qué módulos usan el home real directamente y cuáles escriben fuera del home aislado;
   - que la autenticación de los proveedores funciona sin copiar credenciales;
   - que aplica su propia admisión, facturación y autorización;
   - que el revisor queda limitado al alcance autorizado;
   - que no cae al runtime instalado como fallback.
c. Identidad de Codex: qué evidencia del modelo servido expone realmente su transporte.
d. Línea base con datos existentes: presupuesto MA20, tiempo de la suite, lanzamientos de
   la etapa 02, veredictos pendientes y matriz de rutas.
e. Dry run de kairo intelligence aptitude-plan sobre una copia aislada, para proponer una
   evaluación mínima. No ejecutes aptitude-run.
f. Estado de la importación de docs/decisions. Si el guard la bloquea, conservá el guard
   y reportá el bloqueante.

Paso 3. El único lanzamiento de desarrollo (un writer)
- odd/tasks/runtime-stage-03.md: decisiones del owner textuales y con fecha (Estrategia C,
  entorno A1, evidencia, delegación proporcional, SkillEvaluator, presupuesto), índice
  trazable de requisitos, sustituciones, tareas y Log.
- Fuentes del índice: las del plan de la etapa 03 más las secciones 9.1 y 9.4 de
  docs/audits/ecc-gentle-kairo-capability-matrix.md (rama docs/ecc-consolidation-audit).
- Corrección de F1, con test primero: ninguna suite determinista inicia el CLI real de
  opencode.
- Importación de decisiones al Registry, solo si el guard lo permite.

Paso 4. Verificación inline
- Tests focalizados de F1 y después la suite completa una vez.
- Compará contra el conjunto conocido: 9 fallos de base y 2 de timing.
- Registrá el tiempo nuevo de la suite frente a los 21.7 minutos anteriores.

Paso 5. Commits y espejo
- Un commit para F1 y otro para el documento. Conventional Commits, sin atribución.
- Actualizá el espejo de Engram del documento.

Paso 6. Checkpoint y alto
Presentá, antes de 03A:
- resultados y fallos de cada paso;
- veredicto de viabilidad de A1, con lo que no se pudo demostrar;
- qué evidencia de identidad da Codex y, si hace falta, una alternativa acotada;
- condiciones para las revisiones reservadas: R1 en tres grupos y las dos de ECC por
  separado, con el autor y el alcance de cada una;
- propuesta de evaluación mínima salida del dry run;
- bloqueantes y decisiones que necesitan al owner;
- presupuesto pedido para 03A.
No empieces 03A.
```

- L2 (2026-12-01, orchestrator, inline, read-only, no inference): findings of Paso 2.
  - 2a: the orchestrator write guard denied `git bundle create`/mkdir inline; moved into the single development launch (T0).
  - 2b A1 viability. Own runtime: core self-spawns resolve inside the checkout (src/global/hosts/pacing-context.js:6, src/global/team/background-refresh.js:12, src/global/hosts/codex-guard-hook.js:66 -> ../../../bin/kairo.js). Kairo state follows HARNESS_HOME (src/global/paths.js:7-10). 20 src modules use the real home directly (homedir()/env.HOME). Writers outside the isolated home: src/global/runtime/monitor/monitor-platform.js:13,71-76 (~/Library/LaunchAgents plist + launchctl, reached by monitor install, monitor.js:188); src/global/mcp/work-snapshot-rule.js:11-15,83-88 (~/.cursor rules; no non-test caller found). Provider CLIs themselves write real config: Codex CLI persists projects trust_level entries in ~/.codex/config.toml (codex-trust.js:3; the real config already holds many /var/folders snapshot entries) and ~/.codex/sessions; Claude writes ~/.claude/projects. Readers only: agent-session-telemetry.js:200,287,315; codex-sandbox.js:83,137; codex-delegated-sandbox.js:45; cursor-sandbox.js:100-148; claude-hooks.js:158,198; default-preset.js:885; engram-evidence.js:108,122; effective-model.js:35; setup-change-preview.js:52; workspace-binding.js:50; claude/codex-write-containment.js (canonicalization); client-install.js:39; role-aptitude-invoke.js:249 (redaction); opencode-models.js:28; service.js:1328. Auth: provider-env.js header keeps HOME/XDG/CODEX_HOME/CLAUDE_CONFIG_DIR so subscription logins work without copying credentials (by design, not exercised). Billing: claudeLaunchBillingGate in execution-adapters/claude.js buildClaudeLaunch (code-level). Admission V1-V6 not activated and kairo.launch-authority/v1 written by no command (runtime-stage-02.md L16 blockers 4-5): own admission/authorization cannot be shown active without activation, which 03.0 forbids. Reviewer scope: claude read-only shape -p --restricted --tools/--disallowedTools --permission-mode dontAsk (claude.js:84-116); codex `exec --sandbox read-only` + untrusted override (role-aptitude-providers.js:26-30, codex-trust.js:580-582). Fallback risk: a candidate-launched claude child loads the real ~/.claude/settings.json (statusline `kairo statusline` -> installed ~/.local/bin/kairo = @kal-elsam/kairo-runtime 0.37.0-beta.1) and the installed kairo-router plugin 0.9.2 hooks; no --setting-sources/--settings flag found in the adapter. Verdict: A1 partially viable; NOT demonstrated: no host-level fallback to the installed runtime, active admission/authorization in the isolated home, non-mutation of real provider configs.
  - 2c Codex identity: codex-cli 0.172.0; a rollout jsonl (~/.codex/sessions/2026/11/30/rollout-2026-11-30T16-48-28-...) carries session_meta.model_provider "openai" and the configured model in turn_context.model, event_msg/thread_settings_applied.thread_settings.model and world_state.model; event_msg/item_completed.item.model is None. No served-model field. Kairo policy already says servedIdentity source null, reason cli_exposes_no_served_model_field (role-aptitude-providers.js:26-30). Bounded alternative: label "requested_echo" (configured model echoed in the account-scoped rollout), never "confirmed".
  - 2d baseline: MA20 79 components, 65,243 budget bytes (test/fixtures/context-budget.json; docs/context-budget.md measured 2026-11-10 at 202f5a1ca, kit entries 2026-11-19 at 7bbd79e4e); suite at bf1b1b245 1300.6 s = 21.7 min, 8823 tests, 11 fail (9 baseline + 2 t3-hook F2 timing; runtime-stage-02.md:577); stage 02 launches cap 14, 13 used (runtime-stage-02.md:75); pending verdicts 173 (Kairo prompt hook, 2026-12-01); route matrix 34 ROUTED (0 qualified, 34 provisional), 12 WAIT, 10 unknown_role (runtime-stage-02-matrix.md).
  - 2f decisions import BLOCKED, guard kept: docs/decisions exists only on feat/host-continuity (4 OD-KAIRO docs, README.md, registry.json); installed kairo 0.37.0-beta.1 has no `decisions` command (`kairo decisions check` exit 1); installed kairo-router 0.9.2 register.ts:566-572 denies any writer launch that lists a docs/decisions/ surface as unverifiable, and registry.json writes are denied (README.md:117). Unblocking needs the candidate CLI installed for the real plugin (stage 04 / owner authorization).
- L3 (2026-12-01, the single development launch, team-builder claude-sonnet-5-5): Tasks A (T0), B (T4), C (T6) and this document (T7).
  - Dependencies: `npm ci` (the authorized install) exits EUSAGE: the repository has no package-lock.json (it is a pnpm project, packageManager pnpm@10.34.5, pnpm-lock.yaml). Instead, node_modules in the worktree is a symlink to /Users/kal-el/Desktop/agentic-harness-worktrees/evidence-standard-team/node_modules, the same link the stage 02 worktree uses; pnpm-lock.yaml and package.json are byte-identical (cmp) across the three worktrees. The link is ignored by git (.git/info/exclude `/node_modules`); nothing was installed or downloaded.
  - Task A (T0). From the stage 02 worktree: `git bundle create ~/kairo-backups/2026-12-01/harness-stage02-8150cbfd9.bundle integration/runtime-stage-02`; directory mode 700, file mode 600; 18448035 bytes; sha256 2aec7cc3757154789ca47bc5e36a497382772ab3a241d94ada032a958b524aae; `git bundle verify`: "is okay", "The bundle records a complete history", sha1, exit 0; list-heads: 8150cbfd9bbbfeaa7b2e7c86edf2aaffe9bf7702 refs/heads/integration/runtime-stage-02. Restore: git clone of the bundle (branch integration/runtime-stage-02) into the session scratch (stage03-0/restore.noS1); HEAD 8150cbfd9bbbfeaa7b2e7c86edf2aaffe9bf7702; `git fsck --no-dangling` exit 0, no output. Manifest: the earlier entries live in ~/kairo-backups/2026-11-30/MANIFEST.txt (unchanged, sha256 compared before and after); ~/kairo-backups/MANIFEST.txt did not exist, so the authorized append created it (mode 600) with one entry that points to the earlier manifest. Every earlier bundle is unchanged.
  - Task B (T4). Method of odd/tasks/runtime-stage-02-matrix.md "## Method": the same include list copied read-only from ~/.harness at 2026-12-01T15:14:15Z into the session scratch (stage03-0/state-home.SWdK/.harness, 27 files), same exclusions (no secrets/, authority.key, logs, transcripts, conversations, checkpoints, ask history, hooks, tools, runs, credential, token, auth or env files); `chmod -R go-rwx`. Key scan: credential patterns matched only prose ("permissions, auth or secrets", "authorization"); key-named JSON fields hold only accountKey "default", model keys, projectKey and token counts. Run: `env -i HOME=<state-home> HARNESS_HOME=<state-home> PATH=/usr/bin:/bin:<node dir> node bin/kairo.js intelligence aptitude-plan --json --cwd /Users/kal-el/Desktop/agentic-harness` at 2026-12-01T15:14:57Z, exit 0, 2.5 s, stdout 305759 bytes JSON, stderr empty. `git status --porcelain=v2 --branch` and HEAD of /Users/kal-el/Desktop/agentic-harness identical before and after. The real ~/.harness was only read: the one real file newer than the run (sessions/51aca7792ee99b0d/routing-refresh-29935635.lock, 15:15:03Z, after the run ended) belongs to another session id, not to the copied project session dfd01812152434aa. Effects inside the copy: the run refreshed the copy's routing-input-cache.json and huggingface-leaderboard.json (fetchedAt 15:14:59Z: the default Hugging Face leaderboard fetch reached the network without credentials; env -i does not block network).
  - Task B result. The restricted PATH made every provider CLI unreachable, so the refreshed copy cache answers `unavailable_verified` ("... is not on PATH") for codex, claude, opencode-go and cursor, and its models list holds only the 10 Codex models (the real cache holds 12 claude, 10 codex, 20 opencode-go). The plan therefore has no Claude candidate at all: it reflects "no provider CLI reachable", not the owner's real availability. Plan: readOnly true, planningIsNotAuthorization true, criteriaVersion 1, fingerprint 58ade54e378e158f8709ac236949c6bf63d1d0717d38c7b3efdb4b1498421d9d; teamProviders claude, codex; 8 roles with a probe (Explorer, Architect, Builder, Debugger (fix), Test Runner, Reviewer, Debugger (diagnosis), Test Designer); stage1 empty and stage2 empty for every role; totals calls 0, tokens 0, usd 0; limits.maxCalls 0; maxStage1ModelsPerProvider 1. One adapter blocker: codex `identity_mechanism_unavailable`, reason `cli_exposes_no_served_model_field`, all 10 Codex candidates affected ("no pass of any of its models can become QUALIFIED"). Per role: 9 Codex candidates excluded `adapter_identity_blocked` and codex::gpt-6-luna excluded `evidence_reused` (QUALIFIED) in 6 roles; all 10 excluded `adapter_identity_blocked` in Debugger (diagnosis) and Test Designer. excludedHighValue is empty in every role; in substance the current Codex generation (gpt-6.2-sol, gpt-6.2-astra) is excluded only by the identity blocker. 5 upgrades per role, reason no_evidence. Evidence store: 74 PENDING_QUALIFICATION, 6 QUALIFIED. The other 20 project roles of the stage 02 matrix (among them Security Reviewer, Verifier, Documenter, Deliverer, Technical Lead) have no probe and are not in the plan.
  - Minimal evaluation proposal (from the dry run; a proposal, not an authorization; aptitude-run not run). (1) No Codex probe until D3 is resolved: the plan proves no Codex pass can become QUALIFIED; the bounded alternative of L2 2c ("requested_echo") cannot qualify either. (2) Before any probe, re-plan on a copy whose provider availability reflects the real state (this dry run had no Claude candidate because of the restricted PATH); that re-plan needs an owner-approved way to keep provider CLIs reachable without spawning them, or a planner option that keeps the copied cache. (3) Proportional evidence: stage 1 only for the roles that write or gate (Builder, Debugger (fix), Reviewer), one Claude model each (maxStage1ModelsPerProvider 1): cap 3 stage-1 calls; stage 2 only with a new authorization (stage2Policy). (4) Drop under proportional evidence: Explorer (read-only; gpt-6-luna QUALIFIED evidence reused), Architect, Debugger (diagnosis) and Test Designer (no write effects; indirect evidence acceptable), Test Runner (runs commands, no authored change; optional). (5) Roles with no candidate and no probe: the 20 roles outside the plan; Security Reviewer is the gap that matters (security review with no probe and no qualified route); it stays pending, not lowered. (6) Excluded high value: gpt-6.2-sol and gpt-6.2-astra (current Codex generation) by the identity blocker only.
  - Task C (T6, F1). Cause: the preload drops PATH entries that hold engram, claude or codex; /opt/homebrew/bin is dropped (it holds engram), but /Users/kal-el/.gentle-ai/bin holds only a managed launcher script `opencode` (gentle-ai:managed-opencode-launcher/v1, `exec '/opt/homebrew/bin/opencode' "$@"`), so that entry stayed on PATH and `kairo sync` reached the real OpenCode CLI through `collectOpencodeCliEvidence` (src/global/intelligence/backends/opencode-evidence.js, `which opencode` then `opencode auth list`). RED: two tests in test/test-isolation-preload.test.js (a launcher directory holding only opencode is dropped and engram, claude and codex stay refused while git stays exposed; `realToolRefusal("opencode")` is null in a preloaded process); `node --import ./test/helpers/test-isolation-preload.mjs --test test/test-isolation-preload.test.js test/test-isolation.test.js`: 13 tests, 11 pass, 2 fail (opencode error null instead of ENOENT; "refusing to spawn the real opencode binary (/Users/kal-el/.gentle-ai/bin/opencode)"). test/sync-sdd-plan-output.test.js was left out of the RED run so the real opencode was not started. Fix: `REAL_TOOLS = ["engram", "claude", "codex", "opencode"]` in test/helpers/test-isolation-preload.mjs (reuses the existing PATH drop; no new isolation step), header comment updated. GREEN: the same two files 13/13 pass; test/sync-sdd-plan-output.test.js alone 22/22 pass in 31 s (duration_ms 31275.7; before: about 10 minutes); the three focused files together 35/35 pass in 58 s. `pgrep -fl opencode` before and after every run shows only the pre-existing PID 49808 (`opencode serve --service`, started before this launch): no opencode process was started by these runs. Full suite: pending, run by the parent.
  - Scratch (kept, not deleted): /private/tmp/claude-501/-Users-kal-el-Desktop-agentic-harness/3457b332-28cc-43ad-a584-1fd1f7c86932/scratchpad/stage03-0/ with restore.noS1, state-home.SWdK, extract.Ehkf, aptitude-plan.json, aptitude-plan.stderr, main-status-before.txt, main-status-after.txt, pgrep-before-B.txt, pgrep-before-C.txt, pgrep-after-C.txt, sync-test.log.
  - Risk: item 3 (shared test infrastructure: every test script loads the preload, and it now also drops any PATH entry that holds a real opencode for all test processes); no source file under src/ changed; the full suite run by the parent is the seam check.
- Next step: the parent commits T6 then this document, runs the full suite once (S11), updates the Engram mirror odd/runtime-stage-03/tasks, and presents the checkpoint (S13). 03A does not start.

### 03A log

- 03A-L1 (2026-12-01, owner, verbatim; the owner said: "No consumas un lanzamiento para actualizar ese archivo: el registro entra en L1 de 03A.").
  - (a) Sections C, D and E of the user message at line 820 of Claude session transcript 3457b332-28cc-43ad-a584-1fd1f7c86932 (2026-12-01T15:43:29.741Z), from the block after "Sam, este bloque reemplaza todo lo anterior: pegale solo esto a la otra sesión.". Section A is quoted under `## Owner decisions`; section B is the 03.0 closing step (its results are in 03A-L2). The closing line of the pasted content after section E ("Pasame dos cosas cuando lleguen ...") is addressed to the owner and is not quoted here.

````text
C. Entrega 03A: máximo tres lanzamientos de desarrollo

Lanzamiento 1. Entorno A1
- Aislamiento de hooks y configuraciones del host. Evaluá --setting-sources como parte de
  la solución, no como garantía suficiente.
- Ninguna escritura en configuraciones reales: ~/.codex/config.toml (trust_level) ni
  ~/Library/LaunchAgents.
- Comando de activación de admisión y autoridad, solo para el home aislado. Reutiliza los
  mecanismos existentes, valida el alcance y falla cerrado. No es un bypass y no puede
  activar configuraciones reales.
- Modo offline de aptitude-plan: reutiliza la caché copiada, sin refrescos de red ni
  llamadas a proveedores. El plan debe cubrir ambos proveedores, los nueve asientos, los
  roles bajo demanda, el Master y la evidencia exigida por riesgo.
- Ayuda desactualizada de aptitude-run (src/cli.js:120).
- Incorporá al documento los resultados de la suite de 03.0.
- Demostrá con evidencia: identidad del runtime candidato y ausencia de fallback;
  aislamiento de hooks y configuraciones; ausencia de escrituras reales; autenticación sin
  traslado de credenciales; admisión y autoridad efectivamente conectadas; restricciones
  de permisos, facturación e independencia.

Lanzamiento 2. Autoridad compartida y sustitución
- El router de proyecto y la aprobación oficial leen una sola autoridad.
- El scorer reevalúa los asientos aprobados.
- Las cuatro reglas de sustitución reemplazan el bloqueo F5.
- La aprobación oficial registra una política; la huella de composición queda como
  historia.
- Generaciones según la decisión del 2026-11-30, sin modelos escritos en el código.
- Correcciones M1 y M2.

Lanzamiento 3. Autoría, independencia, evidencia e identidad
- Autoría por cambio: proveedor, modelo, esfuerzo y ejecución, desde el ledger. Un modelo
  solicitado no se registra como servido.
- Riesgo implícito del rol declarado en el registro de roles. El llamador no puede
  bajarlo. Con ese riesgo, no_recorded_author no se acepta.
- Independencia según los autores efectivos del cambio.
- La composición comprueba la disponibilidad de revisores antes de repartir escrituras
  críticas.
- Política de evidencia por responsabilidad, riesgo y efectos. Debe definir el tratamiento
  de un pass de Codex con identidad sin confirmar, distinguiendo procedencia,
  comportamiento observado, identidad y aptitud atribuible al modelo.
- Cinco identidades separadas: solicitada, autorizada, despachada, reportada y servida.

Reglas de los tres lanzamientos
- Un writer por lanzamiento, test primero y documentación en el mismo lanzamiento.
- Commit propio para cada unidad de alto riesgo. Conventional Commits, sin atribución.
- Aplicá el ciclo acordado: prevenir, comprobar, demostrar, cuestionar, revisar, aprender.
- Después de cada lanzamiento: tests focalizados y la suite completa una vez, comparada
  con el conjunto conocido, con la salida guardada en ubicación durable.
- Lo que no entre se registra como pendiente. No sacrifiques calidad, cobertura ni
  seguridad por el presupuesto.

D. Checkpoint de 03A (y alto)

Presentá: resultados y fallos por lanzamiento; evidencia durable; veredicto de A1 en los
seis puntos; alcance definitivo de la excepción de revisión; condiciones de R1, R2, ECC-A
y ECC-B; trabajo pendiente; bloqueantes; presupuesto pedido para las revisiones.
No comiences 03B.

E. Prohibiciones vigentes

Sin push, instalación global, activación de configuraciones reales, desactivación de
guards, bypass, traslado de credenciales, probes, revisiones ni inferencia fuera de los
tres lanzamientos. Kairo selecciona modelos y esfuerzos. Sin otra auditoría y sin ampliar
el alcance de 03A.
````

  - (b) The whole plan v2: the user message at line 1092 of the same transcript (2026-12-01T17:09:01.663Z), "PLAN DE ACCIÓN — cierre de B (03.0) con comprobación focalizada y paso a 03A", version 2. It is the current specification and supersedes version 1.

````text
# PLAN DE ACCIÓN — cierre de B (03.0) con comprobación focalizada y paso a 03A

Fecha: 2026-12-01. Versión 2 con las precisiones finales del owner integradas. Es la especificación
vigente y sustituye a la versión 1, aunque el archivo del plan todavía contenga el texto anterior.
No consumas un lanzamiento para actualizar ese archivo: el registro entra en L1 de 03A.

Entregá resultados y bloqueantes concretos. No pidas otra aprobación del plan ni presentes otra
propuesta de planificación.

## Autorizaciones

| Actividad | Estado |
| --- | --- |
| Comprobación focalizada de B | Autorizada |
| Desarrollo determinista de 03A | Autorizado tras cerrar B |
| Lanzamientos de desarrollo | Máximo 3 |
| Revisiones y acreditaciones reales | Bloqueadas |
| Probes de modelos | No autorizados |
| Corrección del fail-open | Pendiente de determinar alcance |
| Instalación y activación real | No autorizadas |
| 03B | No autorizada |

## Contexto

La suite completa sobre 17f8d0e6c falló 15 y luego 17 tests. Los 11 conocidos se repiten; los
adicionales cambian de una corrida a otra y están todos en `test/core-hook/`. El owner no acepta
"timing" sin evidencia directa, no quiere otra suite completa y no quiere investigar sin límite la
estabilidad de los tests.

Hechos verificados (solo lectura, 2026-12-01):

- `bounded()` corta a 2000 ms por defecto (`integrations/claude-code/kairo-router/hooks/register.ts:381`).
  Hay más límites en la misma ruta: 1000 ms (`:556-557`), 2500 ms (`:736`), 3500 ms (`:671`).
- `bounded()` es un `Promise.race`: al vencer no termina el proceso hijo, que sigue corriendo.
- `git diff --stat 8150cbfd9 17f8d0e6c -- test/core-hook src bin integrations scripts package.json pnpm-lock.yaml`
  no da salida. Los dos worktrees usan el mismo `node_modules`. F1 cambia solo el preload de tests y su test.
- La salida guardada existe (3.8 MB), sha256
  `505f01824494ac536ebd5e67dedb01f40914ff7b0d0748557d077bb4798a3afa`. Sigue sin respaldo.
- Los 6 bloques de fallo no contienen "timed out". Firmas: 1803 toast
  `ledger recording failed ... keeping original result`; 1820 esperaba `ADMISSION_UNAVAILABLE, X2` y
  recibió `ADMISSION_STATE_UNKNOWN, X3 ... corrupt or unreadable`; 1823 `2 !== 1`; 1827 diff del
  arreglo `denied`; 1934 y 1935 faltan entradas en el ledger. Duraciones de 5 a 40 s.
- El hook no deja traza propia del timeout.
- Sin carga, los 5 archivos implicados ya pasaron 52/52 en los dos árboles. Ese es el control sin
  carga; no se repite.

Hipótesis, no hechos:

- H1: con CPU ocupada, un proceso `bin/kairo.js` supera su límite y el hook toma la rama de falla.
- H2: el hijo que sobrevive al timeout sigue escribiendo estado mientras la llamada siguiente lo lee.

## Reglas de lectura de la evidencia

- **Asociación.** Un proceso fuera de plazo o dos procesos solapados son asociación. El observador
  externo, por sí solo, solo establece asociaciones.
- **Causalidad.** Se declara únicamente con una de estas tres pruebas: el mensaje de la aserción
  nombra el efecto de ese proceso; trazas correlacionadas; o una reproducción determinista del
  mecanismo. En cualquier otro caso se escribe "asociado, causa sin confirmar".
- **Regresión.** Distinguí tres cosas: diferencia funcional entre árboles; indicio de regresión;
  regresión atribuida causalmente a F1. Una diferencia de PATH no es por sí sola un defecto funcional.
- **Corrida inconclusa.** Lo es si alcanza el límite de tiempo, inicia un proveedor real o pierde
  evidencia relevante. No cuenta como satisfactoria.

## Bloqueante de seguridad y deuda estructural

Política del owner ante un timeout:

| Tipo de comprobación | Política |
| --- | --- |
| Telemetría, recomendaciones de eficiencia, contexto complementario | Puede degradarse |
| Permisos y autorización, admisión de agentes, independencia obligatoria, facturación y restricciones de suscripción, decisiones obligatorias | Debe fallar cerrado |

Estado actual del hook (base y candidato idénticos; no lo introdujo F1):

- Incumple: `agentDenial` devuelve `undefined` ante timeout y el lanzamiento sigue (`register.ts:617-623`).
- Cumple: admisión de revisores (niega con X3, `:1142-1151`; visto en el fallo 1820), `grant-agent`
  con autoridad requerida, escritores sobre `docs/decisions/`.
- Sin establecer: `agentLaunchVerdict` (facturación, `:573-590` y `:1192`); `decisionDenial` fuera de
  `docs/decisions/`; `readRoute` para lanzamientos que no son de revisor; dónde se comprueba la
  independencia; pérdida de registros del ledger (`lost()`), de la que depende la autoría.

Registro, con el siguiente ID libre de la serie de hallazgos del documento:

- Bloqueante de seguridad: fail-open de comprobaciones de autorización ante timeout. Vinculado a MA55 cuando corresponda.
- Deuda estructural: `bounded()` no termina al hijo y el proceso continúa tras el timeout. No se
  aumentan timeouts ni se añaden reintentos para ocultarlo.

Alcance: no impide el desarrollo determinista y aislado de 03A. Bloquea toda revisión o acreditación
real mediante A1 que dependa de una garantía afectada. Bloquea la activación operativa de la etapa 04.

## Paso 0 — Respaldo (lo ejecuta el owner)

```
cp /private/tmp/claude-501/-Users-kal-el-Desktop-agentic-harness/3457b332-28cc-43ad-a584-1fd1f7c86932/tasks/bwqfuvdun.output ~/kairo-backups/2026-12-01/suite-03.0-rerun-17f8d0e6c.txt
chmod 600 ~/kairo-backups/2026-12-01/suite-03.0-rerun-17f8d0e6c.txt
shasum -a 256 ~/kairo-backups/2026-12-01/suite-03.0-rerun-17f8d0e6c.txt
```

Debe dar `505f01824494ac536ebd5e67dedb01f40914ff7b0d0748557d077bb4798a3afa`. B no se cierra con
evidencia sin respaldar. El scratch no se borra mientras tenga evidencia única.

## Paso 1 — Comprobaciones sin correr tests

Árboles: base `~/Desktop/agentic-harness-worktrees/runtime-stage-02` (8150cbfd9), candidato
`~/Desktop/agentic-harness-worktrees/runtime-stage-03` (17f8d0e6c). Antes de empezar, en ambos:
`git status --porcelain` vacío y HEAD esperado.

- 1a. Equivalencia: repetí el `git diff --stat` de arriba y `readlink node_modules` en los dos.
- 1b. Efectos de F1 sobre PATH. En cada árbol:
  `node --import ./test/helpers/test-isolation-preload.mjs -e "console.log(process.env.PATH)"`.
  Informá: qué directorios pierde el candidato; qué otros ejecutables había en ellos; y, para cada
  ejecutable que la ruta de core-hook resuelve por PATH (como mínimo `node`, `git`, `kairo`,
  `gentle-ai`, `engram`), si resuelve a la misma ruta absoluta bajo los dos PATH.
- 1c. F1 también rechaza iniciar el `opencode` real. Buscá `opencode` en `test/core-hook/`,
  `test/core-hook-t0/` e `integrations/claude-code/kairo-router/hooks/`.
- 1d. Firmas: tabla de los 6 fallos de la segunda corrida y, si hay salida, de los 4 de la primera.

Conclusión permitida: "sin efecto funcional conocido de F1 sobre core-hook" solo si 1a, 1b y 1c no
muestran ninguno. Listá aparte todo efecto indirecto que no hayas podido descartar. No escribas que
F1 "solo cambia la densidad" si esa lista no está vacía.

## Paso 2 — Corridas con carga moderada (máximo cuatro)

Comando, idéntico en los dos árboles y desde la raíz de cada uno:

```
node --import ./test/helpers/test-isolation-preload.mjs --test 'test/core-hook/**/*.js'
```

Carga: 5 procesos auxiliares (la mitad de los núcleos lógicos), cada uno con plazo propio de 20 minutos:

```
node -e "const end=Date.now()+1200000;while(Date.now()<end){}"
```

Terminan solos aunque la prueba falle o la sesión se interrumpa. Además, terminalos por PID al
acabar cada corrida y confirmá con `pgrep` que no queda ninguno.

- Par 1: base, luego candidato. Mismas condiciones, una tras otra.
- Par 2: solo si en el par 1 el candidato falla, fuera del conjunto conocido, un archivo que la base
  pasó. Mismo comando y carga, orden inverso (candidato, luego base).
- Si una corrida pasa de 20 minutos, terminala: es inconclusa. Una corrida inconclusa cuenta dentro
  del máximo de cuatro y puede repetirse una vez dentro de ese máximo.

Sin suite completa. Sin lanzar agentes.

Observador externo (en scratch, fuera del repositorio): cada 100 ms lee
`ps -axo pid=,ppid=,lstart=,command=` y guarda, por cada PID cuyo comando contiene `bin/kairo.js`,
primera y última vez visto, `ppid` y argumentos; y lo mismo para los procesos de archivo de test.
Informa por separado: (1) procesos fuera de plazo; (2) solapamientos entre procesos del mismo padre;
(3) evidencia causal, si la hay, según las reglas de lectura.

Por corrida guardá: salida TAP completa, JSONL del observador, `uptime` antes y después, y
`pgrep -fl opencode` antes y después. Si una corrida inicia `opencode`, detenela y reportalo.

Prohibido: cambiar timeouts, tocar tests o `src/`, añadir reintentos, usar `--test-concurrency`, excluir archivos.

## Paso 3 — Decisión (criterios fijados antes de correr)

Conjunto conocido: los 11 de `odd/tasks/runtime-stage-02.md:577`.

| Resultado | Decisión |
| --- | --- |
| Mismo defecto reproducido en ambos árboles | Cierre condicionado y deuda registrada |
| Fallos asociados a carga, sin causalidad demostrada | Cierre condicionado; hipótesis sin confirmar |
| Ningún fallo reproducido | Cierre condicionado |
| Indicio de regresión: el candidato falla el mismo archivo en los dos pares y la base lo pasa en los dos | Mantener bloqueo, aunque la causa no esté atribuida a F1. Reportar con la evidencia y esperar al owner. No investigar más ni correr más pruebas |
| 1a, 1b o 1c muestran una diferencia funcional sobre core-hook | Mantener bloqueo y reportar |
| Autorización indebida | Bloquear cualquier ejecución real afectada |
| Sin una corrida concluyente por árbol | B sigue abierto. Reportar |
| Evidencia no respaldada | Preservarla antes de cerrar |

En todo cierre condicionado se conserva la incertidumbre sobre la causa exacta y la deuda de
estabilidad de core-hook. No se declara causalidad no demostrada.

## Paso 4 — Evidencia y registro

- Todo en `<scratch de la sesión>/b-focused/`: `equivalence.txt`, `path-base.txt`, `path-candidate.txt`,
  `path-resolution.txt`, `signatures.md`, los TAP y JSONL de cada corrida, `uptime.txt`, `pgrep.txt` y `MANIFEST.sha256`.
- Si el guard niega copiar a `~/kairo-backups/2026-12-01/b-focused/`, pedile al owner solo esa copia
  (`cp -R` y `shasum -a 256 -c MANIFEST.sha256`). Sin bypass.
- Engram: actualizá `odd/runtime-stage-03/core-hook-flakes` con resultado, decisión, hashes y localizadores.
- Documento: el resultado de B, el bloqueante de seguridad, la deuda estructural y este plan entran
  en `odd/tasks/runtime-stage-03.md` dentro del lanzamiento 1 de 03A. Sin lanzamiento adicional.
- El dato "2026-11-24: 3 y 23 fallos con carga, 109/109 en 6 de 6" no está en `odd/tasks/` del
  candidato. Citá su localizador o no lo uses como evidencia.

## Paso 5 — 03A

Con la evidencia respaldada y B cerrado, seguí con los tres lanzamientos autorizados (sección C del
plan del 2026-12-01: L1 entorno A1; L2 autoridad compartida y sustitución; L3 autoría, independencia,
evidencia e identidad). Mismo presupuesto y alcance. Checkpoint de 03A y alto.

Añadido al lanzamiento 1, solo lectura y registro, sin ampliar presupuesto:

- Inventario de cada llamada a `bounded()` con `path:line`, su categoría según la política del owner
  y qué hace hoy ante un timeout (permite, niega o degrada). Incluí los cinco puntos "sin establecer".
- Declaración explícita: qué garantías necesita A1 para una revisión real y si alguna depende de una
  rama que hoy permite ante timeout.
- Si corregir el fail-open es indispensable para garantizar A1, presentá el alcance mínimo de la
  corrección en el checkpoint antes de ampliar la implementación. No lo corrijas dentro de L1 sin
  autorización del owner.

Suites posteriores a cada lanzamiento: si aparecen fallos fuera del conjunto conocido, una primera
comprobación focalizada de solo los archivos afectados, en el commit del lanzamiento y en su padre.
Si aparece una regresión reproducible o un incumplimiento de seguridad, se investiga; el límite de
corridas no autoriza ignorarlo.

Límites vigentes: sin push, instalación global, activación de configuración real, desactivación de
guards, bypass, probes, revisiones, otra auditoría ni 03B.

## Verificación

- Paso 0: el sha256 de la copia coincide con el original.
- Paso 1: `equivalence.txt` sin diferencias; `path-resolution.txt` con la misma ruta absoluta por
  ejecutable; lista de efectos no descartados presente, aunque esté vacía.
- Paso 2: TAP y JSONL de cada corrida con su sha256 en el manifiesto; `pgrep` sin procesos auxiliares residuales.
- Paso 3: la decisión cita la fila de la tabla y separa asociación, indicio y causalidad.
- Paso 5: el checkpoint de L1 trae el inventario de timeouts y la declaración sobre A1.

Antes de pegarlo, corré el paso 0: el respaldo sigue sin existir.
````

- 03A-L2 (2026-12-01, evidence handed over by the orchestrator to launch 1; not owner text).
  - 03.0 suite results (S11, S14). Run 1 on 17f8d0e6c: 15 fail (the 11 known plus 1829, 1830, 1851, 2032); only the not-ok list was kept, backed up at ~/kairo-backups/2026-12-01/b-focused/suite-03.0-run1-notok.txt (sha256 cdb2ffd25c48b6db7b3360a3b5b5afc97fb003416cc0a2acb33d60665cbe9350). Run 2: 8825 tests, 8790 pass, 17 fail, 12 skipped, 6 todo, 413 s, load 3.49 at start and 17.38 at end; the 11 known (15, 2030, 2031, 5152, 5153, 5286, 5765, 5911, 6128, 6129, 6384) plus core-hook 1803, 1820, 1823, 1827, 1934, 1935; backed up at ~/kairo-backups/2026-12-01/suite-03.0-rerun-17f8d0e6c.txt (sha256 505f01824494ac536ebd5e67dedb01f40914ff7b0d0748557d077bb4798a3afa, 3994482 bytes, mode 600). Known set source: odd/tasks/runtime-stage-02.md:577. Against the earlier 21.7 minutes (1300.6 s at bf1b1b245), run 2 took 413 s.
  - B focused check (plan v2 steps 1-3). 1a: no diff in test/core-hook src bin integrations scripts package.json pnpm-lock.yaml between 8150cbfd9 and 17f8d0e6c; both worktrees symlink node_modules to /Users/kal-el/Desktop/agentic-harness-worktrees/evidence-standard-team/node_modules. 1b: the candidate preload PATH loses only ~/.gentle-ai/bin, which holds only an opencode launcher; node, git, pnpm and npm resolve to the same absolute paths; kairo, gentle-ai, engram, claude and codex resolve in neither. 1c: test/core-hook, test/core-hook-t0 and the kairo-router hooks use opencode only as provider-name strings. Indirect effect not ruled out: src/global/intelligence/backends/opencode-evidence.js (which opencode, then opencode auth list) is reachable through the intelligence registry; neither focused run started opencode (observer sampled every 100 ms).
  - Step 2, pair 1. Command `node --import ./test/helpers/test-isolation-preload.mjs --test 'test/core-hook/**/*.js'` with 5 busy-loop helpers (10 logical CPUs). Base 8150cbfd9: 521 tests, 35 fail, 279 s, load 4.22 to 68.30, worktree kairo.js processes over 1000/2000/2500/3500 ms: 577/12/3/0, same-parent overlaps 40. Candidate 17f8d0e6c: 521 tests, 6 fail, 190 s, load 6.22 to 43.39, over 1000/2000/2500/3500 ms: 71/0/0/0, overlaps 18. All 6 candidate failures also failed on the base with the same titles (hook-legacy-differential "no contract file, Reviewer team"; hook-transport-rows "bad answer, no attempt stamp" with ADMISSION_STATE_UNKNOWN X3; manual-seat-real-flow R1; t3-hook F2 crash, F2 timeout, F2 successful record-launch). No file failed only on the candidate, so pair 2 did not apply. No run was inconclusive. The opencode stats/models processes the observer saw came from the installed runtime refresh of the host session (PID 89406, ~/.local/lib/node_modules/@kal-elsam/kairo-runtime/bin/kairo.js team route --refresh), not from the tests.
  - Step 3, decision row: "Mismo defecto reproducido en ambos árboles" -> "Cierre condicionado y deuda registrada". Association with load only; causality not shown (no assertion names a timed-out process, no correlated traces); H1 wording corrected (owner-accepted, 03A-L9): in pair 1 the candidate had zero worktree kairo.js processes over 2000 ms and 71 over 1000 ms; the 2000 ms bound of H1 is not associated with the 6 candidate failures; the other bounds (1000 ms at register.ts:556-557, 2500 ms at :736, 3500 ms at :671) and H2 were not tested separately; the cause is unconfirmed. The uncertainty about the exact cause and the core-hook stability debt are kept.
  - Evidence: ~/kairo-backups/2026-12-01/b-focused/ with MANIFEST.sha256 (9 files, all OK; base TAP da765f0a775d78845b9adbab9dd91083eb7baca6007bc7455964aed91ca27203, candidate TAP 08af94f4db56034cd3e6208d0aa5d55909d376bb0b3206f790a2934d4908c55b). The 2026-11-24 load data ("3 y 23 fallos con carga, 109/109 en 6 de 6") is not evidence here; it is cited only by its locators: Engram observations 12888, 14855, 14874.
  - Continuity (owner decision A7). node_modules of this worktree is a symlink to /Users/kal-el/Desktop/agentic-harness-worktrees/evidence-standard-team/node_modules (identical pnpm-lock.yaml); that worktree must not be removed while this one lives.
  - MA20 (owner decision A7): 79 components and 65,243 budget bytes today versus 71 components at MA20 close. This is the static budget (test/fixtures/context-budget.json, docs/context-budget.md), distinct from the real context of a session, which this figure does not measure.
- 03A-L3 (2026-12-01, findings; next free IDs of the MA series: every odd/tasks/*.md of this branch and of the sibling worktrees was checked, MA58 is the highest, so MA59 and MA60). Scope, verbatim from plan v2:

````text
## Bloqueante de seguridad y deuda estructural

Política del owner ante un timeout:

| Tipo de comprobación | Política |
| --- | --- |
| Telemetría, recomendaciones de eficiencia, contexto complementario | Puede degradarse |
| Permisos y autorización, admisión de agentes, independencia obligatoria, facturación y restricciones de suscripción, decisiones obligatorias | Debe fallar cerrado |

Estado actual del hook (base y candidato idénticos; no lo introdujo F1):

- Incumple: `agentDenial` devuelve `undefined` ante timeout y el lanzamiento sigue (`register.ts:617-623`).
- Cumple: admisión de revisores (niega con X3, `:1142-1151`; visto en el fallo 1820), `grant-agent`
  con autoridad requerida, escritores sobre `docs/decisions/`.
- Sin establecer: `agentLaunchVerdict` (facturación, `:573-590` y `:1192`); `decisionDenial` fuera de
  `docs/decisions/`; `readRoute` para lanzamientos que no son de revisor; dónde se comprueba la
  independencia; pérdida de registros del ledger (`lost()`), de la que depende la autoría.

Registro, con el siguiente ID libre de la serie de hallazgos del documento:

- Bloqueante de seguridad: fail-open de comprobaciones de autorización ante timeout. Vinculado a MA55 cuando corresponda.
- Deuda estructural: `bounded()` no termina al hijo y el proceso continúa tras el timeout. No se
  aumentan timeouts ni se añaden reintentos para ocultarlo.

Alcance: no impide el desarrollo determinista y aislado de 03A. Bloquea toda revisión o acreditación
real mediante A1 que dependa de una garantía afectada. Bloquea la activación operativa de la etapa 04.
````

  - MA59 (security blocker): "fail-open de comprobaciones de autorización ante timeout". Linked to MA55 (authorized-delivery gap in Claude Code) where the affected check is an authorization of a delegated launch. Evidence and the per-call inventory: 03A-L4. Status: open; not fixed in 03A launch 1 (S21: no fix without the owner's authorization); it blocks every real review or accreditation through A1 that depends on an affected guarantee and the operational activation of stage 04.
  - MA60 (structural debt): "bounded() no termina al hijo y el proceso continúa tras el timeout". `bounded()` (integrations/claude-code/kairo-router/hooks/register.ts:380-389) is a Promise.race over `run()` and a timer that rejects with "accounting or route timed out"; the finally clause clears the timer and nothing cancels `run()` or the child it started; whether the engine's own `timeoutMs` passed to `$.process.run` kills the child was not established in this launch. No timeout increase and no retry was added to hide it. Status: open.
- 03A-L4 (2026-12-01, read-only inventory, S21; register.ts not modified; lines are those of 17f8d0e6c and HEAD, identical for that file). Policy (owner): degradable = telemetry, efficiency recommendations, complementary context; must fail closed = permissions and authorization, agent admission, mandatory independence, billing and subscription restrictions, mandatory decisions.

| path:line | Call | Category | On timeout today |
| --- | --- | --- | --- |
| register.ts:380-389 | `bounded()` itself (default 2000 ms) | (mechanism) | rejects; the child is not terminated (MA60) |
| register.ts:393 | `team pacing` (readPacing) | efficiency recommendation | degrades: no pacing (no quota lines, no opus-to-sonnet downgrade at :1429) |
| register.ts:416 | `team routes` (readPlan) | complementary context | degrades: plan state `unavailable` |
| register.ts:425-432 | `team route` per ROUTED row, then agentDenial (:615-623) | complementary context (plan table, pane) | allows in the display: the row shows launchable (no `launchDenial`, :482, :1029). The Agent launch itself is not decided here: it is gated by agentLaunchVerdict (:1195, :1217), which denies on timeout. The owner text "agentDenial devuelve undefined ante timeout y el lanzamiento sigue (register.ts:617-623)" is accurate for the return value; the launch is denied by the separate billing check when check-agent times out there too |
| register.ts:532 | session notice | telemetry | degrades (returns false) |
| register.ts:556-557 | session id and info for the parent (1000 ms) | billing input | the missing part is left out; per the comment at :542-545 the core then cannot identify the parent and blocks an inherited launch (comment, not re-traced in this launch) |
| register.ts:578-585 | `team check-agent` with billing (agentLaunchVerdict) | billing, authorization | denies: `unavailable {cause:'timeout'}` then :1217 `billingDeny(availabilityDenial(...))` |
| register.ts:660-663 | `decisions check` (decisionDenial) | mandatory decisions | denies only for a surface under docs/decisions/ (:663 `unverifiable`); allows for every other surface (returns undefined). The installed kairo 0.37.0-beta.1 has no `decisions` command (L2 2f), so that same branch is taken on every call |
| register.ts:671 | `team dispatch` (3500 ms) | complementary context | degrades: no dispatch instructions |
| register.ts:720, :723 | session usage, `checkpoint --decide` | efficiency recommendation | degrades: no suggestion |
| register.ts:736 | `team prompt-context` (2500 ms) | complementary context | degrades: no CodeGraph context |
| register.ts:829 | managed-runtime report notice | telemetry | degrades |
| register.ts:979 | `context hydrate` | complementary context | degrades: retried on the next prompt |
| register.ts:993 | `team verdict --pending` | telemetry | degrades: no verdict count |
| register.ts:1013 | `team onboarding` | recommendation | degrades |
| register.ts:1087-1088 | `team record-trace` (fire and forget) | telemetry | degrades: counted, toast at 1/5/25/125, reported on the next row |
| register.ts:1110-1111 | `team route` with launch facts (negotiated directive) | agent admission, independence | no directive; resolveNegotiation (:1132-1157): a task-marked or review-* launch is denied (X2-X5, launch-protocol.ts:271-279; observed in failure 1820 as ADMISSION_STATE_UNKNOWN X3); any other launch is kept unchanged with no credit (X7) unless a known restriction (X6) |
| register.ts:1115 | `team admission status` for the project key | agent admission | no key: no directive is accepted (same path as above) |
| register.ts:1128 | known-reviewer snapshot read | agent admission | a doubt is X7 (incomplete coverage, allowed); a known Reviewer is denied (XS) |
| register.ts:1137 | `team admission status` (file state) | agent admission | read failure = `corrupt` (S2): a reviewer is denied X3; any other launch is kept (X7) |
| register.ts:1255-1261 | `team route` (readRoute, legacy path) | routing, subscription restrictions, independence | throws "route timed out"; :1433-1447 admissionRefusal denies only a Reviewer remembered for its task (ADMISSION_UNAVAILABLE); every other launch is launched unchanged (toast "...; launching unchanged") |
| register.ts:1316-1320 | `team record-launch` (fire and forget, lost() at :1310) | authorship (ledger) | allows: the launch proceeds, the loss is counted and reported on the next row (`persistence.priorFailures`); the row of this launch is missing |
| register.ts:1324-1331 | `team record-outcome` | telemetry, authorship of the outcome | throws "could not record outcome" to its caller |
| register.ts:1335-1339 | `team detect-exhaustion` | efficiency (handover) | throws "exhaustion detection unavailable": no handover |
| register.ts:1462-1467 | `team grant-agent` (launch authority) | authorization | denies: "did not answer within 2 seconds" then :1480-1485 LAUNCH_AUTHORITY_REFUSED |
| register.ts:1478 | `team settle-agent` | authorization bookkeeping | swallowed; the grant stays consumed until reconciled (refuses more, never less) |
| register.ts:1590 | subagent transcript read | telemetry (observed identity) | degrades: identity unverified |

  - The five points the owner listed as "sin establecer", established from the code: (1) agentLaunchVerdict (billing, :573-590 and the call at :1195; the owner cited :1192): denies on timeout (fails closed). (2) decisionDenial outside docs/decisions/: allows on timeout (fail-open under the policy "decisiones obligatorias"). (3) readRoute for launches that are not reviewers: launched unchanged on timeout, so a WAIT_FOR_AVAILABLE_PROVIDER or EXHAUSTED_PROVIDER answer is never seen (fail-open under "facturación y restricciones de suscripción"). (4) Where independence is checked: by the core, in `team route` with an active contract (excludedProviders, WAIT_FOR_INDEPENDENT_REVIEW) and in the negotiated directive; in the hook only through admissionRefusal (:1353-1374), stage 2 (X2-X5) and explicitModelVerdict `excluded-provider` (:62). On timeout a task-marked or review-* reviewer is denied under an active contract; a reviewer on the legacy path that is not remembered is launched unchanged. (5) Ledger loss (lost(), :1310-1320): the launch proceeds without its ledger row; authorship of that launch then has no record (fail-open for any decision that depends on authorship).
  - A1 declaration. A real A1 review needs: G1 read-only reviewer permissions (claude `-p --restricted --tools Read,Grep,Glob --disallowedTools Edit,Write,NotebookEdit,Bash --permission-mode dontAsk` inside sandbox-exec, src/global/runtime/execution-adapters/claude.js:171-182; codex `exec --sandbox read-only --ignore-user-config`, codex.js:39-43); G2 billing (claudeLaunchBillingGate, claude.js:156, synchronous, throws before any launch shape); G3 agent admission and launch authority active in the isolated home (03A-L5 F); G4 independence from the writer's provider (core route with the active contract); G5 authorship of the change under review from the ledger; G6 host isolation of the reviewer child and no fallback to the installed runtime (03A-L5 E). The allow-on-timeout branches above (decisionDenial outside docs/decisions/, readRoute for non-reviewers and unremembered legacy reviewers, X7, record-launch loss, the agentDenial display) are all in the kairo-router hook, which runs only on an Agent tool call of a Claude Code session that loads the plugin. An A1 review launched through the candidate CLI (`node bin/kairo.js ...` with the isolated HARNESS_HOME) does not pass through them, provided the reviewer child does not load the installed plugin (G6; its effect on a real Claude CLI is pending a real launch). So: no A1 guarantee depends on an allow-on-timeout branch of register.ts when the review is launched through the candidate CLI and G6 is proven by a real launch; G4 and G5 do depend on such branches if an A1 review is launched as a native Agent of a host session (the installed plugin 0.9.2 path: readRoute timeout for an unremembered reviewer, record-launch loss). The timeout behavior of the core path itself (team exec, launch gate, launch authority, ledger writes) was not inventoried in this launch (the owner asked for register.ts); it stays pending for the checkpoint.
  - Minimal fix scope, presented for the owner's decision (not implemented; register.ts not touched): (1) readRoute timeout (:1255-1261, :1433-1447): deny a task-marked or review-* launch whenever no route answer is available, not only when remembered; (2) record-launch for a launch whose authorship a review will depend on (reviewers and writers with a task marker): awaited before the launch and denied on failure or timeout instead of fire-and-forget (:1316-1320); (3) decisionDenial (:660-663): deny on timeout or non-zero exit for any surface that a registered decision covers, which needs a candidate core with `decisions check` installed (blocked today, L2 2f); (4) agentDenial (:615-623): show "unverified" instead of launchable on timeout; (5) MA60: terminate the child when `bounded()` rejects, without raising any bound and without retries. Items 1 and 2 are the minimum for an A1 review launched through a host Agent; none is needed for a review launched through the candidate CLI once G6 is proven.
- 03A-L5 (2026-12-01, 03A launch 1 results; single writer, team-builder claude-sonnet-5-5; no provider launched, no inference, no probe, no review, aptitude-run not run, full suite not run).
  - C (T9, S15). RED: test/aptitude-run-help.test.js, `node --import ./test/helpers/test-isolation-preload.mjs --test test/aptitude-run-help.test.js`: 2 tests, 1 fail (the line still said "fails closed until a production invoke bridge exists"). GREEN after src/cli.js (the aptitude-run line now names the grant checks before discovery, the exact plan binding and call cap, the blocker refusal, the production invoke bridge run on the subscription, the evidence persistence and the flags to repeat): 2/2. docs/cli-reference.md gained the aptitude-run line (it had none). Commit e8afdee54.
  - D (T10, S16). `kairo intelligence aptitude-plan --offline` (src/global/intelligence/role-aptitude-offline.js; src/global/intelligence-cli.js:475-490 never calls the service preflight offline; src/global/team/routing-input-cache.js:84-98 `acceptStale` for this caller only). RED: test/aptitude-plan-offline.test.js 6 tests, 5 fail (`Unknown option "--offline"`); GREEN 7/7 (one more for the help). The CLI tests run bin/kairo.js under test/helpers/offline-network-trap.mjs, which records and refuses every fetch, http(s) and net connection and every child_process launcher: zero attempts; the copied cache hash and the home file list are unchanged; no cache gives exit 1 with no write; `--offline` is refused on aptitude-run and with `--authorization`; without `--offline` the plan has no `offline` or `coverage` key and the preflight runs in catalog mode (previous behavior). Coverage: providers claude and codex (cached candidates, eligibility, served-identity source, blocker), the nine official seats (OFFICIAL_SEAT_ROLES), the five on-demand roles (Execution Coordinator, Frontier Authority, Delivery Coordinator, Researcher, Change Verifier), the Master per host (advisory, aptitude not measured) and the evidence by risk (`own_probe_pass` for writes, delivery, gate and authority; `indirect` otherwise; `evidencePolicy.final: false`, decided in launch 3; derived from the 03.0 L3 proposal items 3-5). Real-data run on a fresh copy of the 03.0 state copy (scratch g-evidence.QDkt/home), `env -i HOME=<copy> HARNESS_HOME=<copy> CODEX_HOME=<copy>/.codex PATH=/usr/bin:/bin node --import test/helpers/offline-network-trap.mjs bin/kairo.js intelligence aptitude-plan --offline --json --cwd <this worktree>`: exit 0, stderr empty, 317001 bytes, trap log absent (no attempt), the copy's file hashes identical before and after, cacheState stale (age 9046495 ms), fingerprint 58ade54e378e158f8709ac236949c6bf63d1d0717d38c7b3efdb4b1498421d9d (the same as the 03.0 dry run, L3 Task B), blocker identity_mechanism_unavailable (codex), totals 0 calls; claude 0 cached candidates and codex 10, both `unavailable_verified` ("... is not on PATH"), because that cache was itself refreshed by the 03.0 dry run under a restricted PATH. Pending: an offline plan with Claude candidates needs a fresh read-only copy of the real routing-input-cache.json, which this launch may not take (no access to ~/.harness). Commit e8afdee54.
  - E (T11, S17, S18). Claude children of a marked isolated home (src/global/runtime/execution-adapters/claude.js:84-131, 151-190): `--setting-sources project,local`, `--settings {"disableAllHooks":true}`, `--strict-mcp-config`, HARNESS_HOME kept (src/global/runtime/provider-env.js:157-160, 392, 417, for claude and codex only), PATH led by `<home>/.harness/candidate-bin` whose `kairo` shim runs this checkout's bin/kairo.js with the running node. The scope rule and the marker: src/global/team/isolated-scope.js:46-66 (isolatedHarnessScope), 80-86 (writeIsolatedHomeMarker), 93-109 (isolatedHostScope: a marked home that is no longer valid, a corrupt or foreign marker, refuses the launch). `--setting-sources` is one layer, not the guarantee: hooks are also off through `--settings`, the plugin and any Kairo call in the child read the isolated home (no managed runtime there: register.ts:806-810 and 834-839 run nothing and never falls back to a PATH kairo), and a PATH `kairo` is the candidate. RED on 17f8d0e6c (base copy base17f8.kYsr, probe red-probe.mjs): `{"settingSources":false,"strictMcp":false,"childHarnessHome":null,"kairoResolvesTo":"installed"}`; GREEN on HEAD (green-probe.mjs): settingSources true, strictMcp true, the child keeps the isolated HARNESS_HOME, kairo resolves to `<home>/.harness/candidate-bin`. test/a1-host-isolation.test.js 7/7: the scope rule (unset, relative, missing, real home, a link to it, the real ~/.harness, a home whose .harness links to it, inside or containing the real home, shared, foreign owner); the isolated launch (flags before the task, HOME and CLAUDE_CONFIG_DIR unchanged, the shim mode 0700, the only files written are the marker and the shim, the real-home stand-in unchanged); the refusal of a marked but invalid or foreign home (no shim written); the previous launch byte for byte outside a marked home (unset, real home, real ~/.harness, unmarked temp home); provider-env (claude and codex keep HARNESS_HOME, pi, opencode, cursor and gemini do not, the baseline without it unchanged); Codex trust preparation leaves config.toml bytes, mtime and the file list unchanged and codex-trust.js imports no fs write API; no A1 entry point (team-exec, intelligence-cli, admission-contract, launch-authority, the claude and codex adapters, isolated-scope) reaches monitor-platform.js or monitor.js, and installAutostart has one caller (monitor.js, once). Differential (scratch diff-launch.mjs, 12 launch shapes plus 4 provider envs, base versus HEAD): args identical in every shape; the only difference is HARNESS_HOME present in the child env of the 6 shapes whose source env set it. Pending (needs a real launch, which needs the owner's authorization): whether the installed Claude CLI accepts these flags with `--restricted` and honors them (no user hooks, no status line, no installed plugin); the strict write shape gets the environment part only (its argv is bound to the admission receipt). Codex children read only `--ignore-user-config` and `--sandbox read-only` for reviews (codex.js:39-43); Codex itself still writes its sessions under the real CODEX_HOME (provider behavior, not config.toml). Commit 42e03138b.
  - F (T12, S19). `kairo team admission activate-isolated --hook-protocol kairo.launch-directive/v1 [--yes] [--cwd PATH] [--json]` (src/global/team/admission-contract.js:229-271): scope check first (:233, isolatedHarnessScope), a caller home that is not the scope's home refused (:237), the directive hook protocol required (:240), the same enable record as `enable` (enableRecord), preview without --yes, --yes only in an interactive terminal (:253), setActivationRecord with `authority: true` (:86, :257) listing kairo.launch-authority/v1 beside the directive protocol, the reviewer snapshot refresh, the marker, then verification through the gate's own readers (readEffectiveActivation, readLaunchAuthorityActive at :263; launch-gate.js:199-224); exit 1 unless both are active. RED: test/admission-isolated-activation.test.js 5/5 fail (no such action); GREEN 5/5: refusals (unset, real home, real ~/.harness, relative, shared, mismatched home; nothing written in the stand-in or the isolated home), the missing hook protocol, the preview and the non-terminal refusal write nothing, activation on an isolated temp home writes the contract (enabled, both protocols, the three consumers) and the marker, after which readEffectiveActivation and readLaunchAuthorityActive are true, launchAuthorityRequirement for a proceed decision is `{ required: true, reason: 'authority_active' }` and a Claude launch from that home carries the isolation flags; the plain `activate` keeps recording the directive protocol only (previous behavior). Isolated-home commands (scratch g-isohome.vfnV, g-repo.R1ax, `env -i HOME=<home> HARNESS_HOME=<home> PATH=/usr/bin:/bin node bin/kairo.js team admission activate-isolated --hook-protocol kairo.launch-directive/v1 ...`): preview exit 0 `"applied":false`; `--yes` without a terminal exit 1 "Refusing to activate here: applying needs --yes and an interactive terminal ..."; HARNESS_HOME unset: "Refusing to activate (harness_home_unset) ..."; mode 777: exit 1 "harness_home_shared"; no file written. Differential (scratch diff-adm-base.E0Yi, diff-adm-cand.uNZQ: admission status, enable, enable --yes, activate, disable, status, an unknown action; base versus HEAD, paths and times normalized): identical. Applying the activation for A1 needs the owner in an interactive terminal (by design; not a bypass). Commit 909b99d5d.
  - G (T13, S20), the six points. (1) Candidate runtime identity and no fallback: the core spawns itself from its own checkout (pacing-context.js:6, background-refresh.js:12, codex-guard-hook.js:66, L2 2b); a Claude child of a marked home resolves `kairo` to the candidate shim (test 2 of a1-host-isolation; GREEN probe) and reads the isolated HARNESS_HOME, where the managed router binding runs nothing (register.ts:806-810, 834-839). Shown for PATH resolution; an absolute path to ~/.local/bin/kairo written in a host config is not covered (hooks are off through `--settings`, pending a real launch). (2) Hook and config isolation: flags and environment shown deterministically; effect on a real CLI pending. (3) No real writes: Codex trust preparation is read-only (test 5), no A1 entry point reaches the LaunchAgents writer (test 6), activation refusals and previews write nothing, the offline plan wrote nothing (hashes). (4) Authentication without credential transfer: HOME, CLAUDE_CONFIG_DIR and CODEX_HOME pass through unchanged (test 2, provider-env.js); nothing is copied; billing variables are still stripped (test 4). (5) Admission and authority effectively connected: F test 3 through the gate's own readers. (6) Permissions, billing and independence: read-only reviewer argv and sandbox wrap (claude.js:171-182; existing tests readonly-containment, readonly-claude-sandbox), billing gate before any launch shape (claude.js:156; the isolation flag is passed to it as `settingsFlag`), independence is the core's under an active contract (03A-L4 point 4) and is not exercised end to end without a launch. Not shown in this launch: any behavior of a real provider CLI.
  - Neighbour tests (focused, observed): test/role-aptitude-plan.test.js, role-aptitude-adaptive-plan, intelligence-cli, default-team-bootstrap, role-aptitude-attempt-aware, role-aptitude-limits-binding: 168 tests, 167 pass, 1 fail ("valid Builder evidence is reused ...", role-aptitude-adaptive-plan.test.js:37), which also fails on a git archive of 17f8d0e6c. The Claude adapter and provider-env neighbours (25 files, 851 tests): 847 pass, 4 fail, each also failing on the 17f8d0e6c archive: provider-env-adoption-launch "run supervisor strips billing ..." and "run supervisor refuses an adapter ..." (`Claude Code CLI "claude" is not on PATH.` under the test preload), provider-env-spawn-inventory "every file with a spawn site ..." (scripts/pack-managed-distribution.mjs, scripts/test-sandboxed.sh, src/global/intelligence/benchmark-effort-variant.js missing from the manifest), readonly-containment "e2e claude read-only ..." (`--safe-mode`). Admission and authority neighbours (admission-contract, launch-authority, launch-authority-processes, stage02-u6-launch-authority, admission-routes-active, admission-rollback, plus the two new files): 134/134. Tests that mention activation (39 files, 710 tests): 704 pass, 1 fail (role-registry "S41 all team and strategy outputs equal the pre-refactor golden", also failing on the 17f8d0e6c archive), 5 todo. Differential of `team route --role Builder --local-only --json` (shared reader readLocalBootstrapEvidence) on fresh and stale caches, base versus HEAD: identical (scratch diff-route.2wE1).
  - Scratch (kept, not deleted): /private/tmp/claude-501/-Users-kal-el-Desktop-agentic-harness/3457b332-28cc-43ad-a584-1fd1f7c86932/scratchpad/stage03a-l1/ with owner-820.txt, owner-1092.txt, A.txt, CDE.txt, P.txt, P-sec.txt, doc-edit.py, doc-log.py, base17f8.kYsr (git archive of 17f8d0e6c with a node_modules symlink), green-probe.mjs, diff-launch.mjs, diff-launch-base.json, diff-launch-cand.json, diff-fixture, diff-adm-base.E0Yi, diff-adm-cand.uNZQ, diff-route.2wE1, g-evidence.QDkt, g-isohome.vfnV, g-repo.R1ax; and /tmp/red-probe.mjs (a stray copy written outside the scratch directory by mistake). The test preloads create and remove their own kairo-test-* directories.
  - Risk: items 2 and 3. Item 2 (security): host isolation of provider children, the isolated activation of admission and the launch authority, and HARNESS_HOME now reaching Claude and Codex children. Item 3 (shared code): provider-env.js (every Claude and Codex child keeps HARNESS_HOME when it is set), readLocalBootstrapEvidence (new option, default unchanged; differential identical), setActivationRecord (new option, default unchanged), cli.js help and parsing. Item 6 for the Claude flags: no test can show a real CLI honoring them.
  - Pending (not done in launch 1, with the reason): the effect of the isolation flags on a real Claude CLI (needs a real launch and the owner's authorization); applying activate-isolated for the A1 home (needs the owner's interactive terminal); an offline plan with Claude candidates (needs a fresh read-only copy of the real routing-input-cache.json); MA59 fix (owner's authorization; minimal scope in 03A-L4); MA60; the timeout inventory of the core path; M1 and M2 (launch 2). The Engram mirror odd/runtime-stage-03/tasks and the full suite after this launch belong to the orchestrator.
- Next step (03A): the orchestrator runs the full suite once against the known set, backs up its output, updates the Engram mirror, and continues with launch 2 (shared authority and substitution) under the same budget; checkpoint of 03A and stop.
- 03A-L6 (2026-12-01, launch 2 handoff evidence; not owner text). Launch 1 full suite at `9656c3683`: `npm test`; 8846 tests, 8818 pass, 10 fail, 12 skipped, 6 todo, 362 s; load 3.13 at start and 25.39 at end. Every failure was within the known set of 11 (`odd/tasks/runtime-stage-02.md:577`); the F2 record-launch timeout test passed this time. Orchestrator-held output: `bt0mhrutr.output`, SHA-256 `2882bbc355f468bab3618c55f4efa021552ee639242c66e0cbf01d88218c298d`. Durable copy to the owner backups is pending with the orchestrator.

- 03A-L7 (2026-12-01, owner, verbatim). Provenance: the user message at line 1886 of Claude session transcript 3457b332-28cc-43ad-a584-1fd1f7c86932 (2026-12-01T18:11:51.320Z). The message holds two pasted texts. The first opens with a verification list ("Verificado" and "Lo que falta en el texto") and then the block "RESPUESTA DEFINITIVA DEL OWNER — reintento de L2 y cierre de 03A"; the second is the owner's approval note. The `pasted_content` tags are removed; the text is otherwise as pasted. This is the owner's final answer for the retry of launch 2 and the close of 03A.

```text
Verificado

- Respaldo de L1: existe, permisos 600, hash 2882bbc3…298d. Coincide.
- "Requisito existente": es cierto. odd/tasks/cost-diversified-team.md:130 (2026-10-15) dice "every window (5h + weekly) is paced and the tightest governs". odd/tasks/team-formation-integrity.md:26 (S14) exige cambio automático entre candidatos calificados según las ventanas de 5 h y semanal.
- Pacing se declara consultivo: src/global/hosts/pacing-context.js:33 lo rotula "advisory; never overrides explicit model choices". No tracé cómo se calcula nextWriter.
- Worktree: sigue en 9656c3683, con el documento sin commit.

Lo que falta en el texto

1. Ahora mismo no hay ruta válida. El árbol de equipo de este prompt deja todos los roles en "not assigned". Builder espera porque Claude no es elegible (5 h en 1%, reset a las 13:00). Los roles de Codex esperan por la ventana semanal. La línea Pacing sigue diciendo next writer team-builder-codex.
2. La sesión ejecutora gasta de esa misma ventana de Claude. Pegá la respuesta después de las 13:00, o puede cortarse a mitad de turno.

Respuesta para la sesión ejecutora

# RESPUESTA DEFINITIVA DEL OWNER — reintento de L2 y cierre de 03A

Fecha: 2026-12-01. Apruebo la respuesta corregida anterior con estas precisiones finales.

## Respaldo

La suite posterior a L1 está respaldada en `~/kairo-backups/2026-12-01/suite-03A-L1-9656c3683.txt`,
permisos 600, SHA-256 `2882bbc355f468bab3618c55f4efa021552ee639242c66e0cbf01d88218c298d`.
Conservá el registro de esta verificación.

## Autoridad de selección

La contradicción entre Pacing, Team Routing y la admisión es un incumplimiento de un requisito
existente de Kairo, no una funcionalidad nueva. Localizadores:
`odd/tasks/cost-diversified-team.md:130` ("every window (5h + weekly) is paced and the tightest
governs") y `odd/tasks/team-formation-integrity.md:26` (S14).

- Una recomendación `next writer` nunca prevalece sobre las restricciones de cuota, elegibilidad,
  permisos, facturación o independencia.
- Excluir un proveedor con cualquiera de sus ventanas obligatorias agotada no es una asignación manual.

## Antes de reintentar L2

1. Verificá las observaciones actuales de todas las ventanas de cuota de cada proveedor.
2. Excluí las configuraciones agotadas o incompatibles.
3. Dejá que Kairo seleccione automáticamente entre las alternativas elegibles. No fuerces un modelo.
4. Si Pacing y Routing discrepan, registrá las dos decisiones y usá la ruta solo si satisface
   todas las restricciones obligatorias.
5. Si no existe una ruta válida, no lances. A las 12:10 del 2026-12-01 no existía: todos los roles
   figuraban "not assigned", Builder en espera por la ventana de 5 h de Claude (1%, reset 13:00) y
   los roles de Codex por su ventana semanal, mientras Pacing seguía indicando
   `next writer team-builder-codex`.

Usá el consumo de L1 como referencia histórica, no como estimación del consumo de L2. Registrá por
separado tokens, cuota observada, reservas y estimaciones.

## Registro

- Los 105.645 tokens reportados por Codex, con su procedencia. Los aproximadamente 480k de L1
  quedan como dato reportado sin verificación adicional.
- El incidente de routing, con las lecturas de las 11:20:45 y de las 12:10, como evidencia
  obligatoria para 03C, donde se resuelve la coherencia entre Pacing, Routing y Launch Authority.
- Las correcciones aceptadas: la redacción de H1 y las celdas T15 a T18.

## Commit documental

Hacelo directamente solo si la política vigente lo permite. Si el guard lo impide, incorporalo al
siguiente writer autorizado. Sin bypass y sin consumir un lanzamiento solo para documentación.

## Presupuesto y límites

- Máximo 4 lanzamientos; consumidos 2; restantes 2, para completar L2 y L3.
- No se autorizan más reintentos. Si el reintento de L2 se interrumpe, detenete, conservá el
  trabajo y reportá.
- MA59 y MA60 siguen abiertos.
- No amplíes el alcance ni abras otra auditoría. Sin push, instalación global, activación de
  configuración real, desactivación de guards, bypass, probes ni revisiones reales.

Continuá cuando exista una ruta elegible con capacidad suficiente. Completá 03A y detenete antes de 03B.

**Apruebo esta versión definitiva sin más modificaciones.** Puedes pegarla directamente en la sesión ejecutora cuando exista capacidad suficiente.

Los localizadores recuperados confirman que la adaptación a todas las ventanas de cuota ya era un requisito de Kairo desde octubre. Por tanto, la contradicción entre `next writer`, Team Routing y admisión debe registrarse como un defecto de implementación, no como una mejora opcional.

Solo debemos recordar que el reset de la ventana de cinco horas de Claude no garantiza por sí mismo capacidad suficiente: también deben comprobarse la ventana semanal, las reservas y las demás restricciones.

### **Estado actual**

| Elemento                       | Estado                                                 |
| ------------------------------ | ------------------------------------------------------ |
| B — Validación de 03.0         | Cerrado con condiciones                                |
| L1 — Entorno A1                | Implementado y validado mediante pruebas deterministas |
| L2 — Autoridad compartida      | Pendiente de reintento                                 |
| L3 — Autoría e independencia   | Pendiente                                              |
| Respaldo de evidencias         | Verificado                                             |
| MA59 — Fail-open               | Bloqueante abierto                                     |
| MA60 — Procesos supervivientes | Deuda estructural                                      |
| Inconsistencia Pacing/Router   | Defecto registrado para 03C                            |
| Revisiones independientes      | Pendientes                                             |

Presupuesto autorizado de 03A

# **2 de 4 consumidos**

&#x20;L1 completado

&#x20;L2 interrumpido por cuota

&#x20;Reintento de L2

&#x20;L3

No necesitamos otra respuesta para Claude, otra enmienda ni más investigaciones preparatorias. El texto que compartiste ya es suficiente.

La capacidad actual de los proveedores deberá verificarla la sesión ejecutora; no tengo acceso directo a esas observaciones.

**El siguiente informe que debemos recibir es el checkpoint de 03A o un bloqueante concreto que impida completarlo.**
```

- 03A-L8 (2026-12-01, 03A launch 2 delivered by the retry; ledger launch 3 of 4; single writer, team-builder claude-sonnet-5-5; commits cf1c78371, 997fbe0de, 185b44b43, 4b9d72de7 on top of 9656c3683, plus this document). No provider CLI launched, no inference, no probe, no review, no push, no global install, aptitude-run not run, full suite not run, register.ts and docs/decisions/ untouched. Specs covered: S23, S24, S25, S26, S27, S28. Test runner: `node --import ./test/helpers/test-isolation-preload.mjs --test FILE`.
  - Method note. RED was observed on the previous code: a copy of 9656c3683 (git archive) plus only the new module src/global/team/approval-authority.js, so every failure is a behavior of the old modules. The authority module existed before its own unit test, so that one test (rule decisions of the module itself) passes at RED; the other tests of each unit failed first. S27 and M1 and M2 RED: red-generations.tap; rules and authority RED: red-rules-authority.tap; approval policy RED: red-approval-policy.tap (scratch paths in 03A-L9).
  - A (T15, S23, S24; cf1c78371). One authority: src/global/team/approval-authority.js (eligibilityPolicyOf :41, policyStanding :63, decideSubstitution :77, the four rule ids, REFRESH_EVIDENCE). The project router (src/global/team/project-router.js) and the official approval (src/global/team/official-team-approval.js evaluateOfficialApproval, `model_outside_authorized_set` block at :274) both call policyStanding. Scorer re-evaluation: project-router.js:929 (the seat the approval recorded as qualified, `decisionEvidence` present and not provisional, that the router's own scorer evidence covers without qualifying it for the role has lost its qualification: a policy substitution inside the approved policy, recorded; or a blocked responsibility with `blockedReason: qualification_lost`; or a reapproval proposal); every unqualified seat reports `seatQualification` (:514). RED: test/stage03a-shared-authority.test.js 6 tests, 2 pass at RED (the module's own decision test and the previous-behavior pin) and 4 fail (the three scorer re-evaluation tests and the seat-without-recorded-evidence test); test/stage03a-official-approval-authority.test.js fails with "expected 'valid', actual 'stale'" on the previous code. GREEN: 6/6 and 1/1. Previous-behavior pins in the same files: a seat the scorer qualifies, a seat absent from the evidence, an explicit `override` seat, a seat approved without recorded qualifying evidence or provisional, a seat on a provider the approval does not cover (new_provider stale), the unchanged composition (valid, no substitution). route-substitution gained the `policy_substitution` cause (test/route-substitution.test.js, causes list, 62/62).
  - B (T16, S25; 997fbe0de). The four rules replace the F5 block (project-router.js:1153 and the supersession path :907): rule 1 an eligible alternative inside the policy is substituted automatically and recorded (`assignmentSource: policy-substitution`, `substitutionRule: policy_substitution`, `decisionClass: task_dynamic_selection`, substitution cause `policy_substitution`, no reapproval); rule 2 only an alternative outside the policy (no evidence of its own) is a material change proposal (`reapproval_proposal`, `policyGap`, `reapprovalRequired: true`, recommendation not applied); rule 3 no eligible alternative blocks the responsibility with its cause and asks no reapproval (`responsibility_blocked`, `reapprovalRequired: false`; this changes the supersession path, which asked reapproval with no candidate at all); rule 4 unknown access keeps the existing re-probe and now names it and its bound (`refresh_evidence`, `refreshEvidence {command, maxAttempts: 3}`). RED: test/stage03a-substitution-rules.test.js 5 tests, 1 pass at RED (the previous-behavior pin) and 4 fail (rule 1, rule 2, rule 3 and rule 4 each failed first). GREEN 5/5. Pins that encoded the old F5 block and were changed because the owner replaced it: test/f5-admission-keeps-approved.test.js (four tests now use an alternative outside the policy and one adds the rule 1 case), test/f5-eligibility.test.js (one), test/route-substitution.test.js (the causes list and "a lasting loss of the approved model is a structural change"). Neighbour files checked in the same state: stage02-u4-substitution 31/31, stage02-u4-independence 8/8, unit3-role-routes 115/115.
  - C (T17, S26; 185b44b43). The official approval record stores `policy` (`kairo.eligibility-policy/v1`, derived from the approved scope by the shared module, `approvalPolicyOf` :177) and `compositionHistory` (every approved version, last 20); the Approval Fingerprint still identifies the scope; a recorded policy that disagrees with its scope is `invalid` (`policy_mismatch`, :202). Persisted format: additive. A pre-change file (no policy, no history) loads, derives its policy (`policySource: derived_from_scope`), and gives the same state, fingerprints, composition and the same official route for all nine seats (test "an approval file written before the policy record loads ..."). RED: test/stage03a-official-approval-policy.test.js 3 fail on the previous code (the file then also held the S23 test, now in its own file). GREEN: 2/2. test/official-team-approval-selection.test.js: the "older release" rewrite of the T14 stale test deletes `policy`, as an older release would not have written it (otherwise a policy that disagrees with its rewritten scope is now `invalid`, not `stale`; both block).
  - D (T18, S27, S28; 4b9d72de7). S27: the Claude lineage parser (src/global/intelligence/model-candidate-catalog.js:232) read the family from a written list (opus, sonnet, fable, haiku); it now takes any lowercase word of the id (an effort word never), so a successor of a family nobody has named retires its predecessor. The generation module (src/global/intelligence/generation-competitiveness.js) already named no model. Data files that hold model ids as evidence data (frontier-reference.js, the benchmark snapshots, aa-identity.js) are not selection code and were left. M1, root cause shown by a replay (below): the rows the matrix flagged (a Claude Opus 5 row and a GPT-5.6 Terra row) are superseded by catalog lineage but classified `justified_legacy` for the reasoning roles on a `task_signal` (agenticExecution, tau-airline, variant max: 0.778 against 0.753 and 0.727 against 0.684), which is the exception the approved policy keeps; the defect was that nothing on the route said so. Now `generationKept` (project-router.js:661) lists each kept superseded row (`status`, `basis`, `successor`, `supersession`) and each admission candidate that is one carries `generation` (:1111); a superseded row that is not justified never reaches admission or distribution (pinned). M2, root cause: the loop that rejects an exhausted candidate (project-router.js:1085) kept the "Admitted by availability ..." reason of the availability check while forcing `admitted: false`; the reason now states the rejection (`Rejected: provider is known exhausted (<provider reason>); the availability check alone would have admitted it; wait until <time>.`). RED test/stage03a-generations-m1-m2.test.js: 4 of 7 fail (S27 x2, M1 kept rows, M2 reason); GREEN 7/7. Docs: docs/cli-reference.md, docs/intelligence.md, docs/team.md.
  - Real-data replay (no inference, no network, git only, the 03.0 era copy of the stage 02 state, a fake clock set to the matrix time 2026-12-01T02:15:35Z): `kairo team route --role Architect --host claude-code --json --cwd <project>` on 9656c3683 and on this tree. Before: admission candidates claude-opus-5 and gpt-5.6-terra with no generation field, and three codex rows `admitted: false` with "Admitted by availability ...". After: `generationKept` lists claude-opus-5 and gpt-5.6-terra as justified_legacy (task_signal), those two candidates carry `generation.status: justified_legacy`, and the codex rows read "Rejected: provider is known exhausted (Codex weekly window is limited (1% left, resets 2026-12-04T04:44:40.000Z)) ...".
  - Differential (same read-only commands against a git archive of 9656c3683 and this tree, each on its own fresh copy of the same state, same fake clock; stdout, stderr and exit code compared; 25 commands: `team route` for 9 roles x 2 hosts, `team default`, `team default approve` (preview), `team admission status`, `team show`, `team plan`, `team routes`, `team pacing`): exit codes identical in all 25; `team show`, `team plan`, `team pacing` and `team admission status` byte-identical; every other difference is one the owner asked for: the M2 reason text (and the `why` that embeds it), the added fields (`generationKept`, `substitutionRule`, `seatQualification`, `policy`, `policySource`, `compositionHistory`, `policyGap`), Reviewer and Security Reviewer (superseded GPT-6-Astra seat, nothing eligible now): `reapprovalRequired` true to false with `responsibility_blocked` (rule 3), and two seats that lost qualification on the copy of the real state: Deliverer on both hosts (the stage 02 L14 case, role fit 0.298 below the floor 0.35: Claude Haiku 5.5 becomes Claude Opus 5.5 by `policy-substitution`) and Documenter on claude-code (role fit 0.228 below the floor 0.35: the quota reroute becomes a `policy-substitution`). No unrequested difference. A `which cursor-agent` probe was refused by the trap in both trees (same two attempts), so it is not a difference. The `team route` JSON `observedAt` varies by milliseconds between runs.
  - Neighbour files. 188 files that import the changed modules plus the 7 new files, 3635 tests: 3623 pass, 5 fail, 1 skipped, 6 todo. The 5 fail on the 9656c3683 copy too (known set of runtime-stage-02.md:577 and its 9 baseline): access-fail-closed-router "verify-access prints the cause of an inconclusive Claude probe only when present", role-aptitude-adaptive-plan "valid Builder evidence is reused ...", role-aptitude-port "buildAiTeam empty owned evidence ..." and "buildEfficientTeam empty owned evidence ...", role-registry "S41 all team and strategy outputs equal the pre-refactor golden". Required neighbours inside it: f5-admission-keeps-approved 11/11, admission-approval-active, admission-routes-active, every stage02-u4-* file, official-team-* files (16, 12, 2, 3 tests) and governed-first-run 10/10 all pass. A first version of the scorer re-evaluation that applied to every approved seat showed 153 new failures in a 95-file neighbour set: that is why it is limited to seats the approval recorded as qualified (pending 2).
  - Risk: items 1, 2 and 3. Item 1: the official approval record gains `policy` and `compositionHistory` (additive; a record without them loads and routes as before; a mismatching policy is invalid). Item 2: the approval policy now admits a model of an approved provider with its own qualifying evidence without reapproval (a looser approval gate, still bounded by the router's own access, quota, billing, independence and launch gates, which this change does not touch), and a seat that lost its qualification is substituted or blocked. Item 3: route output fields are additive, but `reapprovalRequired` and `decisionClass` change for a superseded seat with no eligible candidate (true to false) and for a lasting loss with an alternative inside the policy (blocked to routed); shared code: resolveRoute, evaluateOfficialApproval, generationExclusions, resolveLineage. Item 6 does not apply (tests pin each rule).
  - Pending (what did not fit, with the reason). (1) Interpretation of "una sola autoridad" (S23): both read one shared module (decisions and definitions); the project router still does not read the official approval record, because the project team and the official team are separate selections and officialTeamRoute already reads it; the owner may want a different convergence. (2) S24 is limited to seats the approval recorded as qualified; an approved seat without recorded qualifying evidence only reports `seatQualification`, and pool members the caller supplies are trusted as before. Applying the re-evaluation to every seat made 153 tests of the neighbour set fail (fixtures whose seats the scorer does not qualify), and the L14 rule "insufficient evidence on approved seats blocks real operation" is an owner decision tied to the 03B accreditation. (3) "Own evidence" is the router's scorer qualification, public intelligence index included (`evidenceKind: indirect`), the same standard stage 02 S4 uses for generation succession; the evidence policy by risk is launch 3. (4) Rule 4 bounded retries are data (`refreshEvidence.maxAttempts`) and the existing manual re-probe; no persisted attempt counter exists. (5) The official approval scope still lists the alternatives of each role next to the policy; evaluation reads the policy for a seat outside them, and the project router takes approved providers from `strategy.structure.teamProviders` (absent: not limited). (6) Quota exhaustion keeps the designed admission reroute and execution incompatibility has no input to distinguish it. (7) The billing family rule (`FRONTIER_CREDIT_FAMILIES`, the well-formed hint id in src/global/catalog/hint-policy.js) still names a family; it is billing policy, not a generation rule, and was not changed. (8) M1: read as "the superseded rows kept by the approved exception were unexplained"; if the owner meant that justified_legacy must not apply on the succession path, that is a policy change, not a correction. (9) A new-provider candidate never reaches the router's rule 2 because the router filters providers outside the approved team earlier; the official approval reports it as `new_provider` (stale). (10) MA59 and MA60 stay open; the effect on a real provider CLI of any of this is unverified (no launch); the full suite and the Engram mirror (`odd/runtime-stage-03/tasks`) belong to the orchestrator.

- 03A-L9 (2026-12-01, records required by the owner in 03A-L7; evidence, not owner text unless quoted).
  - L1 suite backup verified by the owner: ~/kairo-backups/2026-12-01/suite-03A-L1-9656c3683.txt, mode 600, SHA-256 2882bbc355f468bab3618c55f4efa021552ee639242c66e0cbf01d88218c298d (owner: "Respaldo de L1: existe, permisos 600, hash 2882bbc3…298d. Coincide."). This writer did not re-read the file (the backups directory is out of its scope); it keeps the record of the verification. This closes the "Durable copy ... pending with the orchestrator" note of 03A-L6.
  - Launch ledger 03A. Budget 4; used 3 after this retry; 1 left, for launch 3 (authorship, independence, evidence and identity). Entries: launch 1 done (single writer, team-builder claude-sonnet-5-5; about 480k tokens as reported by the subagent harness usage, not further verified); launch 2, Codex attempt, stopped by the Codex usage limit ("You’ve hit your usage limit ... try again at Dec 3rd, 2026 10:44 PM"), 105,645 tokens as reported by the Codex CLI ("tokens used 105,645") in the wrapper output, no code, no tests, no commits, 11 lines of document (this is the uncommitted edit this retry built on); this retry, ledger launch 3 of 4, single writer team-builder claude-sonnet-5-5, delivers launch 2. Tokens of this retry: not observable from inside the session; the parent's harness usage report is the source. Observed quota: the writer received no Pacing line; the readings below are the parent's. Reserves: none observed or set by this writer. Estimates: none made; the launch 1 consumption is historical reference, not an estimate for launch 2 (owner: "Usá el consumo de L1 como referencia histórica, no como estimación del consumo de L2.").
  - Routing incident, mandatory evidence for 03C (coherence of Pacing, Routing and Launch Authority); not fixed in 03A (it belongs to 03C). Requirement locators: odd/tasks/cost-diversified-team.md:130 ("every window (5h + weekly) is paced and the tightest governs") and odd/tasks/team-formation-integrity.md:26 (S14: automatic change between qualified candidates according to the 5 h and weekly windows); src/global/hosts/pacing-context.js:33 labels the Pacing context "advisory; never overrides explicit model choices". Owner: the contradiction between Pacing, Team Routing and admission is "un incumplimiento de un requisito existente de Kairo, no una funcionalidad nueva".
    (a) 11:20:45 local (17:20:45Z). The Kairo prompt hook context nearest that time in transcript 3457b332 is the `hook_additional_context` attachment at line 1286, 2026-12-01T17:20:19.045Z (26 s earlier). Quoted verbatim (the second and third items of its content):

```text
Master Orchestrator (session model)
Team tree | Model (provider) | Now
Design
  Technical Lead | not assigned | waiting until Dec 1 at 1:00 PM
  Explorer | Claude Haiku 5.5 (claude) | routed
Implementation
  Builder | Claude Sonnet 5.5 (claude) | routed
  Documenter | Claude Opus 4.6 (claude) | routed
Quality
  Quality Lead | not assigned | waiting: No role-compatible model is available for Quality Lead. R...
  Security Reviewer | not assigned | waiting until Dec 3 at 10:44 PM
  Test Repro Runner | Claude Haiku 5.5 (claude) | routed
  Reviewer | not assigned | waiting until Dec 3 at 10:44 PM
Delivery
  Deliverer | Claude Haiku 4.5 (claude) | routed
Inline steps run as Orchestrator (session model); delegated steps must use these rows.

Pacing: claude: 5h 23% left (resets 1:00 pm), week 62% left (resets Dec 6) - would sit unused about 84h 7m | codex: 5h 100% left (resets 4:20 pm), week 1% left (resets Dec 3) - would sit unused about 57h 13m | No quota data: opencode-go; next writer team-builder-codex.
```
    At that reading Pacing recommended `team-builder-codex` while the Codex weekly window had 1% left (resets Dec 3) and the tree showed Reviewer and Security Reviewer waiting until Dec 3 at 10:44 PM and Builder routed to Claude Sonnet 5.5.
    (b) 12:10 local, as the owner stated (03A-L7): "A las 12:10 del 2026-12-01 no existía: todos los roles figuraban "not assigned", Builder en espera por la ventana de 5 h de Claude (1%, reset 13:00) y los roles de Codex por su ventana semanal, mientras Pacing seguía indicando `next writer team-builder-codex`." Not re-read by this writer (it is the owner's statement).
    (c) 13:02 local (19:02Z), quoted: "Builder | Claude Sonnet 5.5 (claude) | routed" and "Pacing: claude: 5h 100% left (Reset time unavailable), week 59% left (resets Dec 6) - would sit unused about 72h 57m | codex: 5h 95% left (resets 4:57 pm), week 0% left (resets Dec 3) - would sit unused about 57h 43m | No quota data: opencode-go; next writer team-builder-codex."
    Decision recorded (the owner's rule: "Si Pacing y Routing discrepan, registrá las dos decisiones y usá la ruta solo si satisface todas las restricciones obligatorias."): Pacing recommended team-builder-codex; Routing assigned Builder to Claude Sonnet 5.5. The Codex weekly window is exhausted (0% left), so the Pacing recommendation fails a mandatory constraint; the Routing route satisfies them and is the one used. This retry ran on that route.
  - Accepted corrections. (1) The wording of H1 (the "not even associated" sentence of 03A-L2) is now precise, in place: in pair 1 the candidate had zero worktree kairo.js processes over 2000 ms and 71 over 1000 ms; the 2000 ms bound of H1 is not associated with the 6 candidate failures; the other bounds (1000 ms at register.ts:556-557, 2500 ms at :736, 3500 ms at :671) and H2 were not tested separately; the cause is unconfirmed. (2) The cells T15 to T18 no longer say "No commit authorized": they carry their status and commits.
  - Documentary commit. The owner asked for it directly only if the policy allows it; this document rides with the last commit of the retry, in the same launch (no launch spent only on documentation).
  - Scratch (kept, not deleted; scratch directory /private/tmp/claude-501/-Users-kal-el-Desktop-agentic-harness/3457b332-28cc-43ad-a584-1fd1f7c86932/scratchpad/stage03a-l2/): owner-1886.txt, owner-1886-block.txt, owner-1886-note.txt, plan-2151.txt, hook-1286.txt, hook-1320.txt; base9656.BmPg (git archive of 9656c3683 with a node_modules symlink); state-home.TYqK (copy of the stage 02 state home, mode go-rwx), state-home-dbg.K7qc, state-home-head.XMS1, dbg.W3zV (debug copy of the base), diffhome-base.wrON and diffhome-head.Xfil (differential homes), diff-out-base and diff-out-head, red-approval.Wtgo (RED copy), finalx.* and final/ (final-state backups), hold/, finals.json, split.py, jdiff.py, run-diff.sh, fake-clock.mjs, trap-allow-git.mjs, probe-f5.mjs, probe-weak.mjs, replay-base-Architect.json, replay-head-Architect.json, red-generations.tap, red-rules-authority.tap, red-approval-policy.tap, neigh-base-1.tap, neigh-head-1.tap, neigh-head-2.tap, neigh-head-3.tap, neigh-head-final.tap, tmp/.
- Next step (03A): the orchestrator runs the full suite once against the known set, backs it up, updates the Engram mirror and continues with launch 3 (authorship, independence, evidence and identity) under the budget (1 left); checkpoint of 03A and stop. 03B is not authorized.

- 03A-L10 (2026-12-01, 03A launch 3 delivered; the last launch, no retry; single writer, team-builder claude-sonnet-5-5; worktree runtime-stage-03, branch integration/runtime-stage-03, base 4a69cf808; commits a7a058448, d694c7994, 12e668aa5, c9bf6936e, 8caa63c8d, 778739594 plus this document). No provider CLI launched, no inference, no probe, no review, no push, no global install, aptitude-run and verify-access not run, full suite not run, register.ts and project-router.js untouched. Specs covered: S29, S30, S31, S32, S33, S34. Tasks covered: T19 to T25. Test runner: `node --import ./test/helpers/test-isolation-preload.mjs --test FILE`.
  - Guarantees NOT accredited. MA59 and MA60 stay open. The tests of this launch are fixture tests in isolated homes with injected readers: they do not prove the operational guarantees of MA59 and MA60 (the fail-open of authorization checks on timeout and the surviving processes after `bounded()`), and no guarantee of this launch that depends on the branches those findings affect (the hook paths of integrations/claude-code/kairo-router/hooks/register.ts) is declared accredited. Each new test file of this launch carries that sentence in its header (test/l3-*.test.js).
  - Method note. Each unit wrote its test first and observed RED on the previous code: a missing export fails the whole file at link time (SyntaxError "does not provide an export named ..."), so that is the RED of the exports (unit 1: CONFIRMING_SERVED_SOURCES, unit 2: effectiveReviewRisks, unit 3: checkReviewerAvailability, unit 4: REVIEW_EXCEPTION_CONDITIONS, unit 5: LAUNCH_IDENTITY_KEYS); unit 6 had no new export, so its RED is behavioral (7 of 10 tests failed: five denials and two previous-behavior pins on the missing `implicitRisks` fact), and its first GREEN attempt failed 5 tests because a closed answer still carried a task id (see unit 6). Unit 3 RED was also re-observed against a stash of the previous route-substitution.js (SyntaxError). Each unit also carries one previous-behavior test for the code it touches.
  - Unit 1 (T19, S29; a7a058448). src/global/team/model-identity.js: `CONFIRMING_SERVED_SOURCES` (provider_output, bridge_receipt, claude_stream_multi_source), `OBSERVED_SOURCES` (adds requested_echo), `servedIdentityOf(row)`: a served model exists only when `observedSource` is a confirming source; a ledger `observedModelId` without it is what the process reported, never what the provider served. src/global/team/launch-ledger.js: the optional additive column `observedSource` (fixed vocabulary) and `authorFacts(launchRow, rows)` (provider, requested model, effort, reported model, served model of one execution; the outcome of the same execution is read, never another execution's). src/global/team/task-authorship.js: each writer carries `requestedModelId`, `effort`, `reportedModelId`, `servedModelId`, `servedIdentity`; a trace-only writer carries the requested model only (the trace row names no effort, reported or served model: its effective launch holds the requested model); `authorshipGaps(authorship)` (the one vocabulary of reasons an authorship is incomplete) and `effectiveAuthors(authorship)` (every writer plus the providers of related writing anomalies, `complete` and `gaps`). The top-level shape of readTaskAuthorship is unchanged (the existing deepEqual tests still pass). RED: test/l3-authorship.test.js SyntaxError at link (CONFIRMING_SERVED_SOURCES); GREEN 11/11. Existing: task-authorship 35/35, model-identity 10/10, team-launch-ledger 21/21, launch-ledger 15/15, task-governance 46/46.
  - Unit 2 (T20, S30; d694c7994). src/global/intelligence/role-registry.js: `implicitRisks: ["security"]` on the Security Reviewer entry (no other role) and `implicitRoleRisks(role, registry)`. src/global/team/route-substitution.js: `effectiveReviewRisks({ role, risks })` is the union of the role's implicit risks and the caller's, so the caller cannot lower it; `reviewIndependenceDecision` takes `role` and, with a cross-provider risk (security, authorization, concurrency, implicit or explicit) and no recorded author, answers `accepted: false, reasonCode: author_required` instead of `no_recorded_author`; with no such risk `no_recorded_author` is accepted as before. src/global/team/task-governance.js: `evaluateReviewAdmission` returns WAIT for a role with an implicit cross-provider risk when `authorshipGaps` is not empty (adds `implicitRisks` and `authorshipGaps` to its answer); `computeTaskState` reads its holds from the same `authorshipGaps` (same strings, same order). RED: test/l3-role-risk.test.js SyntaxError at link (effectiveReviewRisks); GREEN 10/10. Existing: stage02-u4-independence 8/8, route-substitution 62/62, task-governance 46/46, role-registry-v2 20/20, project-router 32/32. Gap: src/global/team/project-router.js (outside the allowed surfaces) calls reviewIndependenceDecision without the role, so the router path does not yet apply the implicit risk; that wiring is pending.
  - Unit 3 (T21, S31; 12e668aa5). src/global/team/route-substitution.js: an author is every model its execution may have run (model id, requested, reported, served): a reviewer matching any of them is the author (`insufficient`), for every author of the change, not per team; `reviewIndependenceDecision` takes `authorsComplete` (default true): an incomplete authorship cannot certify a cross-provider review (`authors_incomplete`; self review still wins); `checkReviewerAvailability({ candidates, reviewers, risks, role, alternativeAllowed })` is the pure check composition calls before distributing critical writes (a write is critical when the task risk or the role's implicit risk requires another provider; a reviewer with `available: false` never counts; a non-critical write is distributed unchecked). RED: test/l3-independence.test.js SyntaxError (checkReviewerAvailability) on the stash of the previous module; GREEN 11/11. Existing: stage02-u4-independence 8/8, route-substitution 62/62, project-router 32/32. Gap: the check is not wired into the composition inside project-router.js (outside the allowed surfaces); the caller of reviewIndependenceDecision there does not pass `authorsComplete` either.
  - Unit 4 (T22, S32; c9bf6936e). Policy defined, not consumed yet. src/global/team/codex-provider-evidence.js: `describeCodexPass(evidence, { behavior })` reads a pass as four separate facts: provenance (`rollout_linked`, `unlinked` or `untrusted`; `providerVerified` stays false while provider credit is disabled), observed behavior (`passed`, `failed`, `not_observed`), identity (basis `requested_echo` only when the rollout is linked and a model was requested, else `none`; `servedModelId` always null, `confirmed` always false; a forged servedModelId or modelVerified changes nothing) and aptitude (`attributableToModel` always false, reason `identity_unconfirmed`). Codex CLI 0.172.0 exposes no served-model field (T2), so requested_echo is the only identity evidence and it is never a confirmed served identity. src/global/intelligence/role-aptitude-evidence.js: `REVIEW_EXCEPTION_CONDITIONS` (verifiedProvider, knownAuthorship, independentContext, readOnlyPermissions, exactCommit, reproducibleFindings) and `evidencePolicy({ role, responsibility, risk, effects, identity, provenance, conditions })`: a confirmed served identity is admitted as aptitude evidence; an unconfirmed pass never qualifies a model and is admitted only as read-only evidence of an independent code review (owner decision D3 of 15:43Z), with a linked provenance, a risk below high (a role with an implicit risk counts as high: the caller cannot lower it) and every condition true; operational accreditation, effects beyond read-only and unknown responsibility, risk or effect need the confirmed identity. The conditions are caller declarations: the policy can only deny, and `verifiedProvider` cannot be true for Codex today because provider credit is disabled. `identityPermitsApproval` and `identityAdmitsOperationalProof` are unchanged. RED: test/l3-evidence-policy.test.js SyntaxError at link (REVIEW_EXCEPTION_CONDITIONS); GREEN 12/12. Existing: codex-provider-evidence 56/56, role-aptitude-evidence 23/23, role-aptitude-claude-identity 36/36, role-aptitude-identity 20/20, role-aptitude-state 16/16, role-aptitude-selection 13/13. The Codex probe campaign stays unauthorized (owner item 4 of 15:43Z); this policy only defines what a pass would be worth.
  - Unit 5 (T23, S33; 8caa63c8d). src/global/team/model-identity.js: `LAUNCH_IDENTITY_KEYS` and `launchIdentities({ requested, authorized, dispatched, reported, served })` keep five separate identities (an equal id in two states proves nothing about a third; served is confirmed only by a confirming source; requested_echo never confirms it; a missing piece is null or empty), and `identitiesFromEffectiveLaunch(record, ledgerRow)` reads them from a kairo.effective-launch/v1 record (which still names no served model) and the ledger row of the same execution. RED: test/l3-identities.test.js SyntaxError at link (LAUNCH_IDENTITY_KEYS); GREEN 6/6. Existing: model-identity 10/10, model-identity-equivalence 12/12.
  - Unit 6 (T24, S34; 778739594). src/global/team/launch-decision.js: `roleFacts` gains `implicitRisks`; `readIdentityStatus` reads a linked task as `task_unreadable` when the role is a review role with an implicit cross-provider risk and `authorshipGaps` is not empty (unknown writer, no writer, truncated or lost window, related anomaly). The matrix is unchanged: that state is the existing row P5 (deny, ADMISSION_UNAVAILABLE). No new row, so the hook copy of the matrix is not affected. A second correction, found by the RED run: a `task_unreadable` answer used to keep the task id when the authorship window was unreadable, which the directive validator rejects ("identity task id without a linked identity"); a closed answer now carries no task id, and the directive built for it validates. A role without the implicit risk keeps the answer it had (pinned for Reviewer and Builder on the same incomplete authorships). RED: test/l3-closed-guarantees.test.js, 7 of 10 failed (the five denials and two previous-behavior pins); GREEN 12/12 after the task id correction (the first GREEN attempt failed 5 tests on it). Existing: launch-decision 5/5, exec-route-gate-repro 11/11, official-team-routed 29/29, task-governance 46/46, default-team-bootstrap 52/52, governed-first-run 10/10, admission-isolated-activation 5/5. Gap: the hook (register.ts) still allows on a timeout (MA59, MA60 open); this guard closes the core decision only.
  - Risk: items 2 and 3. Item 2 (security): the admission gate and the launch decision now deny a role with an implicit security risk on an unrecorded authorship, and review independence refuses an unrecorded author for a cross-provider risk. Item 3 (contracts others consume): `reviewIndependenceDecision` gains a reason code (`author_required`, `authors_incomplete`), `readTaskAuthorship` writers gain fields, the ledger gains an optional column, `evaluateReviewAdmission` gains two fields, and a closed launch answer no longer carries a task id (the directive validator already required that). Shared code: reviewIndependenceDecision (called by project-router.js without the new parameters, so its answers there are unchanged), readTaskAuthorship (task-governance, default-team-bootstrap, launch-decision), computeTaskState (same holds). Item 6 does not apply (each rule is pinned).
  - Known failure, not caused by this launch: test/role-registry.test.js "S41 all team and strategy outputs equal the pre-refactor golden" fails on the base and with these changes (the known set of runtime-stage-02.md:577; it is in 03A-L8's list).
  - Findings of the day (series continues after MA60; the checked set is every odd/tasks/*.md of this worktree, the main worktree and the sibling worktrees: MA60 is the highest).
    - MA61 (priority anomaly for 03B): nine pools composed only of opencode-go. A pool with a single provider cannot satisfy independence or provider diversity; it is carried to 03B as a priority item. Detail and evidence: pending consolidation by the checkpoint session (this writer only received the statement).
    - MA62: Codex models are excluded from Builder. Recorded as a finding; its handling is not decided in this launch (statement received, no evidence re-read by this writer).
    - MA63 and MA64: two continuity gaps, accepted by the owner, both go to 03C (coherence of Pacing, Routing and Launch Authority, with the routing incident of 03A-L9). Their individual descriptions are pending consolidation by the checkpoint session.
  - Records of the day (not findings numbered here; each is pending consolidation by the checkpoint session, this writer received the statement only): entitlement renewal with simultaneous expiry; Builder recovery; automatic refresh; the unauthorized documentary launch (an execution of documentation that was not authorized; counted in the budget, below); launch accounting (below).
  - Entitlement maintenance operation, recorded SEPARATELY from aptitude probes: variant 1, claude-sonnet-5-5, run from the owner's terminal, result `allowed` at 2026-12-01 17:10 CST. It is a maintenance operation of the entitlement, not an aptitude probe: aptitude probes run stay 0 and no aptitude evidence was recorded from it.
  - Launch accounting (owner budget, as stated to this writer: max 5; 4 consumed before launch 3; 5 of 5 with launch 3). Development launches: launch 1, the launch 2 Codex attempt (stopped by the usage limit), the launch 2 retry and launch 3 = 4. The unauthorized documentary execution = 1 (counted in the budget, not a development launch, not authorized). The exceptional entitlement renewal = recorded separately above, not a development launch and not an aptitude probe. 4 before launch 3 and 5 of 5 with it: none left. The Pacing, Routing and Launch Authority coherence incident of 03A-L9 stays in 03C. The decomposition above is this writer's reading of the instruction; the checkpoint session reconciles it with the owner's own count.
  - Pending items of 03A-L8 (1 to 9, and 10) are NOT declared resolved by this launch. Pending 3 ("the evidence policy by risk is launch 3") now has a definition (unit 4) and is not closed: the policy has no caller yet and nothing consumes it. Pending 1, 2, 4, 5, 6, 7, 8, 9 are untouched.
  - Pending (what did not fit or lies outside the surfaces, with the reason). (1) project-router.js does not pass `role` or `authorsComplete` to reviewIndependenceDecision and does not call checkReviewerAvailability: outside the allowed surfaces; the implicit risk, the effective-author independence and the reviewer availability check apply wherever a caller supplies them (admission gate, launch decision) and not yet in the router's own composition. (2) The hook (register.ts) is untouched: MA59 and MA60 stay open. (3) Nothing consumes evidencePolicy or describeCodexPass yet. (4) A ledger writer that records `observedSource` does not exist: the CLI options of record-launch and record-outcome still pass no `--observed-source`, so on real data every served identity is `unconfirmed` (the safe answer). (5) A real-data check of the authorship fields was not run (no launch, no state copy). (6) Docs outside this document (help text of the commands) were not changed: no command or option was added or changed.
  - Scratch: none created outside the temp directories of the tests (each test creates and removes its own).
- Next step (03A): the orchestrator runs the full suite once against the known set, updates the Engram mirror, consolidates this checkpoint (accounting, MA61 to MA64 descriptions, the records of the day) and closes 03A; 03B is not authorized.

- 03A-L11 (2026-12-01, 03A launch 4 delivered; ledger launch 6 of 6, the last of the owner-extended budget, no retry; single writer, team-builder claude-sonnet-5-5; worktree runtime-stage-03, branch integration/runtime-stage-03, base 95d31f5ca; commits 701f1fd5b, 43c808a85, 3966e5ce3, d90f7e7ca, 023b784a9, a3c53dc97, 6ba6a4c8b plus this document). No provider CLI launched, no inference, no probe, no review, no push, no global install, aptitude-run and verify-access not run, `kairo team route --refresh` not run, full suite not run (the orchestrator runs it once), register.ts untouched. Specs covered: S29, S30, S31, S32, S33, S34. Tasks covered: T26 to T32 (the wiring of T19 to T24). Test runner: `node --import ./test/helpers/test-isolation-preload.mjs --test FILE`.
  - Guarantees NOT accredited. MA59 and MA60 stay open. The tests of this launch are fixture tests in isolated homes with injected readers (and one real ledger in an isolated home): they do not prove the operational guarantees of MA59 and MA60 (the fail-open of authorization checks on timeout and the surviving processes after `bounded()`), and no guarantee of this launch that depends on the branches those findings affect (the hook paths of integrations/claude-code/kairo-router/hooks/register.ts) is declared accredited. Each new test file of this launch carries that sentence in its header (test/l4-*.test.js).
  - Method note. Each unit wrote its test first and observed RED on the previous code: a missing export fails the whole file at link time (SyntaxError "does not provide an export named ..."), so that is the first RED of units 1, 4 and 5; units 2 and 3 had no new export and their RED is behavioral. Each unit also carries previous-behavior tests for the code it touches. `test/l4-world.test.js` holds the shared fixtures and no test (node counts the file as one pass).
  - Unit 1 (T26, S29, S31, S33; 701f1fd5b). src/global/team/default-team-bootstrap.js: `effectiveAuthorsOf(authorship)` (the effective authors of task-authorship.js `effectiveAuthors`, each with `provenance`: the ledger or trace source of the writer and whether its served identity is confirmed; a related anomaly carries provider only) and `readEffectiveTaskAuthors` (read-only, null with no task id, an unreadable authorship is `{ authors: [], complete: false, gaps: ['authorship_unreadable'] }`, never "no author"); `readBootstrapAuthors` returns the same record as `effective` and `bootstrapRouteArgs` hands it on. src/global/team/routing-input-cache.js (`team route`) and src/global/team/service.js (conversation route) pass it as `effectiveAuthors` for a linked task under an applicable gate. src/global/team/project-router.js: the independence decision runs on the effective authors (every model an execution may have run counts: requested, reported, served); the route carries `authorship` ({ complete, gaps, authors }) only when the authors matter (a cross-provider risk, or an authorship that is not complete), so a complete route with no critical risk is unchanged. A latent gap found by the RED run and fixed here: the independent-review pool was rebuilt from the approved model without the independence refusal, so a model the work was authored by could re-enter through `pool` (finding MA65, below). RED: test/l4-authorship-route.test.js SyntaxError at link (readEffectiveTaskAuthors); then two behavioral failures (a self-review reviewer still routed; `team route` carried no authorship); GREEN 6/6. Existing: neighbour set unchanged against the base.
  - Unit 2 (T27, S30, S31, S34; 43c808a85, plus the composition-level correction in 6ba6a4c8b). src/global/team/route-substitution.js: `reviewIndependenceDecision` defaults `authorsComplete` to false (with no information, authorship is NOT complete); a cross-provider risk with an incomplete authorship answers `authors_incomplete` (the alternative level keeps `independence_required` as the stricter reason; self review still wins); `authors_incomplete` and `author_required` join the reason-code vocabulary of the route substitution record. src/global/team/project-router.js: the router passes `role` and `authorsComplete` to the decision. Completeness is a fact of the authorship and never a caller parameter (the route takes no `authorsComplete` input): the supplied effective authorship states it; recorded provider authors are complete when no writer is unidentified; the presumed Builder seats are the composition's own authors, because a route asked with no task identifies no change (the launch decision of L3 unit 6 closes on the real authorship at launch). A cross-provider risk, the caller's or the implicit risk of the role (`effectiveReviewRisks`, which the caller cannot lower), refuses every reviewer when the authors are unknown, lost or incomplete; with no author at all it refuses (`author_required`) only for an identified change (an effective authorship was supplied). team route reads the authorship also for a role or risk that requires it, an unreadable authorship is incomplete, and the wait answer names the incomplete authorship. RED: test/l4-closed-route.test.js, 5 of 6 failed on the code of unit 1; GREEN 6/6 and 7/7 with the composition-level test. The composition-level correction (6ba6a4c8b) was found by the wider neighbour run: every Security Reviewer route over a team with no Builder seat had closed (7 existing tests); its test was written first (RED: the Security Reviewer with no Builder seat did not route on the previous code), GREEN 7/7.
  - Unit 3 (T28, S31, S34; 3966e5ce3). src/global/team/project-router.js `guardCriticalWrite`: before a write whose risk requires another provider is assigned, the router calls `checkReviewerAvailability` with the routed writer, the available review seats of the approved team (hydrated from the evidence catalog and judged by the existing `routableAlternative` access predicate) and every effective author of the change; with no available, independent reviewer the policy does not degrade: `WAIT_FOR_PROJECT_TEAM`, `blockedReason: no_independent_reviewer`, nothing substituted, `reviewAvailability` on the record (also recorded when the check passes). src/global/team/route-substitution.js: `checkReviewerAvailability` accepts `authors` and `authorsComplete` (an unstated completeness is not complete; without `authors` the planned writer is the sole author, as in L3, so its existing tests are unchanged). A write with no critical risk is routed exactly as before. RED: test/l4-critical-write.test.js, 7 of 8 failed; GREEN 8/8.
  - Unit 4 (T29, S32; d90f7e7ca). One authority. No second policy was created: src/global/intelligence/role-aptitude-evidence.js `roleEvidenceFacts(role)` (the facts of the L3 `evidencePolicy`, read from the role registry only: effects, responsibility, risk; the caller never supplies or lowers them), `aptitudeEvidenceStatement(role)` (the L3 `evidencePolicy` answered on those facts, for a confirmed pass and as the ceiling for an unconfirmed one) and `withAptitudeEvidence(policy)` (adds the statement to the verdict of the existing seat policy, which default-team-bootstrap.js line 165 and default-preset.js line 655 already call). src/global/team/default-preset.js wraps `createEvidencePolicy` at its one construction point. The seat verdict keeps its own tier, confidence and sources: no tier, seat or ranking changes (pinned). RED: test/l4-evidence-authority.test.js SyntaxError at link (aptitudeEvidenceStatement); GREEN 5/5.
  - Unit 5 (T30, S32; 023b784a9). src/global/intelligence/role-aptitude-offline.js: each role of the offline coverage carries `evidence` (the statement) and the coverage names the policy; `evidencePolicy.final` stays false (the plan is a planning statement; nothing here finishes the policy, no probe runs). RED: test/l4-evidence-consumers.test.js SyntaxError at link on the previous code; GREEN 1/1.
  - Unit 6 (T31, S29, S33; a3c53dc97). test/l4-identities-route.test.js over a real ledger in an isolated home and the public functions: a requested_echo row and a row with no observedSource give an author with no served model and `servedIdentity: unconfirmed` (the source is never invented); only a confirming source of the same execution makes a served model, with the requested and reported ids beside it; a reported model that is not confirmed as served still counts as the author against a reviewer. These tests passed at first run on the code of units 1 to 3 (they pin the whole chain); against the base 95d31f5ca the file fails at link (SyntaxError, readEffectiveTaskAuthors), observed in the scratch copy. Authorized and dispatched are not author facts (the ledger rows hold no such field), so the route record carries requested, reported and served only; the five identities of one launch stay in model-identity.js `launchIdentities` (L3).
  - Verification commands (all foreground, observed): the focused files test/l4-authorship-route.test.js 6/6, l4-closed-route.test.js 7/7, l4-critical-write.test.js 8/8, l4-evidence-authority.test.js 5/5, l4-evidence-consumers.test.js 1/1, l4-identities-route.test.js 4/4, l4-world.test.js (no tests). The neighbour set (project-router*, route-substitution, official-team-routed, default-team-bootstrap, task-governance*, launch-decision, stage02-u4-independence, role-aptitude-*, team-default-evidence, aptitude-plan-offline, routing-input-cache*, team-service*, exec-route-gate-repro, governed-first-run, admission-isolated-activation, l3-*, task-authorship): 756 tests, 750 pass, 6 fail (list below). The wider set of every test file that mentions readTeamRoute, resolveProjectRoute, createConversationService, buildDefaultPreset or aptitude-plan (127 files): 2287 tests, 6 fail (the same list, minus the two l3 ones that are not in that set).
  - Differential check (regression requirement). A copy of the base commit 95d31f5ca in a scratch directory (git archive, never committed): /tmp/kairo-l4-base-oNaEz2 (with a symlink to the worktree node_modules). The same script (/tmp/l4-probe/compare.mjs) ran 12 pure `resolveProjectRoute` scenarios and 6 `readTeamRoute` scenarios (Reviewer, Builder, Documenter, Explorer; no task, a task under an active gate with complete authorship, a risk that is not cross-provider, provider-recorded authors with no unidentified writer, a supplied complete effective authorship, a zero-quota Builder) against both trees and compared the JSON of the whole route: IDENTICAL (diff empty, 52866 bytes each). With complete authorship and no critical risk the route output is the output at 95d31f5ca.
  - Failing commands, none introduced silently. (1) Pre-existing at the base (the same names fail at 95d31f5ca in the scratch copy): test/role-aptitude-adaptive-plan.test.js "valid Builder evidence is reused: no new probe for it, stage 1 chosen by criteria with a justification"; test/role-aptitude-port.test.js "buildAiTeam empty owned evidence equals absent options with a catalog-only identity" and "buildEfficientTeam empty owned evidence equals absent options with a catalog-only identity"; and, in the wider set, "verify-access prints the cause of an inconclusive Claude probe only when present" and "e2e claude read-only: exact wrapped launch, containment args, no write flags; standard launch unchanged". test/role-registry.test.js S41 (known, 03A-L8) was not run here. (2) Caused by the owner-mandated default of `authorsComplete` (false), outside the allowed surfaces, NOT edited: test/l3-independence.test.js "previous behavior holds: authorsComplete defaults to true and legacy author rows without extra identities keep their levels" (it pins the old default); test/l3-role-risk.test.js "the alternative level stays refused for the implicit risk even when the caller passes no risks and allows it" (its Security Reviewer preferred-level assertion assumed a complete authorship by default); test/stage02-u4-independence.test.js "RED insufficient is never accepted; alternative only where the approved policy and the task risk allow it; each refusal states its reason" (its preferred-level security assertion assumed the same default). Each now needs `authorsComplete: true` in its call or an updated expectation, by an authorized writer.
  - Risk: items 2 and 3. Item 2 (security): a cross-provider-risk review and a critical write now close on an unknown, lost or incomplete authorship and on the absence of an available independent reviewer; `authorsComplete` is not a caller parameter. Item 3 (contracts others consume): `reviewIndependenceDecision` changes its default (callers: project-router.js; three existing tests pin the old one), `checkReviewerAvailability` gains optional parameters, the reason-code vocabulary gains two codes, the route record gains `authorship` and `reviewAvailability` (additive, present only when the authors matter or a critical write is checked), `readEffectiveTaskAuthors` is new and `readBootstrapAuthors` gains `effective`. Shared code: `reviewIndependenceDecision`, `resolveRoute`/`resolveProjectRouteOnce`, `readTeamRoute`, the conversation service route, `createEvidencePolicy` consumers (verdict gains `aptitude`). Item 6 does not apply (each rule is pinned).
  - Findings of the day (series continues after MA64; checked set: MA64 is the highest in the L10 entry). MA65: in resolveRoute the independent-review pool was rebuilt from the approved model without the independence refusal (`independent` branch, `pool = (...).filter(independentAllowed)`), so a candidate refused as a self review could be re-selected by the band yield; reachable only when the effective authors differ from the Builder seats; fixed in unit 1 (a refused candidate no longer re-enters), pinned by test/l4-authorship-route.test.js. MA59 and MA60 stay open; MA61 to MA64 are untouched.
  - L3 timing note (owner condition). L3 (03A launch 3, commits a7a058448 to 95d31f5ca) was launched before the 18:00 reset, which breaks the condition the owner stated for launching again (as recorded in the launch 4 instruction; the owner's own wording of the condition is not in this document and is not quoted here). L3 finished well (its six units, RED then GREEN, and this launch built on them), and no consequence of the early launch was observed by this writer; the break is recorded as such, not as a justified exception.
  - Pending items (new in this launch, none declared resolved). P1. Incorrect ledger attribution: the orchestrator's launch 4 instruction records that the launch ledger attributes launches incorrectly; this writer received that statement only and did not inspect or alter any ledger (no real ledger was read; the tests use isolated homes). Detail and evidence belong to the checkpoint session. P2. No per-worktree attribution: `grep -i worktree src/global/team/launch-ledger.js src/global/team/task-authorship.js` finds nothing, and both read rows by (home, projectRoot, taskId), so a row carries no worktree field and a launch from a worktree is distinguishable only by its own project root path; authorship for a task worked from several worktrees of one repository is therefore not attributable per worktree. Not changed here. P3. Consumers outside the allowed surfaces and not wired: the official-team route (`officialSelectionRoute` and `officialTeamRoute` still use provider-level `excludedProviders`), the callers of `evaluateReviewAdmission` for `team exec` and verdicts (task-governance.js), the launch decision (launch-decision.js reads `excludedProviders` and the L3 `authorshipGaps` only; it does not read `reviewAvailability`), the hook (register.ts, MA59 and MA60), `role-aptitude-selection`/probe modules and the operational admission of an aptitude pass (nothing consumes the evidence policy to admit or refuse a pass; the statement is information), and the CLI writers of `observedSource` (still absent, so every served identity on real data is unconfirmed, the safe answer; L10 pending 4). P4. Presumed Builder authors are treated as complete for a route asked with no task (composition level); the owner may want the stricter reading (then a security review route with no task would always wait). P5. The evidence policy does not change any tier or seat (a seat verdict keeps the seat policy's own tier): whether it should, and the mapping of registry traits to its risk and responsibility vocabulary (`roleEvidenceFacts`, this writer's reading), are owner decisions tied to 03B; `evidencePolicy.final` stays false. P6. The reviewer set of the critical-write guard is the review seats of the approved team judged by the access predicate (eligibility, entitlement, billing); quota windows beyond what eligibility already records are not read there. P7. The three existing tests listed above pin the old default and need an authorized update. P8. A real-data check of the authorship fields was not run (no state copy, no launch). P9. Help text and docs outside this document were not changed: no command or option was added or changed; the route record fields are additive. Pending items 1 to 10 of 03A-L8 and 1 to 6 of 03A-L10 are NOT declared resolved by this launch, except that L10 pending 1 (project-router.js did not pass role or authorsComplete and did not call checkReviewerAvailability) is now wired for `team route` and the conversation service (not for the official-team route, P3).
  - Scratch (created by this writer, outside the worktree, left for the parent to remove): /tmp/kairo-l4-base-oNaEz2 (copy of 95d31f5ca), /tmp/l4-probe (comparison script, outputs and debug scripts), /tmp/l4-scratch-path.txt. The tests create and remove their own temporary directories. No other session's file was touched.
- Next step (03A): the orchestrator runs the full suite once against the known set and the three tests of P7, backs it up, updates the Engram mirror (`odd/runtime-stage-03/tasks`), consolidates this checkpoint (accounting, MA61 to MA65, P1 and P2) and closes 03A; 03B is not authorized.
- 03A-L12 (2026-12-02, 03A corrective launch delivered; budget launch 7 of 7, owner-extended, no retry; single writer; base 6de641522). Test-only patch, no change under src/ (`git diff --stat 6de641522 -- src` is empty). `reviewIndependenceDecision` keeps `authorsComplete` false by default. P7 closed: test/l3-independence.test.js (obsolete expectation: the test pinned the old default; it now asserts `authors_incomplete` when completeness is unstated and `preferred_level` when it is stated), test/l3-role-risk.test.js line 55 and test/stage02-u4-independence.test.js line 74 (incomplete fixtures: one known author, now stated complete). Three calls gain `authorsComplete: true`; no other call changed. Verification: the three files [11/11, 10/10, 8/8], test/l4-closed-route.test.js [7/7], test/l4-critical-write.test.js [8/8]; the full suite was not repeated (owner decision: test-only patch in three files that no other test imports). Owner decision on P4 (2026-12-02): planned authors (the presumed Builder seats of a composition with no task) may be used for planning and for evaluating compositions; they are not evidence of effective authorship and must not authorize a real critical review. Not implemented in this launch; P4 stays pending with that reading. Still open and unchanged: the explicit task risk (no production caller supplies `reviewRisks`), the critical-write guard (exercised by fixtures only), the evidencePolicy consumers, observedSource, MA59, MA60, the independent review, the operational accreditation and the pending verdicts. Commit: the commit that holds this entry.
- Next step (03A): the owner evaluates this checkpoint; no further 03A launch is authorized and 03B is not started.
- 03A-L13 (2026-12-02, 03A isolation correction of the R2 blocker, one writer, no retry, base 624e4e13e). Finding R2: writes inside an isolated home followed symlinks and hard links out of it (isolatedHarnessScope refused `.harness` only when it resolved to the real one; `activateIsolated` wrote under `.harness/sessions/PROJECT_KEY` through any directory link; the marker and the candidate shim used `mkdirSync`, `writeFileSync` and `chmodSync` on paths; runtime writers under `.harness` followed links the same way). Changes A to D. A: `isolatedHarnessScope` refuses a `.harness` that exists and is not a plain directory (lstat), new code `HARNESS_DIR_LINKED` = `harness_dir_not_plain`, checked after every existing code. B: `assertHarnessTreeSafe(scope)` in `isolated-scope.js` walks `.harness` with lstat and throws `IsolatedScopeError` on a symlink (`harness_tree_symlink`), a regular file with more than one link (`harness_tree_hard_link`), an uninspectable entry (`harness_tree_unreadable`) or more than 20000 entries (`harness_tree_too_large`); it runs in `activateIsolated` after the scope check and before any write (the preview included) and in `isolatedHostScope`, so every isolated launch runs it before spawn. C: `writeFileInScope(scope, target, content, mode)` (target inside `harnessDir`; every directory on the way must be plain, a missing one is created 0700; an existing symlink, directory or multi-link target is refused; publish by temp file O_EXCL then rename, mode set on the descriptor, never chmod on a path). `writeIsolatedHomeMarker` (0600) and `ensureCandidateShim` (0700) use it; the shim is kept untouched only when it is already a plain single-link 0700 file with the same content. Deviation from the brief, stated: both callers and `buildClaudeLaunch` are synchronous, so `writeAtomicFile` (async) cannot be called from them; `write-atomic-json.js` gains `writeAtomicFileSync` (same temp, O_EXCL, fsync, rename shape) and `writeAtomicFile` gains an optional `deps.mode` (default 0o644, nothing else changed). The no-follow pattern of `review/review-fs.js` (lstat, refuse symlink and non-regular, then bind) was read and followed. D: a plain isolated home keeps the shim content, the modes (directory 0700, shim 0700, marker 0600) and the return values. Tests (ten): 1 `.harness` symlink, scope refuses; 2 activation with `--yes` and the interactive seam, `.harness` linked, refuses; 3 `.harness/sessions` symlink, activation refuses; 4 `.harness/sessions/PROJECT_KEY` symlink, activation refuses; 5 `candidate-bin` symlink, `buildClaudeLaunch` throws; 6 shim symlink to an outside file, throws; 7 shim hard link to an outside file, throws; 8 marker symlink and hard link, throws; 9 symlink at `.harness/x/y` under a marked home, `isolatedHostScope` throws; 10 plain home positive regression. Each refusal test asserts the outside target is unchanged (bytes, mode, listing). RED on the base code: tests 1 to 4 failed by assertion (test 1: the scope code was not `harness_dir_not_plain`; tests 2 to 4: the activation exit code was not 1 and the outside directory was written), tests 5 to 9 failed with "Missing expected exception" (the launch, the shim and the marker wrote through the link); test 10 passed before and after as designed. GREEN: `a1-host-isolation` and `admission-isolated-activation` 22 of 22. Eight neighbour files (claude-write-containment, readonly-claude-sandbox, claude-execution-adapter-safe-mode, exec-credential-isolation, stage02-u5-directions, readonly-containment, provider-env-adoption-launch, claude-subscription-execution): 216 of 219, the three failures (`run supervisor strips billing variables ...`, `run supervisor refuses an adapter whose id is not a known provider ...`, `e2e claude read-only: exact wrapped launch ...`; cause: the `claude` binary is not on PATH here) fail identically on the base commit. Differential check of `writeAtomicFile` (default call, replace, JSON, text, `createExclusive` EEXIST) against a copy of the base in a `mktemp -d` directory: identical content, mode 0644 and listing. Residual, left open: a same-user process swapping a directory for a symlink between the check and the write (Node has no openat); writers outside the helper (the ledger append and the traces under `.harness`) are covered only by the tree walk before activation and before each isolated launch plus the static scan, not by a per-write check. The independent recheck is pending, no isolated activation is allowed before it passes, and MA59 and MA60 stay open. Risk: item 2 (security guard) and item 3 (`writeAtomicFile` gains an optional parameter).
- Next step (03A): recheck of 03A-L13, limited to this blocker and the Area E items without a direct test; no isolated activation and no 03B before it passes.
- 03A-L14 (2026-12-02, 03A second isolation correction of the R3 blocker, one writer, no retry, base 946c5a1ad). Findings R3: (1) the tree walk ran only inside the Claude adapter buildLaunch, after startRun had written the grant, run record, started event, handoff, run state and supervisor lock, and team exec started the catalog and `codex login status` processes before authorizeLaunch; (2) a Codex launch from a marked home never ran the walk; (3) a marker that is a dangling symlink read as no marker (ENOENT) and a `.harness` linked to a directory without a marker read as an unmarked home; (4) nothing required isolation once the marker was gone; (5) writeAtomicFile and writeAtomicFileSync unlinked the temp path after an EEXIST open, deleting a file they did not create; (6) ensureCandidateShim kept a shim without checking its directory and compared only mode & 0o777. This rejects static links; it is not a sandbox.
  Changes. A: one exported `isolatedLaunchScope(homeDir, options)` in isolated-scope.js (null for the real account home through realAccountHome and the realHome seam, otherwise isolatedHostScope with HARNESS_HOME set to that home; no second validator), called at exactly four entries: first statement of runCli (home from resolveHomeDir, before the test shortcut and parseArgs), first statement of startRun (before admitRunLaunch), runTeamExecCli right after `homeDir = deps.homeDir ?? resolveHomeDir()` (before readNegotiationRequired), first statement of supervisePreparedRun (before consumeRunHandoff); the adapter-level call stays as the last check before the spawn. B: in a home that is not the real account home isolatedHostScope lstats `.harness` (absent: null; not a plain directory: harness_dir_not_plain) and the marker (ENOENT: null; a symlink, a dangling one included, a directory or a file with more than one link: new code marker_not_plain); assertHarnessTreeSafe takes an optional walkLimit (default HARNESS_TREE_WALK_LIMIT). C: activate-isolated passes the canonical isolated home to setActivationRecord (new option isolatedHome), stored as the optional activation field isolatedHome; the changed comparison includes it; parseActivation keeps a present value as written and a record without it reads exactly as before. D: launch-gate.js exports assertIsolationRequired(homeDir, projectRoot) (field present and isolatedLaunchScope null, another home, or a value that is not an absolute string: IsolatedScopeError isolation_required_unmet), called in authorizeLaunch right after the requirement.required check and before the try block, and in runTeamExecCli right after change A, so it precedes the catalog and login processes. E: writeAtomicFile and writeAtomicFileSync unlink the temp path only when this invocation created it (flag set after open succeeds); no caller in src or test injects createTempPath. F: ensureCandidateShim lstats the candidate-bin directory (a symlink or non-directory forces the checked write, which throws), compares mode & 0o7777 === 0o700 and rewrites an identical shim with other bits to 0700.
  Tests (test/isolated-launch-entry.test.js, new, 22 tests; temporary directories only; every refusal asserts the outside target and the home tree are unchanged and the availability, preflight, buildLaunch and spawn seams were never called). RED on 946c5a1ad / GREEN after: N1 startRun claude and codex adapters, marked home, .harness/runs linked outside: RED (no rejection) / GREEN; N2 runTeamExecCli codex, sessions/PROJECT_KEY linked, no ledger row, catalog and login seams not called: RED / GREEN; N3 supervisePreparedRun, handoff still there: RED (handoff consumed) / GREEN; N4 kairo CLI child process, exit 1, code on stderr, home unchanged: RED / GREEN; N5 `.harness` symlink to a directory without a marker, isolatedHostScope and startRun: RED / GREEN; N6 dangling marker symlink, isolatedHostScope and startRun: RED / GREEN; marker as a directory or hard link: RED / GREEN; N7 activate-isolated then marker removed, startRun and runTeamExecCli, no grant ledger, no run record, no provider process: RED / GREEN; malformed or foreign isolatedHome value (null, 7, relative, other home): RED (gate absent) / GREEN; activating again updates a record that lacks isolatedHome: RED / GREEN; N8 both atomic writers keep an existing file at the injected temp path: RED (file deleted) / GREEN; N9 candidate-bin symlinked to a directory with an identical shim: RED / GREEN; N9 identical shim with mode 2700 rewritten to 0700: RED / GREEN; N10 walkLimit exceeded: RED (option ignored) / GREEN; N10 unreadable directory: passes on base and after (pre-existing behavior, now pinned; skipped when uid is 0). Positive, pass on base AND after: P1 plain marked home startRun writes its run record inside the home; P2 plain relocated home without a marker launches; P3 activation with launch authority and without isolatedHome, home without a marker, grant issued (one grant row); the writers' cleanup of a temp file they created; a clean plain marked home still reads as isolated. P4 isolatedLaunchScope returns null for the real account home, the realHome seam and a link to it (new function: after only). Base result of the new file: 6 pass, 16 fail (all 16 negatives and P4).
  Results (this worktree): a1-host-isolation, admission-isolated-activation and isolated-launch-entry 44 of 44; stage02-u6-team-guard, run-grants, launch-authority and native-grants 36 of 36; the third command 216 of 219, the three failures being the known ones (two PATH failures: Claude Code CLI "claude" is not on PATH; the e2e claude read-only argv failure at test/readonly-containment.test.js, which reproduces identically on 624e4e13e in a scratch copy, so it is not a regression of 946c5a1ad). Differential check, `kairo team default --json` and `kairo team admission status --json` against a git archive of 946c5a1ad, once with HARNESS_HOME unset (HOME a scratch dir, never the real home) and once with a plain unmarked scratch home: stdout, stderr and exit code identical (exit 0) except the observedAt timestamp of team default; the scratch homes stayed empty.
  Declared residuals, not closed: a same-user process racing the check (Node has no openat); a home whose marker and activation record were both removed, or whose `.harness` was replaced by a plain directory; runtime writers outside writeFileInScope are covered only by the walk. Status: the recheck is pending; no isolated activation is allowed before it passes; an isolated home activated before this change must be activated again (its activation record lacks isolatedHome); MA59 and MA60 stay open.
- Next step (03A): recheck of 03A-L14, limited to the R3 blocker; no isolated activation and no 03B before it passes.

- 03A-L15 (third isolation correction, R4 blocker F1 and finding F2; base 5f4062f79). Status: the recheck of this change is pending; complete isolation is NOT accredited. This rejects static links and a removed marker; it is not a sandbox.
  F1: the isolation a project's activation requires was checked per project in two places (authorizeLaunch, runTeamExecCli); supervisePreparedRun did not check it and startRun skipped it whenever launch authority was not required, so with the marker removed and the activation still naming isolatedHome the supervisor consumed the handoff, wrote state and the lock and could spawn. F2: an ordinary `admission activate` after `activate-isolated` rewrote the activation record without isolatedHome; `team guard --json` threw and printed no decision when the guard refused; tests N3 (passed without the guard), N4 (did not prove no provider started) and N9 (returned silently when the platform dropped the extra bit) were weak.
  Changes. A: the requirement moved into the one guard. isolatedHostScope, for a home that is not the real account home (the real home is never read), reads the isolation claims from the home's own admission contract files (readIsolationClaims, src/global/team/isolated-scope.js): bounded walk of .harness/sessions, each direct child directory and the one contract file name inside it, counted against HARNESS_TREE_WALK_LIMIT (harness_tree_too_large); sessions and each project directory must be plain directories and the contract a plain single-link file holding a JSON object, otherwise the new stable code isolation_requirement_unknown; absent sessions, a project directory without the file, a valid object without activation.isolatedHome and a disabled contract are no claim; a claim that is not an absolute string, a claim without a marker, and under a valid marker a claim naming another home are isolation_required_unmet. The contract file name is one constant (ADMISSION_CONTRACT_FILE, src/global/paths.js) used by admissionContractPath and the reader. Under a valid marker the tree walk runs first (links keep their harness_tree_* codes), then the claims. B: assertIsolationRequired and its two calls (authorizeLaunch, runTeamExecCli) were deleted after T1, T2, T5 and N7 passed with the guard alone; no former responsibility was kept except as noted under residuals. The existing test "a malformed or foreign isolatedHome in the activation record refuses with isolation_required_unmet" called assertIsolationRequired by name; only its call target changed to scopeModule.isolatedLaunchScope (same inputs, same two assertions on error name and code, same final success), reported to the parent as a judgement call. C: setActivationRecord keeps the isolatedHome of the previous record when the caller passes none. D: runCli keeps the guard as its first statement; for `team guard` only an IsolatedScopeError becomes `{"allow":false,"reason":...}` on stdout with exit code 1; every other command still throws. E: N3 seeds a pending run record and handoff and a buildLaunch that succeeds (an unguarded supervisor reaches the spawn seam), N4 puts fake claude and codex binaries first on PATH that write a sentinel and asserts it does not exist, N9 uses the setuid bit (0o4700) and t.skip with the reason if the platform drops it.
  Tests (test/isolated-launch-entry.test.js). RED on 5f4062f79, GREEN after: T1 supervisePreparedRun with the marker removed after activate-isolated (isolation_required_unmet, handoff kept, no state or lock, no seam); T2 startRun where launch authority is not required but the activation names isolatedHome, marker removed; T3 admission activate keeps isolatedHome; T4 `kairo team guard --json` child process prints one JSON deny object, exit 1; T5 valid marker and another project's activation naming a different home; T6 (9 cases: non-JSON, JSON array, JSON number, symlink, dangling symlink, directory, second hard link, project directory symlink, .harness/sessions symlink) isolation_requirement_unknown with nothing written and no seam; T7 bounded walk with a small walkLimit seam (harness_tree_too_large); plus one guard-level test of claim semantics (no marker, relative and null claims, foreign claim under a marker, disabled and claim-free contracts). 16 negative tests were RED on the base. Pinned, passing on the base and after with the same assertions: K1 HOME relocated plain home with HARNESS_HOME unset (same stdout and exit code), K2 same with .harness a symlink (harness_dir_not_plain), K3 `kairo test --help` in a marked home with a link refuses, K4 a relocated home with a valid contract without isolatedHome, and with no contract, still launches. N3, N4 and N9 as repaired also pass on the base (the base guard already covered their marked-home cases; the repairs make them strong), and N3 and T1 both fail in a scratch copy with the guard call of supervisePreparedRun removed (mutation proof, never committed).
  Results (this worktree): a1-host-isolation, admission-isolated-activation and isolated-launch-entry 64 of 64; stage02-u6-team-guard, run-grants, launch-authority and native-grants 36 of 36; the third command 216 of 219 (the three known environmental failures: the two PATH failures and the e2e claude read-only argv failure).
  Declared behavior changes: a relocated home without a marker whose sessions chain contains a link or an indeterminate contract now refuses (isolation_requirement_unknown), and because the guard is the first statement of runCli this includes every command, `admission disable` and `admission status` among them; a HOME relocated with HARNESS_HOME unset is treated as a relocated home (kept on purpose, pinned by K1 and K2). Collateral found by a bounded run of the 42 test files that mention the admission contract and a guarded entry: 15 existing tests that seed a corrupt contract in a relocated temporary home (the MA2 corrupt-contract family: admission-contract, core-hook t4-ma2 and t4-ma2b, route, launch decision, verdict and exec tests) now refuse with isolation_requirement_unknown instead of reaching their degraded-continuity assertions; they were not edited (outside the allowed surfaces) and need a decision. Declared residuals, not closed: a same-user process racing the check (Node has no openat); a home whose marker and every claim were removed, or whose contract file was deleted; an activation naming an isolatedHome inside the real account home is never read, as the real home is never read.
  Open and explicit: route-level host isolation (Architect, quick-ask, direct review, entitlement probe, provider-connections, continue, and every Codex session) is an open blocker of the isolated activation; MA59 and MA60 stay open. Evidence for G and H, no fix: R4 has no located ledger row; its rollout model matched the route but its effort was prompt text only; the sub-agent limit was prompt text only; one launch was retried without authorization and produced no rollout.
- Next step (03A): recheck of 03A-L15, limited to the R4 blocker F1; decide the corrupt-contract collateral; no isolated activation and no 03B before it passes.
- 03A-L16 (fourth isolation correction, MA2 collision of 03A-L15; base 5b7e69e80). Status: the recheck of this change is pending; complete isolation is NOT accredited. This rejects static links and a removed marker; it is not a sandbox.
  Collision: 5b7e69e80 refused every command of a relocated home without a marker whose admission contract could not be read as a JSON object (isolation_requirement_unknown). That breaks MA2, which is current design: a corrupt contract in such a home degrades an unmarked launch to X7 without credit and refuses a task-marked one, and `admission status` and `admission disable` keep working. 15 existing tests failed for this one reason. Analyst decision: keep MA2.
  Rules and changes (src/global/team/isolated-scope.js, src/cli.js). 1: the real account home is never read (unchanged). 2: a relocated home without a marker reads a claim only from an admission contract under .harness/sessions/PROJECT_KEY that reads as a JSON object with activation.isolatedHome, the way readAdmissionContract reads it (links followed, read only; a regular-file check keeps a FIFO from blocking the read). Anything else is no claim and never throws: a missing or unreadable sessions directory, an entry that is not a directory, a contract that is missing, unreadable, a directory, not JSON or not an object. A claim still throws isolation_required_unmet, a claim value that is not an absolute path string still throws isolation_required_unmet, the walk limit is unchanged. 3: a valid marker is unchanged from 5b7e69e80: after the tree walk, a contract that is not a plain single-link file holding a JSON object throws isolation_requirement_unknown, a claim for another home throws isolation_required_unmet. 4: an invalid marker, a `.harness` that is not a plain directory and a link under a marked home are unchanged. 5: in the catch of runCli, isolation_requirement_unknown with `team admission status` or `team admission disable` continues to the command; every other command still throws and `team guard` still prints its deny answer. This is safe only because isolatedHostScope throws that code after the marker was validated and the tree walk passed. The comments of readIsolationClaims, isolatedHostScope and isolatedLaunchScope were made true. One function (readIsolationClaims with a `marked` option, plus claimOf); no new module, no new code value, no new guard call site; admission-contract.js is untouched.
  Tests (test/isolated-launch-entry.test.js; the T6 block was replaced). RED on 5b7e69e80, GREEN after: U1 x9 (the nine former T6 shapes, relocated home without a marker: startRun launches, seam reached, run record written, every outside entry keeps type, mode and bytes), U2 (the contract is a symlink to a valid contract naming isolatedHome: isolation_required_unmet, nothing written), R1 (marked home, contract not JSON, kairo as a child process: `team admission status --json` answers state invalid and reason corrupt, `team admission disable` exits 0 and the contract then reads inactive/disabled, a later `team default --json` runs). Pinned, pass on 5b7e69e80 and after: S1 x4 (marked home; contract not JSON, a JSON array, a JSON number, a directory: startRun refuses with isolation_requirement_unknown, nothing written, no seam), S2 (marked home, contract not JSON: `team default --json` and `team admission activate` exit 1 with the code on stderr, `team guard --json` prints one deny object).
  The 15 tests that failed on 5b7e69e80 and pass now, by file: admission-contract 1; core-hook/exec-v1 1; core-hook/launch-matrix 1; core-hook/t4-ma2 5; core-hook/t4-ma2b 4; task-governance 1; team-exec 1; team-verdict 1. Results: first command 673 tests, 672 pass, 0 fail, 1 skipped (a claude executable absent, as on the base: 666 tests, 650 pass, 15 fail); isolated-launch-entry 49 of 49 (38 of 49 on 5b7e69e80); second command 228 of 231, the three known environmental failures (provider-env-adoption-launch.test.js:216 and :234, readonly-containment.test.js:320).
  Residual, stated and not closed: a home whose marker was removed and whose only claim was corrupted or deleted reads as an ordinary home; a same-user process racing the check; an activation naming an isolated home inside the real account home is never read. Open and explicit: route-level host isolation (Architect, quick-ask, direct review, entitlement probe, provider-connections, continue, and every Codex session) stays an open blocker of the isolated activation; MA59 and MA60 stay open.
- Next step (03A): recheck of 03A-L16 (and of the R4 blocker F1 of 03A-L15); no isolated activation and no 03B before it passes.

- 03B-L1 (2026-12-02, Owner text for 03B unit B1 and B2, verbatim, Spanish; quoted from the unit instruction, not paraphrased).
  - "Limitar los pools del MVP a Claude y Codex mediante la política existente de proveedores autorizados."
  - "Unificar aprobación, calificación, composición y routing."
  - "Aplicar S24 estrictamente: aprobación de un puesto no equivale a calificación del modelo."
  - "Respetar el máximo de dos responsabilidades persistentes por modelo físico."
  - "Aplicar sustituciones dinámicas justificadas."
  - "Eliminar contradicciones entre los mecanismos que seleccionan candidatos, forman equipos y autorizan rutas."
  - "Preparar la integración de B3 para la adopción automática del equipo oficial global."
  - "La aprobación, la calificación, la disponibilidad y la elegibilidad son estados diferentes."
  - "Un modelo sin evidencia suficiente debe permanecer con calificación desconocida. La continuidad provisional solo puede existir cuando una política vigente la autorice expresamente y no puede otorgar crédito de calificación ni eludir los requisitos de una ejecución gobernada."
  - "Una selección manual u override tampoco puede eludir proveedores autorizados, facturación, independencia, capacidad ni los requisitos de calificación aplicables."
  - "Los aliases y niveles de esfuerzo no crean identidades adicionales."
  - "B3 debe poder resolver el equipo oficial global sin fabricar calificaciones ni conceder permisos implícitos."
- 03B-L2 (2026-12-02, Analyst decisions; technical, not Owner authorizations).
  - A1. Keep qualification unknown distinct from not_qualified. Provisional continuity cannot invalidate negative evidence (a model with negative scorer evidence stays not_qualified) and cannot allow a responsibility whose qualification requirements are not met.
  - A2. The maximum of two persistent responsibilities per physical model includes the persistent assignments that already exist. The count is not reset when each substitution is evaluated.
  - A3. Billing, independence, capacity and admission policies hold on every path, overrides and manual picks included.
  - A4. In the B1 commit, V4 contains and runs only the B1 tests (P1 to P5). The B2 tests (Q1 to Q8) are added in the B2 commit.
  - A5. If B2 stops partial: keep the complete patch, new files included, in durable storage (~/kairo-backups/2026-12-02/b2-partial/); do not declare B2 finished and do not start B3.
- 03B-L3 (2026-12-02, 03B units B1 and B2 delivered by one writer, no retry, base c2eb55ddd). Status: B1 DONE (commit d8ec7d33c); B2 PARTIAL (stopped at the gate after rules 5 to 7; no B2 commit; B3 not started). No provider process, probe, activation, review or push; no change to the installed runtime or to any file under the real home. Test runner: `node --import ./test/helpers/test-isolation-preload.mjs --test FILE`.
  - Baseline on the clean base (V1, V2, V3; known failures). V1 76 of 76; V2 263 of 263; V3 185 tests, 4 failures: test/access-fail-closed-router.test.js "verify-access prints the cause of an inconclusive Claude probe only when present"; test/role-aptitude-port.test.js "buildAiTeam empty owned evidence equals absent options with a catalog-only identity" and "buildEfficientTeam empty owned evidence equals absent options with a catalog-only identity"; test/role-registry.test.js "S41 all team and strategy outputs equal the pre-refactor golden".
  - B1 delivered (d8ec7d33c, files: approval-authority.js, project-router.js, service.js, official-team-approval.js, test/stage03b-pool-authority.test.js). 1. One helper `authorizedRolePool(args, teamProviders)` in service.js removes the candidates of a provider outside teamProviders (default: the existing policy TEAM_PROVIDERS) before qualifiedRolePool, so before qualification and before the price band, the way buildProjectStrategy filters; used by routingCacheInputs (new optional argument `teamProviders`, passed by the snapshot) and by the per-task distribution (routeArgs.teamProviders). A standard seat's own model is no longer added to the cache pool when its provider is not authorized. 2. A removed candidate is reported in `excluded` rows (candidateKey, adapterId, modelId, role, gate `provider_authorization`, passed false, reason `provider_not_in_team`, detail) on the cache role entry (`roles[role].excluded`, present only when something was removed). The reason is the existing code `provider_not_in_team` of the generation diagnostics (model-intelligence.js generationFilter), so no new reason code was added; the gate name is new because no authorization gate existed. 3. The router asks `providerAuthority` for every candidate (pool, fallback, manual pick, alternatives, the approved seat itself, a locked or override seat included); a rejected candidate appears in the route `rejections` with reason `provider not authorized` and code `provider_not_in_team`; an approved seat on an unauthorized provider goes through the four substitution rules (shared `replaceLostSeat`, the same one the qualification loss uses). 4. approval-authority.js `providerAuthority({provider, teamProviders, approvedProviders})` returns authorized and approved as separate facts; `policyStanding` and `splitByAuthorizedProvider` read it; the router and evaluateOfficialApproval call it (the official approval keeps its `new_provider` event and text for an authorized but unapproved provider).
  - Callers of qualifiedRolePool, and what each passes. project-strategy.js buildProjectStrategy: `activeProviderScored` (already filtered by teamProviders). project-strategy.js roleShape (structural snapshot): `activeProviderScored` (filtered). service.js routingCacheInputs: now through authorizedRolePool with the resolved teamProviders. service.js per-task distribution: now through authorizedRolePool with routeArgs.teamProviders. routing-input-cache.js line 417 (requalification when a provider constraint outlives its cached cohort): `configuredModels` read from the cache (`cache.models`, the scored catalog, unfiltered), no teamProviders; the file is outside the allowed surfaces and was not edited; the router that consumes that pool now rejects an unauthorized provider (rejections), so it cannot route there, but that pool itself is not filtered. Tests only: owned-evidence-identity, model-intelligence, unit3-eligibility-policy and others call project-strategy.js qualifiedRolePool directly (unchanged).
  - Decision D1 (writer, technical): the router limits by the teamProviders argument when the caller states it (every production caller does: the service route and the routing input cache pass the resolved teamProviders). A caller that omits it keeps the scorer's existing default and no authorization gate. The strict reading (apply TEAM_PROVIDERS also when the argument is absent) was implemented first and failed 28 existing tests (4 in V1, 23 in V2, 1 in V3) whose fixtures use synthetic providers (alpha, beta, cursor, opencode-go) without passing teamProviders, which no allowed edit surface can repair. It is recorded as a deviation from "never not limited" for an omitted argument; the owner or analyst decides whether those fixtures should pass teamProviders so the strict reading can stand.
  - B1 tests (test/stage03b-pool-authority.test.js, 6 tests). RED on c2eb55ddd with the real assertions (a probe copy of the file, outside the worktree, without the exports that did not exist): P1 FAIL (pool holds claude, codex, ext-one, ext-two); P2 FAIL (ext-two enters although not authorized; ext-one entering already held); P4 FAIL (a down seat falls back to an external provider; a seat on an external provider is routed); P5 FAIL (the pool and the router contain external providers). P3 and the providerAuthority test: RED because the exports (`authorizedRolePool`, `PROVIDER_AUTHORIZATION_GATE`, `PROVIDER_NOT_IN_TEAM`, `providerAuthority`) did not exist. GREEN after: 6 of 6. P1 records one reproduced filtering defect (the role pool built from the cache inputs held providers outside the authorized ones); it does not close MA61.
  - B1 checks before the commit. V1 76 of 76; V2 263 of 263; V3 185 tests, 4 failures, the same four as the baseline; V4 6 of 6; V5 `git diff --stat c2eb55ddd -- src`: approval-authority.js, official-team-approval.js, project-router.js, service.js (132 insertions, 41 deletions). The P4 fixture goes through `teamProviders` explicitly; the distribution site has no test of its own (the helper is shared with the cache site and tested through P1 and P3).
  - B2 work done before the gate (not committed; patch in ~/kairo-backups/2026-12-02/b2-partial/b2.patch, whole files in files/, base commit in base-commit.txt, gate rows and the three result files next to them). approval-authority.js: `qualificationOf` (qualification from the scorer verdict alone; no verdict or a verdict that says the evidence does not cover the model is `unknown`; negative evidence is `not_qualified`), `capStanding` (modelIdentityKey, approved cap never above HARD_MODEL_ROLE_CAP, the candidate's own role not counted), `seatStanding` (the four separate states, the cap standing, the continuity policy and grants all false; eligibility derived with the first failing reason), `seatNeedsSubstitution` (an approved seat that is not qualified and has no continuity policy goes to the four rules, whether or not the approval recorded decision evidence), the codes `qualification_unknown` (added: no existing code means "the evidence does not cover the seat"; `capability_unverified` is tied to the acknowledgement of an AA-unmatched model) and the three continuity policies (standard_seat, acknowledged_manual_assignment, official_provisional_tier). project-router.js: the approved seat is judged through seatStanding; rule 7 replaced the recorded-evidence condition; the persistent cap (rule 9) filters the replacement candidates of the loss flow. NOT done: the router call for the official seat in officialTeamRoute (rule 5), rules 8 and 10 beyond what existing code already does, the cap on the succession and admission substitutions, the tests Q1 to Q8 and the rewrite of the two authorized pins (the unit stopped at the gate).
  - Gate after rules 5 to 7 (V1, V2, V3 on the B2 work): V1 76 tests, 70 pass, 6 fail; V2 263 tests, 216 pass, 47 fail; V3 185 tests, 161 pass, 24 fail; the four baseline failures remain. Failures beyond the baseline: 73. Two are the authorized pins in test/stage03a-shared-authority.test.js, left unedited because B2 was not committed: "previous behavior: a seat the scorer qualifies, a seat absent from the evidence and an explicitly assigned seat route as before" (owner text that supersedes it: "Un modelo sin evidencia suficiente debe permanecer con calificación desconocida..." and "Una selección manual u override tampoco puede eludir ... los requisitos de calificación aplicables.") and "a seat approved without recorded qualifying evidence had no qualification to lose: it routes as before and the verdict is reported, never silent" (superseded by "Aplicar S24 estrictamente: aprobación de un puesto no equivale a calificación del modelo."). The other 71 are the gate list below. Cause proven: with rule 7 disabled by a temporary switch (removed), V2 is 263 of 263 and V3 returns to the four baseline failures, so every one of them is caused by rule 7. Evidence (a temporary log of every seat that rule 7 sent to the four rules, removed): 149 seat evaluations; 82 had scorer code `capability_unmeasured`, 59 had no scorer verdict at all (the fixture's `models` does not contain the seat), 8 `below_role_floor`, none had a continuity policy. Class of every row: fixture (the test is about something else, for example an access gate, the distribution, the band, an assignmentSource or an exec retry, and its fixture seats a model with no evidence covering it and no continuity policy). Repair for every row: give the fixture `models` rows with benchmark evidence that qualifies the seat for its role, or an express continuity record (a standard seat or an acknowledged override). Two rows are the nearest to a contract and were still classified fixture: test/project-router.test.js "an override assignmentSource passes through untouched — the router never rewrites who decided the pick" (asserts assignmentSource only) and "S4 legacy-keyed roleCapabilities passed to the router are normalized without mutating the caller" (asserts the role mapping only). The list is not empty, so the rule applies: no test was edited, B2 was not committed, the tree was restored to the B1 commit, and the unit returns partial.
  - Gate list (file, title; class fixture for all):
      - test/route-substitution.test.js (4):
        - distribution rotation records capacity rotation, the candidates and the observed quota
        - distribution rotation that lands on the approved model records no substitution
        - distribution never rotates to an ineligible, unentitled or exhausted candidate
        - independent review: a rotation or admission after a task-exclusion replacement still records independence as the cause and the mechanism next to it
      - test/official-team-approval-selection.test.js (1):
        - T15: use default --global selects the official team; the route blocks with no fallback to the project team; selecting is not approving
      - test/project-router-distribution.test.js (16):
        - every qualified model of every provider receives work, providers share by remaining quota
        - distribution explanation is added without removing existing fields
        - non-entitled, ineligible or manual pool members are never chosen despite a large deficit
        - a distribution error keeps today's result and states the reason
        - distribution excludes a pressured alternative despite its larger deficit
        - no pressure-safe candidate preserves the pre-change quota reroute result
        - admission rejects 18% Codex for a Builder whose observed history costs 30 and chooses admitted close-quality Claude
        - admission routes an admitted band peer instead of waiting for a higher-scored peer
        - no admitted candidate waits, never falls through legacy pressure rerouting
        - light role fits 18%; absent samples or ledger leaves old route byte-equivalent
        - distribution may choose any admitted band peer
        - distribution may retain an admitted approved band peer
        - an approved model outside the role's pool is replaced by the best pool member
        - standard band peers Sol and Terra share a role by model identity
        - a demanding role pool of Astra alone still routes to Astra
        - light roles on Luna keep routing to Luna
      - test/project-router-light-band.test.js (1):
        - without a priced catalog the bands come from the pool and the approved model
      - test/project-router.test.js (18):
        - Cursor assigned to a role is ROUTED, not a manual handoff — Cursor's own execution adapter makes it a real automatic candidate now
        - OpenCode Go assigned to a role is also MANUAL_HANDOFF (launchable:false today)
        - a real, currently-eligible Claude/Codex assignment is ROUTED
        - lost quota/availability on the assigned provider blocks execution instead of silently substituting another model
        - an availability block with a real, currently-eligible persisted fallback routes to it automatically, naming what it replaced
        - an entitlement block routes an entitled qualified fallback before waiting
        - a normal ROUTED result and MANUAL_HANDOFF never carry a blockedAssignment or suggestedAlternative — those only apply to a block or an availability substitution
        - REGRESSION: routing depends on the real model.accessMode, never a hardcoded adapterId list — a manual-mode Claude/Codex model is MANUAL_HANDOFF too
        - REGRESSION: an opencode-go model with a real accessMode of 'automatic' would be ROUTED, not MANUAL_HANDOFF — proving the check reads accessMode, not the adapter's name
        - REGRESSION: with no real automatic alternative available, the why message says so honestly instead of promising a confirmation step that doesn't exist
        - an override assignmentSource passes through untouched — the router never rewrites who decided the pick
        - REGRESSION: resolveProjectRoute blocks ACTIVE strategy when live modelEntitlement says denied, naming the real CLI reason
        - REGRESSION: resolveProjectRoute also blocks when live modelEntitlement says unverified, even if provider eligibility is ok
        - REGRESSION: resolveProjectRoute blocks a real, active Cursor (Fable-via-Cursor) assignment when the real per-pool probe projects it as denied — the exact same generic modelEntitlement gate Claude already used, now also fed by Cursor's real access
        - empty modelEntitlement {} gates a Claude model (no access evidence) but not adapters proven another way
        - REGRESSION: a Claude model and a Cursor-proxied model sharing the same raw modelId never collide — each adapter's entitlement is independent
        - entitlement replacement requires fallback entitlement allowed/not_applicable (or missing key)
        - S4 legacy-keyed roleCapabilities passed to the router are normalized without mutating the caller
      - test/role-pool-band.test.js (10):
        - Builder fallback cannot reintroduce frontier at runtime
        - Backend Builder fallback cannot reintroduce frontier at runtime
        - Frontend Builder fallback cannot reintroduce frontier at runtime
        - Refactorer fallback cannot reintroduce frontier at runtime
        - Test Runner fallback cannot reintroduce frontier at runtime
        - B4 Builder exposes frontier exclusions to launch adapters
        - B4 Backend Builder exposes frontier exclusions to launch adapters
        - B4 Frontend Builder exposes frontier exclusions to launch adapters
        - B4 Refactorer exposes frontier exclusions to launch adapters
        - B4 Test Runner exposes frontier exclusions to launch adapters
      - test/team-providers-config.test.js (1):
        - readTeamRoute never routes to a provider the user disabled
      - test/access-fail-closed-router.test.js (5):
        - access unknown: an absent Claude entry is not executable and names the refresh command
        - access inconclusive: an unverified Claude entry is not executable with its own reason text
        - access denied blocks and access confirmed routes
        - access proven by another mechanism: Codex and Cursor with an empty map behave as before
        - a seat whose absent-evidence Claude model is blocked is replaced only by an allowed alternative
      - test/task-governance.test.js (11):
        - route: a Codex-written task routes Reviewers only to Claude and lists excludedProviders
        - route: a Claude-written task routes Reviewers only to Codex
        - route: both providers writing gives WAIT_FOR_INDEPENDENT_REVIEW and lists both exclusions
        - route: with the veto retired, a task written by the non-Builder provider is reviewed by the other provider when one qualifies
        - route: a Reviewer on the same provider as the effective author is never routed; the other provider reviews and the record is task-independent
        - route (CLI path): a writer whose provider is unidentified downgrades the independence to unverified, exactly like the service path
        - route: a Builder launch is never admission-gated
        - route: valid-disabled, flag alone, file alone and an unlinked task all stay byte-identical
        - C2 route: an active contract exposes only current Router markers as exhaustedProviders
        - C2 route: no eligible alternative because of exhaustion gives WAIT_FOR_AVAILABLE_PROVIDER and names no provider to launch
        - C2 route: an unroutable role that exhaustion does not explain keeps today's decision, and one eligible provider still routes
      - test/team-exec.test.js (4):
        - exec CLI retries provider capacity and rate-limit errors with the next routed model
        - exec CLI reports no alternative and preserves the original capacity error
        - exec CLI leaves ordinary task failures unchanged
        - exec CLI successful run is unchanged
  - Open, not closed by this unit: B2 (rules 5 to 10 and tests Q1 to Q8), B3 (not started), R5, route-level isolation, MA59 and MA60. P1 records one reproduced filtering defect and does not close MA61. The decision on the 71 fixtures (repair them with evidence, or narrow what rule 7 means for an uncovered seat) belongs to the analyst and the owner; the rule was not narrowed.
  - Scratch (created by this writer, outside the worktree, left for the parent): /private/tmp/claude-501/-Users-kal-el-Desktop-agentic-harness/867c9907-9c07-4f43-9968-73ce3515c48a/scratchpad/b (runner script, baseline, gate and final outputs, the P1 probe copy, gate list). The durable copy of the B2 evidence is ~/kairo-backups/2026-12-02/b2-partial/. No mktemp directory was created.
- Next step (03B): analyst and owner decide the 71 gate fixtures; then B2 resumes from the saved patch (apply b2.patch on d8ec7d33c), rules 8 to 10 and the tests Q1 to Q8. B3 is not started.

- 03B-L4 (2026-12-02, Analyst decisions for 03B unit B2 (C2 and C3); technical, not Owner authorizations; the quoted sentences are verbatim, Spanish).
  - "Aplica estrictamente la regla 3 mediante la política central de proveedores autorizados. La ausencia de teamProviders no significa autorización ilimitada. No hardcodees proveedores en múltiples componentes."
  - "Migra los fixtures sintéticos para declarar explícitamente sus proveedores autorizados."
  - "No introduzcas mocks que eludan la calificación."
  - "No cambies indiscriminadamente sus datos ni sus assertions. Conserva los casos intencionales de evidencia desconocida, insuficiente o negativa."
  - "No permitas que el caché vuelva a introducir proveedores excluidos."
  - "Ninguna modificación de fixtures debe debilitar una garantía de producción ni limitarse a conseguir tests verdes."
  - S24 stays in force: provisional continuity never invalidates negative scorer evidence and never allows a responsibility whose qualification requirements are not met. Fixtures go through the real scorer. The limit of two persistent responsibilities per physical model counts existing assignments, aliases and effort levels, and counts the Master if it holds a persistent assignment. The edit surfaces grew 22 -> 24 (model-cap-routing, host-adaptive-delegation, data only) -> 46 (the 22 files added last, data only). P6 and P7 are positive regression pins. A STALE route keeps the historical seat identity but never authorizes an excluded provider. Production regressions are distinguished from fixture incompatibilities, especially in routing-input-cache.test.js. The known intermittency of test/core-hook/manual-seat-real-flow.test.js is separated before modifying it. S24 and the admission, independence, billing and capacity guarantees are not weakened.
- 03B-L5 (2026-12-02, 03B unit B2, RESUME 2 by one writer, no retry; base 53bb25742 = C1, accepted by the Analyst). Part 1: C2, rules 5 to 7. Part 2 (rules 8 to 10, Q1 to Q8, the consumer table, C3) follows in this entry when C3 lands. No provider process, probe, activation, review or push; no change to the installed runtime; no file written under the real home. Test runner: `node --import ./test/helpers/test-isolation-preload.mjs --test FILE`. Scratch (not deleted): /private/tmp/b3-scratch-xBoTBG.
  - What C2 holds. Source: src/global/team/approval-authority.js (qualificationOf, capStanding, seatStanding, seatNeedsSubstitution, the codes `qualification_unknown` and the three continuity policies), src/global/team/project-router.js (the approved seat judged through seatStanding; rule 7 replaces the recorded-evidence condition; the persistent cap filters the replacement candidates), src/global/team/route-substitution.js (reason codes `qualification_unknown`, `provider_not_in_team`) restored from the saved work and reviewed, not re-derived; plus ONE source correction found by the migration (below). Tests: the 14 files migrated before the stop (V1 to V3 rows), the 22 files added last and model-cap-routing and host-adaptive-delegation, the helper test/helpers/synthetic-evidence.js (rows whose plain benchmark values make the REAL scorer answer qualified, not_qualified or unknown; `scorerVerdict` asks the scorer itself; no stub, spy or option skips it).
  - Source correction found while migrating (a production defect of the saved rule 7, fixed in source, no data touched). A seat the scorer does not list (an unscored model: the real cache holds none) whose model has a validated local role proof (the owned evidence the capability gate already reads, `isSeatCapabilityVerified`, same function and inputs) was read as qualification `unknown` and sent to the four rules, although the acknowledged-seat mechanism already treats it as verified. The router now passes that proof to the authority as a qualified verdict (code `owned_evidence_pass`) when the scorer gives no verdict or says the evidence is absent; negative evidence is never overridden. Six tests proved it without any edit: test/core-hook/manual-seat-real-flow.test.js F1, R1 (no contract), R1 (effective contract), R1 (explicit model) and test/core-hook/unverified-review-row.test.js F1 (two). This is the one deviation from "a production regression stops the unit": the defect was inside the unit's own uncommitted rule 7, the correction is inside the allowed surfaces, it weakens no guarantee (without a proof the seat stays unknown) and it needed no fixture or assertion change; the Analyst can revert it by reverting C2 hunks in project-router.js `scorerVerdictFor`.
  - Intermittency of test/core-hook/manual-seat-real-flow.test.js, measured alone before touching it (12 tests per run). C1 tree, rules 5-7 not applied: 3 runs, 12 pass 0 fail each. Rules 5-7 applied (saved patch): 3 runs, 7 pass 5 fail each, the same 5 titles every run (identical failure list hash). No load flakiness was observed in these 6 runs; every row that failed with rules 5-7 and passed without them is caused by this unit: 4 are the source defect above, 1 (R2) states a superseded behavior.
  - Overlap of list A with gate-rows.txt. List A (unit2/listA-V1-V3.txt) has 28 rows; gate-rows.txt has 73 rows; the V1 to V3 failure file before migration has 77 rows. A and gate: 16 rows in both (access-fail-closed-router 1, project-router-distribution 4, project-router-light-band 1, project-router 6, route-substitution 4); 12 rows only in A (project-router-distribution 1, project-router-light-band 10, project-router 1: they are not in the gate list, so they did not fail with rules 5-7); 57 rows only in the gate list. Reconciliation: 77 = 73 + the 4 baseline failures (access-fail-closed-router verify-access cause timeout regex; role-aptitude-port buildAiTeam and buildEfficientTeam; role-registry S41); 73 = 71 fixture rows + 2 pins (the two authorized pins of test/stage03a-shared-authority.test.js); 72 was a counting error (a line count of a file whose last row has no newline).
  - Migrated tests, by file (intent, edit; every edit is fixture data: synthetic evidence rows through the real scorer, a role definition the strategy carries, or an existing continuity policy). The titles of all 128 rows that failed with rules 5-7 are in ~/kairo-backups/2026-12-02/b2-partial/unit3/V5-failures-with-rules-5-7.txt.
    - V1 to V3 files (the 14 saved migrations, reviewed): access-fail-closed-router (access gates of Claude entries; rows get scorer evidence), official-team-approval-selection T15 (selecting the default team is not approving; cached models scored), project-router-distribution (quota distribution and admission among qualified models; rows carry EVIDENCE.qualified), project-router-light-band (price bands; scored seat rows), project-router (override/entitlement/handoff routing; scoredSeats), role-pool-band (frontier exclusion at runtime; evidence rows), route-substitution (substitution records; rows carry evidence), task-governance (independence of reviews; scoredModels, one continuity Builder), team-exec (retry on capacity error; withEvidence rows), team-providers-config (disabled provider never routed; scored cache), stage03a-shared-authority (two authorized pins, below).
    - admission-rollback (1): enable, split team routed, disable restores the legacy block. EVIDENCE.qualified on the rows; the strategy declares the capability requirement of its custom role Data Builder like a real strategy.
    - admission-routes-active (2): activation routes a split team to either provider; an exhausted provider is redirected when another qualifies and waits when none does. Rows and custom role as above; the waiting test keeps its negative scenario with the Codex rows unmeasured and the Codex seats standard seats (see composition edits).
    - billing-enforcement (1): an approved Fable seat with a cached allowed entitlement is never routed. The seat row carries evidence and is passed as models, so the refusal asserted is the billing one (the /blocked by billing \(conditional_subscription\)/ message).
    - core-hook/manual-seat-real-flow (5) and core-hook/unverified-review-row (2): the real state of an unscored manual seat; four plus two rows pass through the source correction with no edit; R2 (a manual seat with no acknowledgement is claimed by nobody) is the changed assertion below.
    - host-adaptive-delegation (9, widened file): host-bound routing of Claude, Codex and OpenCode seats; the codex, claude, go and native rows carry EVIDENCE.qualified; the cached-CLI worlds use a scored cache.
    - l4-closed-route (1) and l4-critical-write (1): authorship and critical-write review gates through the shared cache world; the world's cached rows carry no evidence and its helper is not an allowed surface, so the seats of those two tests are standard seats (an existing continuity policy).
    - launch-decision (3): the launch directive never names a model that holds two roles; the rows carry EVIDENCE.qualified (their coding index was absent).
    - model-cap-routing (1, widened file): the CLI route with --task-id and the cap of two roles per model; the cached rows of that test only are scored.
    - role-split (1): S4 legacy role names are read as their v2 role; the row carries evidence and is passed as models.
    - routing-input-cache (4): trusted quota observations decide availability (exhausted, observed windows, newer snapshot, no launch authority writes); each of the four rows is a fixture incompatibility (the row of the Documenter seat had no coding value, so the scorer answered unknown); EVIDENCE.qualified in the row builder. No production regression in this file.
    - stage02-evidence-kind-route (1): a routed approved seat without measured evidence reports insufficient evidence; its subject is unknown evidence, so the data stays and the seat is a standard seat (continuity policy), still reporting insufficient evidence.
    - stage02-u4-independence (6): independence levels and refusals; EVIDENCE.qualified on the rows.
    - stage02-u4-substitution (21): substitution for every role of the catalog, material change, successor evidence; the catalog rows (tiers) carry EVIDENCE.measured (every capability a role definition asks for) and the strategy carries the role's own definition from the catalog; the superseded-family rows older and newer stay without evidence (their tests are about a successor without evidence of its own).
    - stage02-u5-directions (10): the four host-provider directions per role; rows carry EVIDENCE.measured, the strategy the catalog definition of the role.
    - team-compatibility (2): custom roles inherit restrictions; the Deliverer explanation; the custom roles and the Deliverer (whose definition asks for terminal, instruction and latency measurements this synthetic catalog does not carry) get a strategy-level requirement `reasoning`, explicit in the test and only for those roles.
    - team-exhaustion (1), team-launch-ledger (2), team-pacing-cli (1), team-plan (4), team-plan-command (5), team-route (15): cached routes of the shared fixture world; scored cache (scoredModels over the fixture rows and every role pool); the expected values computed by the resolver in team-route and team-plan-command use the same scored inputs.
    - unit3-role-routes (29): generation policy per role; the 'current-generation seat routes' test (one per role) uses EVIDENCE.measured rows with the strategy carrying the role definition; the superseded-seat tests keep rows without evidence (their subject); three tests on legacy, exception and previous behavior get evidence on the seat and its successor.
  - Kept tests (subject is unknown, insufficient or negative evidence; data not turned into qualified): the successor-without-evidence tests of stage02-u4-substitution (RED Builder, RED Reviewer, RED evidence for another responsibility) and the per-role superseded-seat tests of unit3-role-routes (waiting for reapproval, no eligible current candidate, CLI route), the stage02-evidence-kind-route RED, the Codex rows of the admission waiting test and of the host-adaptive waiting test, stage03a-shared-authority negative-evidence rows, the weak-seat rows of role-pool-band.
  - Composition-changing edits (each: what the test proves, why it still proves it).
    - project-router-distribution "no admitted candidate waits, never falls through legacy pressure rerouting": `models: pool.slice(0, 2)`. It proves that when both scored candidates (Codex and Claude) are unaffordable the route waits and does not fall to legacy rerouting. A third scored candidate (opencode-go with no quota data) would be an admitted alternative, a different scenario; with the two scored candidates the wait and its `waitUntil` assertions are the same.
    - admission-routes-active "an exhausted provider is redirected when another qualifies and waits when none does": the Codex rows lose their benchmark values and the Codex seats are standard seats. It proves that with Claude exhausted the Data Builder waits because no other model qualifies for it, while Builder still routes to Codex; with evidence on Codex the Data Builder was legitimately redirected (a different scenario), so the negative scenario is restored with unknown evidence and the existing continuity policy. Its assertions are unchanged.
    - host-adaptive-delegation "no compatible or entitled model waits rather than crossing the host boundary": the seat (Go) carries evidence, the Codex row keeps none. It proves that the host boundary alone refuses the Go seat and no other model qualifies to be routed instead; the three variants and the assertions are unchanged.
    - task-governance routeWorld: `continuityBuilder` makes the Builder a standard seat whose model has no evidence (its role in the Reviewer pool as an unmeasured candidate stays as the fixture always had it); every other model carries evidence. The byte-identity assertions are unchanged.
    - l4-closed-route and l4-critical-write: standard seats on the cached world; independence assertions unchanged.
    - unit3-role-routes: only the 'current-generation seat routes' test gets measured rows; the superseded-seat tests keep theirs.
    - project-router-light-band bareRoute: the scored models are the seat and its fallback only; the price catalog is still derived from the pool, so the band logic under test reads the same prices.
    - role-pool-band (fallback mode): one scored Claude row for the approved seat; the frontier-exclusion assertions are unchanged.
    - stage02-u4-independence, stage02-u5-directions, team-route, team-plan, team-plan-command and the cached-CLI files: evidence added to rows that were already candidates (no row added or removed); with them qualified, every assertion still passes, including the independence refusals and the WAIT decisions.
  - Changed assertions (only the two superseded behaviors; Owner text from 03B-L1).
    - test/stage03a-shared-authority.test.js, two authorized pins (assertions replaced by the new answer of the four rules): "previous behavior: a seat the scorer qualifies, a seat absent from the evidence and an explicitly assigned seat route as before" (renamed 'a seat the scorer qualifies routes as before; a seat absent from the evidence and an unacknowledged override seat with negative evidence go through the four rules (03B-L1)'). Owner text: "Un modelo sin evidencia suficiente debe permanecer con calificación desconocida. La continuidad provisional solo puede existir cuando una política vigente la autorice expresamente y no puede otorgar crédito de calificación ni eludir los requisitos de una ejecución gobernada." and "Una selección manual u override tampoco puede eludir proveedores autorizados, facturación, independencia, capacidad ni los requisitos de calificación aplicables." And "a seat approved without recorded qualifying evidence had no qualification to lose: it routes as before and the verdict is reported, never silent" (renamed 'a seat approved without recorded qualifying evidence is not qualified by its approval ... (03B-L1)'). Owner text: "Aplicar S24 estrictamente: aprobación de un puesto no equivale a calificación del modelo." The new version also pins that a standard seat routes as before, says it is not qualified, names the policy and gets no credit.
    - test/core-hook/manual-seat-real-flow.test.js R2 "a manual seat with no acknowledgement is claimed by nobody: the exec rows carry no markers": before 03B an unacknowledged manual seat with no evidence launched; with 03B it has no continuity policy, so `team exec` does not launch it (asserted: exit code not 0, no spawn, no launch row). The original assertions (launch, no markers) now run after real owned evidence qualifies the model (data). Owner text: "Aplicar S24 estrictamente: aprobación de un puesto no equivale a calificación del modelo." This test fails without the rules 5-7 source by construction (it asserts the new behavior).
    - Computations of `expected` in team-route (2 places) and team-plan-command (1) use the scored inputs the cache now holds (data, same resolver).
  - Migration proof. Every migrated file passes WITHOUT the rules 5-7 source (C1 tree + migrated tests): V5 1156 tests, 1 failure, which is the changed assertion of manual-seat-real-flow R2 (by construction); V1 to V3 524 tests, 6 failures: the 4 baseline failures and the 2 authorized pins of stage03a-shared-authority (by construction). WITH the rules 5-7 source: V5 1156 of 1156; V1 to V4 534 tests, the 4 baseline failures only. No migration changes a result without the patch.
  - Persisting failures, classified (the 128 rows that failed with rules 5-7 on the unmigrated fixtures; none persists after C2). Fixture incompatibility 121 (the test is about something else and its fixture seats a model with no qualifying evidence, no role definition for a custom or gentle role, or no continuity policy; migrated by data). Production defect in the saved rule 7 fixed in source 6 (manual-seat-real-flow 4, unverified-review-row 2). Superseded behavior 1 (manual-seat-real-flow R2, assertion changed with Owner text). No other production regression was found; the 4 baseline failures are unchanged in nature.
  - Results of C2 (rules 5-7 applied). V1 76 of 76; V2 263 of 263; V3 185 tests, 4 failures with the same nature as at C1 (identical error text: access-fail-closed-router verify-access cause timeout regex; role-aptitude-port buildAiTeam and buildEfficientTeam `failureCode: 'unmeasured'` vs `no_candidate_available`; role-registry S41 golden); V4 10 of 10; V5 1156 of 1156 (the manual-seat flake did not appear); V6 `git diff --stat 53bb25742 -- src` below.
  - Part 2 (C3a and C3b, one writer, no retry, resumed from ~/kairo-backups/2026-12-02/b2-partial/unit6/c3a-wip.patch on base 10e986a9d; the patch was applied, reviewed and completed, not re-implemented). No provider process, probe, activation, review or push; no change to the installed runtime. Every test ran with HOME set to one scratch directory (see Scratch below).
  - C3a (feat(team): gate overrides, cap persistent seats per physical model and justify substitutions). Source: project-router.js (the public-verdict-first change in `scorerVerdictFor`: the scorer's verdict on the PUBLIC evidence alone is read first, so negative public evidence is never hidden by a local pass; only when the public evidence does not cover the model does the one persistent evidence store of the call (`isSeatCapabilityVerified`, same function and inputs as the capability gate, `evidence: null` so the copy on the seat is never read) qualify it, with `source: 'owned_evidence'` and code `owned_evidence_pass`; a manual pick is judged like any candidate (rule 8); the persistent cap (rule 9) is asked by the four rules, the generation succession and the post-admission path, and a refusal is never silent: rejection `model_cap` plus `substitutionRefused: { cause: 'model_cap', candidates }` on the blocked answer), approval-authority.js (`qualificationOf` names `source: 'owned_evidence'` additively), route-substitution.js (the rule id on the substitution record, sanitized), service.js (routeProjectExecution reads the owned evidence once per call from `createPersistentRoleAptitudeEvidenceStore`, the same loader the cached route calls; an injected store is used as it is; the same store feeds `authorizedRolePool`).
  - Source change found while writing Q6 (production defect of the patch, fixed inside the surfaces, RED proven by reverting the hunk): in the post-admission path, when every admitted alternative was refused by the persistent cap, the route fell to the reapproval proposal and RECOMMENDED the refused model with `reapprovalRequired: true`. It now answers `responsibility_blocked` (`reapprovalRequired: false`, no recommendation, `substitutionRefused`).
  - Item 3, store load failure (service route). `readStatus` of the store (role-aptitude-evidence.js) tells absence from failure: an absent file is the ordinary case and adds nothing to the answer; a failed open or read adds `ownedEvidenceRead: { ok: false, code, detail, qualificationGranted: false }` (codes: the store's own `corrupt`, `unreadable`, `schema_mismatch`, plus `open_failed` when the loader itself throws and `status_failed` when an injected store's `readStatus` throws). The failure grants nothing (the store holds no rows), keeps every other valid scorer verdict, never throws and never makes `createConversationService` asynchronous. `source: 'owned_evidence'` stays for seats qualified by a validated store pass only; the precedence of current negative evidence is unchanged.
  - Item 5, Master and cap. `capStanding` counts every persistent assignment of `strategy.projectTeam` in the other roles, the Master's included (a Master seat is a seat of the team; the candidate's own role is not counted), by modelIdentityKey (an alias, an effort level and the same id through another adapter are one model); the limit is never above the hard cap of two. Every persistent substitution path asks it: the four rules (`replaceLostSeat`, used by the qualification loss and by an unauthorized provider), the generation succession, and the post-admission path. No path missed one; the only fix was the answer after a cap refusal (above).
  - Tests, test/stage03b-pool-authority.test.js (34 tests: P1-P9 and E1-E8 from B1/C3a-wip, plus E9, Q1-Q7 and C3b/Q8 below). E1-E8 pass (E1 parity of a store pass on both routes; E2 absence and the copy on the seat qualify nothing; E3 negative evidence; E4 account separation (a row under another account key qualifies nothing under `default`; this shows separation between account keys, not accreditation of the real account identity, which production reads under the literal key `default`); E5 injection; E6 freshness; E7 corrupt file; E8 acknowledgement, synthetic origin, other role probe and other probe version never qualify). E9 pins item 3 (RED on C2: the field did not exist). Q1 seatStanding per state value, independent of each other, never qualified without scorer or store evidence, grants false (positive regression, already satisfied). Q2 each continuity policy routes as on the base, says not_qualified or unknown, names the policy, credit false; an acknowledgement never turns not_qualified into qualified and skips no requirement (positive regression). Q3 and Q4 the reachable outcomes of the four rules for an unknown and for a covered-and-not-qualified seat without recorded decision evidence: rule 1 policy_substitution, rule 2 reapproval_proposal, rule 3 responsibility_blocked (rule 4 refresh_evidence belongs to unknown access, covered by test/stage03a-substitution-rules.test.js, and is not reachable from a qualification loss). Q5 override seat and manual pick, one case each (unauthorized provider, billing-gated model, reviewer not independent, no capacity, not qualified without acknowledgement): the override gets exactly the answer an ordinary seat gets; a manual pick is refused with a manualNote and the route equals the route without the pick; an unknown manual pick does not bypass qualification (positive regressions; they pass on the patch). Q6 five tests (full model refused with model_cap, free model taken, one-seat model taken; alias and effort level and cross-adapter alias; Master seat; generation succession and unauthorized provider; post-admission path), RED proven for the post-admission test. Q7 every substitution carries rule id, cause, from and to (`assertJustified`, also through `sanitizeRouteSubstitution`). A scorer property found while building the fixtures and left as it is: the pool-relative scorer reads a candidate as unmeasured when another row of the same `models` list has no measurement at all, so an unknown alternative must be listed in the pool and not in `models` (recorded here so a future fixture does not read it as a router defect).
  - Fixture changes of C3a (data only; no assertion changed). test/manual-picks-configure.test.js: the three rows of "a string host and an object host select the same manual pick in both routing paths" carry `EVIDENCE.qualified` (the rule that refuses an unqualified manual pick stays). Three realigned fixtures: test/admission-rollback.test.js and test/admission-routes-active.test.js (the strategy carries the registry capability requirement of each role, a custom role takes its source role's; rows carry `EVIDENCE.measured`; `unmeasured` removes every measured key) and test/team-compatibility.test.js (same, plus the Deliverer needs no per-role override any more). Also test/role-pool-band.test.js (the picked model of the manual-pick test carries evidence) and test/core-hook/unverified-review-row.test.js (the qualifying proof is the evidence file, seeded the way a probe records it). Changed assertion lines against 10e986a9d: none (git diff of the test directory holds no removed assertion).
  - Results of C3a. V1 76 of 76; V2 263 of 263; V3 185 tests, the same 4 baseline failures (access-fail-closed-router verify-access cause timeout regex; role-aptitude-port buildAiTeam and buildEfficientTeam `unmeasured` vs `no_candidate_available`; role-registry S41 golden); V4 31 of 31; V5 1156 of 1156 (the patch run had one failure, test/manual-picks-configure.test.js, fixed by the fixture); V6 `git diff --stat 10e986a9d -- src`: approval-authority.js, project-router.js, route-substitution.js, service.js (108 insertions, 52 deletions).
  - C3b (feat(team): judge the official team route through the shared authority). `officialTeamRoute` asks `seatStanding` for the seat (item 7): the qualification is what the composition recorded (tier `recommended`, the same reading `evaluateOfficialApproval` has), any other tier is unknown and routes only under `official_provisional_tier`, which names itself and gives no credit; the approval, the selection and the seat's availability qualify nothing and every grant stays false. A seat on a provider outside the authorized ones is blocked with `reasonCode: provider_not_in_team` and a `why` that names the provider and the authorized list; no other team stands in (provider, model and agentName stay null, blockedAssignment and suggestedAlternative null). The answer gains `officialTeam.standing` (additive: provider, qualification, availability, eligibility, continuity, grants). `teamProviders` is an optional input (absent: the existing provider policy, never unlimited); service.js passes `preset.teamProviders` when the preset carries it. officialTeamRoute's callers: service.js (surface) and routing-input-cache.js lines 508 and 523 (outside the surfaces, not edited, no change needed: the seat they already pass carries provider, modelId and tier). The caller outside the surfaces is a stated limit: the cached official route cannot pass `teamProviders`, so it uses the central policy (claude, codex).
  - Q8 and the official route tests (C3b, 3 tests): two pin officialTeamRoute (recommended qualified, provisional unknown under the official tier with credit false, tier null or unknown never qualified, unavailable seat has no standing, blocked answer names its cause, other reason codes unchanged); Q8 runs the official fixture (test/helpers/official-approval-fixture.js): seatStanding, evaluateOfficialApproval and the router agree for a seat inside the policy, outside it (gap `evidence_insufficient`) and on a foreign provider (`new_provider` / unauthorized / `provider_not_in_team`), the approval grants are all false and the standing grants are false. RED on C3a source (3 of 3 fail), GREEN after.
  - Consumer table (item 9). How each reads the route answer fields; every new value is additive, none is read. delegated-write-admission.js: no route field (its `blockedReason` is its own admission row). operations.js: `pubPreview` copies a whitelist (decision, role, provider, model, assignmentSource, why, confirmationTarget, host), `pubTeam` reads `blockedReason` of the team snapshot rows, which are its own strings; neither reads seatQualification, substitutionRule, reasonCode or the new fields. setup-operations.js: its own `blockedReason` and `reasonCode` of setup actions, no route field. team-cli.js: line 939 reads decision, provider, model and why of readTeamRoute; `blockedReason` (lines 38, 1060) comes from assignment rows; `reasonCode` values there are official_team_execution_not_authorized and team_selection_unreadable (unchanged); the whole route is printed on `team route`, where the new fields appear additively. kairo-mcp.js: `kairo_team_route` returns the readTeamRoute answer whole as structuredContent (no output schema), new fields appear additively; no field is read. architect-cli.js: calls planExecution and returns the preview; reads no field. kernel/service.js: passes role, strategy and eligibility to resolveProjectRoute and returns the answer (no store). service.js: `toExecutionPreview` copies a fixed list (the new fields are dropped there) and `guard` compares `route.blockedReason` with the literal `model_cap_reached` (the new blocked reasons qualification_unknown, qualification_lost, provider_not_in_team, model_cap are other values). routing-input-cache.js: compares `route.blockedReason` with `model_cap_reached` (lines 471, 490); `reasonCode` at line 400 is the STALE blockedAssignment (B1) and 513 the seat's own. Official route consumers outside the list that read the answer: team-exec.js line 265 reads `officialTeam.execution.authorized` (now also false for an ineligible seat) and launch-decision.js lists the decision name OFFICIAL_TEAM_BLOCKED (unchanged). No consumer broke (V1 to V5, plus 3 official-route test files outside the lists: 15 of 15).
  - Kernel consumers of resolveProjectRoute and the evidence store (item 4, read-only inspection).
      - service.js routeProjectExecution (lines 3208, 3250, 3257 through `resolveRoute`): passes the persistent store of the call (or the injected one) and the account key. Integrated in C3a.
      - routing-input-cache.js readTeamRoute (lines 468, 473, 481): passes `owned.store` (persistent, or injected) and the account key. Already integrated; unchanged.
      - routing-input-cache.js bootstrap route (line 359, `bootstrapRouteArgs`, no strategy): no store and no approved seat, so no seat qualification question arises.
      - project-router.js internal re-entries (lines 376, 393, 414, 433): forward the input, store included.
      - kernel/service.js `route()` (`routeProject = resolveProjectRoute`, line 23): passes role, strategy and eligibility only, so the router reads an absent store (no local proof qualifies anything). src has no production importer of `createKernelService` (only tests: kernel-contracts, kernel-delegate, worker-events, project-strategy-store, run-spawn-adapter). KNOWN LIMIT, outside the surfaces, open for B3: not claimed as integrated.
  - Known limits (not closed): every production path reads owned evidence under the literal account key `default` (E4 shows separation between keys, not accreditation of the real identity); the service's other evidence readers stay on its own store `deps.ownedEvidenceStore ?? empty` (composition at lines 1739-1740, `manualAssignmentProblem`, `readSetup`, `activationBlockers`, `setProjectTeamAssignment`, the getters at lines 1428-1429, the seat checks at lines 1202, 2043, 2139, 2208, 2881, 3011), B3 must route them through the same persistent store; the kernel service above; the cached official route (no `teamProviders`); the cache's requalification pool (routing-input-cache.js line 417) is not filtered by `teamProviders` (B1 finding, unchanged). Still open: R5, route-level isolation, MA59, MA60 and MA61.
  - Findings for G and H. (1) Two Builders wrote under the real home (`.b3-scratch-path-tmp`) although the brief forbade it: the restriction existed only in the prompt and the transport did not enforce it. (2) In this unit the same slip happened once more: the writer created an empty directory under the real home (~/Desktop/x, by a stray `mkdir -p` in a verification command) and removed it within seconds (empty, created at 14:00:48); the real-home listing of `.b3*` and `.s03b*` at the end is empty. Both show that a restriction held only by a prompt is not a guarantee. (3) Kairo admitted an earlier launch with unknown quota ("Quota unknown; retaining qualified candidate without a guessed refill"); for G, an admission with unknown quota is a fact to review.
  - Results of C3b. V1 76 of 76; V2 263 of 263; V3 185 tests, the same 4 baseline failures; V4 34 of 34; V5 1156 of 1156; V6 `git diff --stat 10e986a9d -- src`: approval-authority.js, project-router.js, route-substitution.js, service.js (125 insertions, 55 deletions). Changed assertion lines against C3a: none (additions only).
  - Scratch (not deleted): /var/folders/31/6ktd_ddd0_76x3x8mdyhsmw40000gn/T/c3-Jpu8qj (HOME of every test run, runner and outputs).
- 03B-L6 (2026-12-02, Analyst decisions for the resume of 03B unit B2 (C3a and C3b); technical, not Owner authorizations; the quoted sentences are verbatim, Spanish).
  - "una prueba local validada de una responsabilidad puede constituir evidencia calificante. Los benchmarks generales no son la única fuente válida de aptitud."
  - "Una aprobación, acknowledgement o indicador administrativo no debe convertirse en calificación. La evidencia local tampoco debe invalidar evidencia negativa vigente."
  - "La ausencia o imposibilidad de cargar evidencia no concede calificación. Debe permanecer unknown y respetar S24. No recurras a decisionEvidence.ownedEvidence como fallback calificante."
  - "El objetivo es que CLI, MCP, Architect y servicio utilicen una fuente de evidencia coherente."
  - "Registra para G y H la reincidencia de escrituras no autorizadas bajo el home real."
  - Reuse `createPersistentRoleAptitudeEvidenceStore`, no other loader or store; one store instance per routeProjectExecution call, keeping explicit injection and account identity. The `decisionEvidence.ownedEvidence` copy is never qualifying evidence. Absent, corrupt or other-account evidence grants no qualification and keeps the other valid scorer verdicts. Provisional continuity cannot invalidate negative evidence. E4 shows separation between account keys, not accreditation of the real account identity while production uses `default`. For B3: the remaining service consumers that still use the empty store (listed in 03B-L5 Known limits). The decisions on overrides, independence, billing, capacity, admission and the maximum of two persistent responsibilities per physical model stay. For G: Kairo admitted an earlier launch with unknown quota ("Quota unknown; retaining qualified candidate without a guessed refill"). The edit surfaces grew 46 -> 47 (test/manual-picks-configure.test.js, data only). A manual pick of unknown qualification must not bypass the qualification requirements. The precedence of current negative evidence and the traceability `source: 'owned_evidence'` stay.
- Next step (03B): B3 (adoption of the official global team through the one evidence source, including the service readers and the kernel service listed above). R5, route-level isolation, MA59, MA60 and MA61 stay open.
