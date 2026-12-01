# Stage 03.0 — Preparation and continuity

Objective: prepare stage 03 without new inference: backup of the stage 02 tip, A1 viability without inference, Codex identity evidence, available baseline, aptitude-plan dry run, decisions import status, F1 fix and this traceable requirements index; checkpoint before 03A.
Branch: integration/runtime-stage-03 from 8150cbfd9 (integration/runtime-stage-02 tip). Delivery: ask-on-risk, local work-unit commits, no push. Test runner: npm test (node --import ./test/helpers/test-isolation-preload.mjs --test).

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
| PL-09 | Plan §3 "Puente de probes" | Accredit the two-stage probe bridge; fix the help of src/cli.js:120 | 03A (help, Am. §7) | open |
| PL-10 | Plan §3 "Identidad servida Claude" | Accredit the client-reported Claude identity with a real probe | 03A model; real run 04 (mapped) | open |
| PL-11 | Plan §3 "Identidad servida Codex" | Implement or define alternative evidence for the Codex served identity | 03A (D3) | open (T2 evidence) |
| PL-12 | Plan §3 "Probes por rol" | Implement only the probes the evidence policy requires | 03B | open |
| PL-13 | Plan §3 "Generaciones" | Fix findings M1 and M2 of generation-competitiveness.js | 03A | open |
| PL-14 | Plan §3 "Aptitud estratégica, operativa y de revisión"; Am. §3, §4 | Strategic, operational and review aptitude criteria | 03A | open |
| PL-15 | Plan §3 "Equipo oficial (9 asientos)" | Accredit the official team; close the T16 gaps | 03B | open |
| PL-16 | Plan §3 "Aprobación oficial" | Migrate the fixed 8-model approval list to a policy | 03A | open |
| PL-17 | Plan §3 "Router de proyecto" | Project router and official approval read one authority | 03A | open |
| PL-18 | Plan §3 "Confianza en asiento aprobado" | Re-evaluate the approved seat (project-router.js:762-766) | 03A | open |
| PL-19 | Plan §3 "Regla de reaprobación F5" | Replace F5 with the four L15 rules (project-router.js:1057-1091) | 03A | open |
| PL-20 | Plan §3 "Independencia" | Authors per change and per model, not per team | 03A | open |
| PL-21 | Plan §3 "Riesgo implícito del rol" | Implicit role risk in the role registry; caller cannot lower it | 03A | open |
| PL-22 | Plan §3 "Ledger de lanzamientos" | Launch ledger as the authorship source | 03A | open |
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
| AM-02 | Am. §1; Plan §5 D10 | D10: the 2026-11-30 decision governs; no models or generations written in code | 03A | decided |
| AM-03 | Am. §2 | Review points R1 (stage 01-02 pending, in 03.0 when Codex quota returns), R2 (03A diff), R3 (03B-03E diffs) | 03.0 / 03A / 03F | open (R1 not run) |
| AM-04 | Am. §2; owner 2 | A1 environment viability without inference | 03.0 | partial (T1) |
| AM-05 | Am. §3, §4 | Five-identity model (requested, authorized, dispatched, client-reported, served) | 03A | open |
| AM-06 | Am. §4 | Aptitude dimensions extend the existing per-role weights; no new evaluators | 03A | open |
| AM-07 | Am. §4 | Master Orchestrator recommended by the active host, apart from the official team (MA56, G3) | 03B | open |
| AM-08 | Am. §4 | Performance and Efficiency: apply the price band on every route | 03B | open |
| AM-09 | Am. §4 | Two persistent responsibilities per physical model (modelRoleCap: 2) | 03B | kept |
| AM-10 | Am. §4 | All current and future families by discovery, no lists in code | 03A (mapped) | open |
| AM-11 | Am. §4 | Reusable global official team; team use default\|project without redundant analysis | 03B | open |
| AM-12 | Am. §4 | Learning from confirmed operational outcomes (173 pending verdicts) | 03C | open |
| AM-13 | Am. §4 | Evidence proportional to responsibility, risk and effects; no probes for the 28 roles | 03A (D1) / 03B | open (T4 proposal) |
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
| ST-24 | runtime-stage-02.md:167 | Per-role accreditation of approved seats; insufficient evidence blocks real operation | 03A | open |
| ST-25 | runtime-stage-02.md:168 | Hysteresis: a provider with no capacity is never a destination | 03C | open |
| ST-26 | runtime-stage-02.md:169 | Efficiency: the launch ledger records no session or directory | 03C (mapped) | open |
| ST-27 | runtime-stage-02.md:170 | Authorized set is a dynamic eligibility policy (L6-Q2, L15 item 1) | 03A | decided |
| ST-28 | runtime-stage-02.md:171 | Four substitution and reapproval rules (L15 item 2) | 03A | decided |
| ST-29 | runtime-stage-02.md:172 | Shared authority for router and official approval; fix F5 (L15 item 4) | 03A | decided |
| ST-30 | runtime-stage-02.md:173 | Continuous evaluation policy and budget for owner approval (L15 item 5) | 03B (D4) | open |
| ST-31 | runtime-stage-02.md:174 | A CLI version bump updates default-preset.manifest.json in the same commit | 03F (mapped) | open |

### ECC capability matrix, section 9.1 (14 capabilities)

| ID | Source | Title | Delivery | Status |
| --- | --- | --- | --- | --- |
| CAP-01 | matrix 9.1 row 1 | Dynamic model discovery (catalog adapters, Codex model/list reader) | 03A (mapped) | open |
| CAP-02 | matrix 9.1 row 2 | Lifecycle, generations and substitution (P0; V1-V3) | 03A | open |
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
| odd/tasks/evidence-standard-team.md:38 (S24: a superseded version stays eligible while accessible and supported) | D10: owner decision of 2026-11-30 (odd/tasks/runtime-stage-02.md:39, "Mantén los modelos superseded fuera de la selección ordinaria."), resolved in Am. §1 | Decided; not implemented (03A) |
| odd/tasks/ecc-consolidation-audit.md:39 L9 on docs/ecc-consolidation-audit ("Strategy C is not yet approved") | Owner decision 1, Estrategia C, 2026-12-01 | Decided; the audit branch is not edited |
| Absolute prohibition of orchestrator writes (owner global rule; installed write guard) | Owner decision 4, Delegación proporcional, 2026-12-01 | Decided. The installed write guard stays unchanged during 03.0; the guard change is a security change and goes to 03A with independent review (verifier precision 2, owner acceptance unconfirmed) |
| official-team-readiness.md:221 point 4 (approval identifies models) | D-OD1 and L15: the authorized set is a policy (Plan §4) | Decided; not implemented (03A) |
| Rule F5 | Four substitution rules of L15 (Plan §4) | Decided; not implemented (03A) |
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

Launch ledger for 03.0: cap 1 development launch (owner decision 6); used 1 (this launch). Review launches: 0 run.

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
