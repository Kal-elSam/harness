# B3.0 pilot reproduction

Objective: reproduce the pilot deterministically on the stage 03 sources and pin what persists, tests only. Branch: `b3/pilot-reproduction`, base `19c6479f1`. Delivery: one commit (tests and documentation), no push. Test runner: `node --import ./test/helpers/test-isolation-preload.mjs --test test/b3-pilot-reproduction.test.js`.
Scope: `test/b3-pilot-reproduction.test.js`, `test/fixtures/b3-pilot-reproduction/world.json`, this document. Nothing in `src/` changes. Only Claude and Codex, current families only. Prior diagnosis lives in Engram `architecture/b3-dynamic-team-composition` (#15493) and is not repeated here.

## Specs

- S1. "Verificar la inclusión de todos los modelos vigentes en los pools."
- S2. "Verificar la actualización de equipos default."
- S3. "Determinar si las excepciones Model cap overflow y Only adequate option son alcanzables."
- S4. "Convertir los resultados observados en aserciones reproducibles."
- S5. "Registrar la contradicción entre reapprovalRequired y su explicación."
- S6. Capacity scenarios: "Claude con capacidad suficiente y Codex restringido." / "Codex con capacidad suficiente y Claude restringido, pero capaz de revisar." / "Ambos con capacidad suficiente." / "Un proveedor completamente agotado."
- S7. "No declares independencia cuando la autoría sea desconocida. No exijas una composición imposible cuando no exista capacidad de revisión independiente."
- S8. "El máximo de dos roles es por modelo y no admite excepciones automáticas."
- S9. "Utiliza exclusivamente Claude y Codex y las familias vigentes descubiertas." / "No implementes cambios en src/." / "Un commit de pruebas y documentación, sin proveedores reales, cambios globales, instalaciones ni push."

## Tasks

- [x] T1 (S1, S2, S8) pool membership and default team. Route: inline. Evidence: tests 1-6, 22/22 pass.
- [x] T2 (S3) reachability of the two explanations. Route: inline. Evidence: tests 7-8.
- [x] T3 (S6, S7) capacity scenarios and authorship. Route: inline. Evidence: tests 9-21.
- [x] T4 (S5) reapprovalRequired contradiction. Route: inline. Evidence: last test.
- [x] T5 commit (tests and documentation). Evidence: the single commit that contains this document (a commit cannot name its own hash; read it from `git log -1 -- odd/tasks/b3-pilot-reproduction.md`).

Route declaration: all tasks inline; no Mapping, Writer or Verification trigger held (one understood change, tests only, `Risk: none`).

## Findings

Every row is pinned by an assertion; a row marked KNOWN DEFECT pins behavior that contradicts the stated policy and must be flipped by whoever fixes it.

| # | Spec | Finding | Test |
| - | - | - | - |
| F1 | S1 | All 11 models of the synthetic world (7 current, 4 superseded) reach the recommendation pool and the generation inventory. Pool membership is not a seat: the current `gpt-6.1-terra` is in the pool and holds no role. | `pool: ...`, `default team: the generation inventory...` |
| F2 | S2 | With the generation inventory the default team excludes exactly the 4 superseded models and seats only current ones (Technical Lead `gpt-6.2-astra`, Builder `gpt-6.2-sol`). Without the inventory nothing is excluded and the Builder falls on `gpt-6.1-terra`. Adding the 6.2 successors moves only Technical Lead and Builder. The Deliverer seat is a standard-list fallback, never evidence-backed. | `default team ...`, `default team update ...` |
| F3 | S3 | `Model cap overflow` is unreachable. `assignCoordinatedTeamOnce` fixes `const strictModelCap = true` (`model-intelligence.js:1980`), so the overflow branch of `capReason` (`:2422`) never selects its text. A 40-world seeded sweep never produced it. | `"Model cap overflow" is unreachable ...` |
| F4 | S3 | `Only adequate option` is reachable through its concentration variant (`only-adequate-concentration`): a 4-model world where the demanding Security Reviewer keeps its only candidate that avoids a repeat. The floor variant (`only-adequate-floor`, efficient mode, single-candidate band) was not reproduced and is not claimed. | `"Only adequate option" is reachable ...` |
| F5 | S8 | No model holds more than two roles. A third role is left incomplete with `Strict model cap (2): every qualified model for this role already holds 2 roles. The team is incomplete for this seat`; no automatic exception exists. | `model cap ...` (2 tests, plus the sweep) |
| F6 | S6, S7 | Capacity table below. Restricted but non-zero quota keeps both roles routable. A fully exhausted provider makes its own seats WAIT until its weekly reset. When the independent provider is exhausted the Reviewer waits with `independent_reviewer_unavailable_now`; no same-provider composition is forced. | `capacity ...` (10 tests) |
| F7 | S7 | KNOWN DEFECT: the Reviewer route reports `independence: "independent"` and `reviewIndependence.level: "preferred"` with no authorship, one unidentified writer, or incomplete effective authors. Only a supplied effective authorship carries the honest flag (`authorship.complete: false`, gap `writer_unidentified`). When no authorship is supplied there is no authorship record at all. A known Codex author correctly blocks (`no_independent_reviewer`). | `KNOWN DEFECT: the Reviewer route labels independence...`, `authorship known ...` |
| F8 | S5 | KNOWN DEFECT: `Technical Lead` with a stale entitlement returns `WAIT_FOR_PROJECT_TEAM`, `blockedReason: entitlement_unverified`, `reapprovalRequired: true`, `decisionClass: structural_change_requires_reapproval`, while `why` says "nothing was substituted and reapproval is not needed yet". | `KNOWN DEFECT: an unverified entitlement ...` |

Capacity table (percent remaining, 5h/weekly). Expected route of Builder and Reviewer.

| Scenario | Claude / Codex | Claude-Builder team (Builder, Reviewer) | Codex-Builder team (Builder, Reviewer) |
| - | - | - | - |
| Claude sufficient, Codex restricted | 90/90 vs 5/8 | sonnet-5-5, gpt-6.2-sol | gpt-6.2-sol, sonnet-5-5 |
| Codex sufficient, Claude restricted but able to review | 5/8 vs 90/90 | sonnet-5-5, gpt-6.2-sol | gpt-6.2-sol, sonnet-5-5 |
| Both sufficient | 90/90 vs 90/90 | sonnet-5-5, gpt-6.2-sol | gpt-6.2-sol, sonnet-5-5 |
| Claude exhausted | 0/0 vs 90/90 | Builder WAIT until Claude weekly reset (+4d), Reviewer gpt-6.2-sol | Builder gpt-6.2-sol, Reviewer WAIT `independent_reviewer_unavailable_now` (+4d) |
| Codex exhausted | 90/90 vs 0/0 | Builder sonnet-5-5, Reviewer WAIT `independent_reviewer_unavailable_now` (+7d) | Builder WAIT until Codex weekly reset (+7d), Reviewer sonnet-5-5 |

## Restrictions met

- This worktree has no `node_modules` and installs are out of scope. `default-team-bootstrap.js` and `team-cli.js` import `zod` through `setup-operations.js`, so `kairo team default` and `buildDefaultTeamBootstrap` cannot load here. The default-team assertions go through `buildAiTeam`, the selector `buildDefaultTeamBootstrap` wraps, with the same arguments. Bootstrap-only behavior (billing gate, withheld seats, evidence policy) is not covered. The CLI route test `official-team-generation.test.js` and the rest of the suite need an installed tree.
- The host write policy answered `direct` for edit tools inside the project root; shell file writes are denied, so scratch probes ran inline and no scratch file was created.
- Observed but not pinned: with 2 models and 5 official roles the selector returned 4 entries and silently omitted the fifth (`Deliverer`) instead of reporting an incomplete seat. Not asserted because the cause was not isolated; carry to B3 as an open question.

## Log

- L1 (2026-12-02), user request verbatim: "Retoma B3.0 desde el worktree b3-pilot-reproduction, base 19c6479f1. Recupera la reproducción en memoria ya realizada y los scripts existentes del scratchpad. No repitas la investigación. Completa únicamente los tres archivos autorizados: test, fixture sintético y documento ODD." The remaining text of the request is quoted in S1-S9.
- L2: scripts recovered from the earlier session scratchpad and re-run to obtain observed outputs; the synthetic world and the 22 tests were derived from those outputs. Verification: 22 of 22 pass; one expectation flipped in the test file made exactly that test fail and was restored.
- L3: Risk: none. Tests and documentation only; no `src/`, global config, provider call, install or push.
- Next: commit (T5), then B3 decides which KNOWN DEFECT rows to fix first (F7, F8) and whether to remove the dead overflow branch (F3).
