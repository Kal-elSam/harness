# Launch grants and quota reservations (Phase 3)

Objective: fail-closed, account-scope launch grants with shared quota reservations, so no Kairo-governed delegation starts without an authorized, budget-backed grant.
Branch: feat/launch-grants (base 24c2aa00c). Delivery: ask-on-risk. Test runner: `node --test` (focused: `env -u CODEX_HOME node --test test/launch-authority.test.js test/launch-authority-processes.test.js`).
Slices: A = transactional core (this document's T1-T6, done). B = CLI command, team-exec.js, hooks and agents (pending, out of Slice A).

## Specs

Authorization (Sam, verbatim essentials): ONE account-scope instance of the existing ledger module for shared quota reservations; no second persistence engine, no second locking implementation.

- S1. "Las reservas pertenecen a la cuenta/proveedor, no al proyecto."
- S2. "Dos proyectos no pueden comprometer simultáneamente el mismo presupuesto disponible."
- S3. "Vincular grant, reserva, tarea, rol, agente, modelo, permisos y workspace."
- S4. "Garantizar consistencia entre la emisión del grant y su reserva. Preferir una misma autoridad transaccional con referencias desde el ledger del proyecto."
- S5. "Si existen escrituras separadas, implementar recuperación idempotente y compensación ante fallos parciales."
- S6. "Revalidar autorización y presupuesto al consumir."
- S7. "Garantizar consumo único atómico."
- S8. "No liberar reservas de ejecuciones activas por expiración del grant."
- S9. "Conciliar observaciones y reservas sin contabilizar dos veces el consumo."
- S10. "No atribuir automáticamente a un agente las variaciones globales de cuota."
- S11. "Permitir posteriormente el equipo oficial aprobado sin Git ni team analyze."
- S12. "Mantener los umbrales actuales (10, 30, 40 percent defaults in task-admission) hasta disponer de evidencia suficiente para calibrarlos."
- S13. Also: expiration, revocation, release of unused reservations, settlement and audit of the result, safe recovery after interruptions and concurrent processes, fail-closed for every Kairo-governed delegation.
- S14. Slice A is the CORE ONLY: no CLI command, no change to team-exec.js, hooks or agents (Slice B). Thresholds and ranking are not changed.

## Tasks

| ID | Specs | Route | Status | Evidence |
|---|---|---|---|---|
| T1 | S1, S2, S4 | inline-delegated (team-builder, Slice A) | done (Slice A) | RED: ERR_MODULE_NOT_FOUND for launch-authority.js; GREEN: 41 tests |
| T2 | S3, S6, S7 | same unit | done | tests 3, 13, 14 (promises and processes) |
| T3 | S5, S8, S13 | same unit | done | tests 4, 5, 6, 7, 8, 9 |
| T4 | S9, S10 | same unit | done | tests 11, 15 |
| T5 | S12 | same unit | done | test 17 plus existing task-admission tests |
| T6 | S4, S11 | same unit | done (core); S11 needs Slice B wiring | launch-authority.js takes a binding, never reads Git or team analyze |
| T7 | S13, S14 | Slice B: CLI, team-exec.js, hooks, agents, project-ledger launch-row lookup (`hasLaunchRow`) | pending | none |

- T1: `withLedgerTransaction` and `accountLedgerPath` in src/global/team/launch-ledger.js; account ledger module src/global/team/launch-authority.js (HMAC key, fold, issue).
- T2: consume re-verifies MAC, state, every binding field and fresh trusted quota; single use under the ledger lock.
- T3: single-row grant+reservation; failed-write rollback; reconcile with an injected `hasLaunchRow`; expiry never releases an active execution; window reset voids reservations.
- T4: reservedCosts drops a consumed grant once a trusted observation post-dates consume plus the settle lag; `bracketed` only in the clean interval case.
- T5: reservations use estimateTaskCost and admit unchanged (10, 30, 40).

## Log

- L1 (Sam's request, verbatim essentials): "Implement Slice A (the transactional core) of Phase 3 launch grants and quota reservations ... Sam authorized ONE account-scope instance of the existing ledger module for shared quota reservations (no second persistence engine, no second locking implementation)." Invariants 1-12 as quoted in S1-S12. "Also: expiration, revocation, release of unused reservations, settlement and audit of the result, safe recovery after interruptions and concurrent processes, fail-closed for every Kairo-governed delegation. This slice is the CORE ONLY. No CLI command, no change to team-exec.js, hooks or agents (Slice B). Do not change thresholds or ranking."
- L2 (design, Slice A): D1 one account ledger file `sessions/_account/authority-ledger.jsonl`; D2 row sources grant, consume, revoke, release, settle, violation (a grant row contains its reservation); D3 HMAC-SHA256 per row with `.harness/authority.key` (blocks forged flags, not hostile same-user code); D4-D9 as implemented in launch-authority.js; D10 fault-injection seam `ledgerDeps.fsOps.open`.
- L3 (Slice A result): 41 new tests green (36 in-process, 5 with real child processes); existing ledger, admission and usage-sample suites unchanged and green (193 tests in the verification set).
- L4 (known limits, for Slice B): after a settle and before the next trusted observation, availability can be overstated because the settled reservation stops counting while the observation may not contain its spend yet; the caller should refresh the observation before settling. The lock clock is the real clock, separate from the logical clock the operations take. `hasLaunchRow` must be implemented against the project ledger by Slice B; without it reconcile never releases a consumed grant.
