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
