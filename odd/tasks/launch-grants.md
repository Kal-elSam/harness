# Launch grants and quota reservations (Phase 3)

Objective: fail-closed, account-scope launch grants with shared quota reservations, so no Kairo-governed delegation starts without an authorized, budget-backed grant.
Branch: feat/launch-grants (base 24c2aa00c). Delivery: ask-on-risk. Test runner: `node --test` (focused: `env -u CODEX_HOME node --test test/launch-authority.test.js test/launch-authority-processes.test.js`).
Slices: A = transactional core (T1-T6, done, checkpoint bd319992a). A.1 = corrective cut for the independent review of bd319992a (T8, done). B = CLI command, team-exec.js, hooks and agents (pending, out of A and A.1).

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
| T8 | S5-S10, S13 | Slice A.1 (team-builder): findings F1-F14 of the review of bd319992a | done | per-window holds, active holds never dropped, post-settle hold, hasLaunchRow outside the lock plus fencing, key loss and recovery, derived cost, account_changed, in-lock clock, short write and requestId, strict bindings, usage-samples minimum |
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
- L5 (Slice A.1, corrective cut; Sam's principle: when uncertainty remains reconciliation stays CONSERVATIVE, never under-commit, refusing more is acceptable): F1 reservations are held per window (five-hour part until the five-hour reset, weekly part until the weekly reset), expressed to admit() by subtracting the held points from the trusted windows and passing no reservedCosts (admitAgainstHolds; a differential test pins equality with admit's own handling for one reservation, thresholds untouched). F2/F3 an active (consumed or orphaned) reservation is never dropped because an observation exists; after settle a post-settle hold ends only at the window reset, at the cap, or by a proven drop (observation of the same window instance at least the settle lag after settle, strictly below the consume-time baseline of THAT window; the drop is shared out once across settled grants; a clean bracketed delta shrinks the five-hour hold). F4 hasLaunchRow runs outside the lock with a per-call timeout, the release happens in a re-folded transaction only for the same consume row, and withLedgerTransaction fences on the lock owner token (lock_lost). F5 key loss or any unverifiable row fails every mutation closed (key_lost, ledger_unauthenticated); recoverAuthority archives, re-keys and freezes issuing for max run plus ttl; open consumed grants are pruned only once nothing can still be held and are reported as overdue otherwise. F6 the cost is derived inside the authority from the real project history and samples (default tier 10, 30, 40 without history); the public estimate parameter is gone and only internalTestSeams.estimate remains for tests. F7 consume uses the stored budgetKey and refuses account_changed. F8 the clock is sampled under the lock. F10 latestObservedWindows takes the minimum over the live rows of the latest window instance per bucket. F12 a short write is a failed write and issueGrant takes an idempotent requestId. F13 bindings are never truncated (binding_invalid) and an unresolvable workspace fails closed on issue and consume.
- L6 (decision for Sam): maxPostSettleHoldMs defaults to 30 minutes (DEFAULT_MAX_POST_SETTLE_HOLD_MS). It is NOT a measured value: it is the explicit bound on the residual uncertainty about when a settled run's spend shows up in the trusted observations (the trusted evidence TTL is also 30 minutes). Shorter risks over-committing after a lagging observation; longer only refuses more. Calibrate it when there is evidence, like the 10, 30, 40 thresholds.
- L7 (F9, Slice B scope, not implemented): the core is NOT an authorization gate. It proves that this exact binding was granted budget and consumed once. Slice B must add the current-authorization check (approved strategy, official team, permissions) at consume time. Slice B launch protocol: the launch step must re-read that the grant is still consumed (not released) immediately before spawning, and must write the project-ledger launch row with the consume's executionId so reconcile's hasLaunchRow can answer; refresh the trusted observation before settle where possible.
- L8 (account identity, deliberately unchanged): accountFingerprint from claude-entitlement.json is NOT wired. It is not yet proven to be the same account that produced the quota observation, so the account identity of the budget stays exactly what latestObservedWindows derives from the observation rows themselves (a verified fingerprint of the observed account, or provider-shared).
