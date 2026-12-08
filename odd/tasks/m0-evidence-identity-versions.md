# M0: evidence benchmark identity versions in Kairo capability scoring
Objective: give Terminal-Bench Science and each CursorBench version their own cohorts; keep unknown or ambiguous versions out of every versioned cohort.
Branch: fix/m0-evidence-identity-versions (base fb5c1fb99, head of integration/der-recovery). Delivery strategy: ask-on-risk. Runner: node --test.

## Specs
- S1: "Corregir N1: Terminal-Bench Science debe tener una identidad propia y no compartir cohorte con Terminal-Bench 2.0."
- S2: "Corregir N2: CursorBench debe distinguir explícitamente sus versiones."
- S3: "Garantizar que las versiones desconocidas o ambiguas no se incorporen silenciosamente a cohortes incompatibles."
- S4: "Añadir pruebas focalizadas de normalización, scoring y regresión." and "Preservar el comportamiento de las identidades no afectadas."
- Evidence: "Presentar el diff, archivos afectados, pruebas ejecutadas y comparación de los resultados del scoring antes y después. Identificar qué candidatos o responsabilidades estaban afectados por las mezclas incorrectas. No interpretar un cambio de ranking como cualificación automática."
- Out of scope: "No modificar las políticas de proveedores, los pisos de cualificación ni la composición de equipos." No M1-M5 work, no new data rows, no new benchmarks or sources, no admission-policy change.

## Tasks
- T1 (S1-S4, delegated Builder): done after L2 widened the edit surface. RED: test/benchmark-identity-versions.test.js 13 tests, 7 fail on the unmodified code. GREEN: 13 of 13 pass. Seven existing tests in test/capability-scoring.test.js used unversioned terminal-bench/cursorbench fixtures; per L2 they now carry explicit versions and the :465 test is split in two. Commit: see git log of this branch.
- T4 (correction, S1-S4, delegated Builder): done. Single correction batch for F1-F4 (L3). RED: test/benchmark-identity-versions.test.js 23 tests, 5 fail before the fix (shared matcher missing, V2/V4 conflicting version pooled, default-evidence matcher, lone newer version erasing an older percentile for cursorbench and terminal-bench); model-intelligence.test.js terminal-evidence assertion fails with benchmarkVersion "test". GREEN: 23 of 23, plus 327 of 327 on the verification set and 285 of 285 on the default-preset importers. Commit: the commit after d6f6c59ab on this branch.
- T2 (full suite, team-test-runner): pending.
- T3 (independent review): pending.

## Log
- L1 (2026-12-08), owner authorization:
  - S1: "Corregir N1: Terminal-Bench Science debe tener una identidad propia y no compartir cohorte con Terminal-Bench 2.0."
  - S2: "Corregir N2: CursorBench debe distinguir explícitamente sus versiones."
  - S3: "Garantizar que las versiones desconocidas o ambiguas no se incorporen silenciosamente a cohortes incompatibles."
  - S4: "Añadir pruebas focalizadas de normalización, scoring y regresión." and "Preservar el comportamiento de las identidades no afectadas."
  - Evidence: "Presentar el diff, archivos afectados, pruebas ejecutadas y comparación de los resultados del scoring antes y después. Identificar qué candidatos o responsabilidades estaban afectados por las mezclas incorrectas. No interpretar un cambio de ranking como cualificación automática."
  - Out of scope: "No modificar las políticas de proveedores, los pisos de cualificación ni la composición de equipos."
- L2 (2026-12-08): The orchestrator adjudicated the edit surface and added test/capability-scoring.test.js for fixture versions and the split of the old :465 test. The unversioned-row convention behind the old :465 test is superseded by owner S3 ("Garantizar que las versiones desconocidas o ambiguas no se incorporen silenciosamente a cohortes incompatibles"). S15's intent, that vendor snapshots count as weighted evidence, is preserved through versioned rows.
- L3 (2026-12-08): The independent review (other vendor) returned verdict fail with F1-F3 major and F4 minor. F1: a terminalBenchV2/V4 row with another explicit version still pooled, and default-evidence.js held a second matcher. F2: a lone newer-version row erased a valid older-version percentile (already true on base fb5c1fb99 for terminal-bench 4.0 vs 4.1; no existing test pinned it). F3: fixtures depended on unversioned rows (official-team-owner-decisions.test.js L8 item 1; model-intelligence.test.js benchmarkVersion "test"). F4: rejection tests did not cover gap values, generation measurements and default-preset role evidence. This is the single correction batch; d6f6c59ab is not amended.
