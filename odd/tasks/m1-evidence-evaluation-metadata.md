# M1: additive evaluation metadata on Kairo evidence rows
Objective: store, on an evidence row, who made the model, who ran the evaluation, how and when, without changing any scoring, admission, qualification, routing or policy behavior.
Branch: feat/m1-evidence-evaluation-metadata (base 27efdcc7a, the accepted M0 candidate fix/m0-evidence-identity-versions; the M1 diff is 27efdcc7a..HEAD). Delivery strategy: ask-on-risk. Runner: node --test.

## Specs
- S1 (objective): "Ampliar de forma aditiva el almacenamiento de evidencia mediante los mecanismos existentes, sin modificar scoring, admisión, cualificación, routing ni políticas."
- S2: "1. Conservar el objeto opcional evaluation y los metadatos propuestos."
- S3: "2. Preservar el valor original de effort y su normalización cuando estén documentados."
- S4: "3. No inventar harness, evaluador, fechas, relaciones o configuraciones desconocidas."
- S5: "4. Distinguir fabricante, proveedor de acceso, creador del benchmark, evaluador y publicador."
- S6: "5. Mantener la independencia metodológica como una decisión posterior de admisión."
- S7: "6. No invalidar una evaluación histórica únicamente por antigüedad."
- S8: "7. Si se calcula evaluationKey, garantizar que identifique la evaluación efectiva y no solamente una combinación de modelo y benchmark. Si la identidad es insuficiente, conservar null."
- S9: "8. La ausencia de evaluationKey no debe cambiar el tratamiento actual de las filas históricas. La deduplicación efectiva y las nuevas restricciones de admisión corresponden a M2 y M3."
- S10: "9. No incorporar nuevas filas de benchmarks en M1. Utilizar fixtures para probar los casos de republicación."
- S11 (validation): "Compatibilidad de registros históricos." / "Persistencia y recuperación del nuevo objeto." / "Compatibilidad del caché de routing." / "Preservación de metadatos desconocidos." / "Validación de campos inválidos." / "Diferencial con cero cambios en percentiles, gaps, evidencia por rol, presets y selectores." / "Pruebas focalizadas y revisión independiente proporcional."
- S12 (limits): "No modificar el candidato aceptado ni integrar automáticamente sus cambios en integration/der-recovery." / "No activar el contrato de admisión." / "No ejecutar C1–C5, M2–M5, sondas de modelos, instalaciones, merge, push ni activaciones."

Assumptions (marked, not owner-stated):
- A1: the evaluation object is stored in one canonical shape: every group present, every unknown leaf null. A caller may omit any field; the stored copy fills it with null, never with a default value.
- A2: evaluationKey is derived by addEvidence from the row's registry identity id plus the evaluation parts. A caller-supplied evaluationKey is type-checked and then discarded, so a stale or forged key cannot persist (this also keeps a routing-cache hydrate from throwing on an old key).
- A3: the model identity in the key is the registry identity id (adapterId:modelId). The registry does not unify identities across providers (see its header), so the same evaluation attached to two provider identities yields two keys.
- A4: `publisher` of a shipped row is the row's own `source` id verbatim (the repo's identifier of the publishing channel); no display name is invented.
- A5: ingestion never throws for a source quirk: a blank, malformed or non-finite source value becomes null in the evaluation object. Strict rejection applies to values a caller passes to addEvidence.
- A7: Artificial Analysis `creatorName` (the creator name AA publishes for a model) is the modelMaker. The relay origin named by an OpenRouter row's own `source` field is the evaluator of that row. Both are structured fields, not parsed text.
- A8: unresolved, so left null: what a score row `date` of the independent snapshot means (the file never says), what OpenRouter `last_run_timestamp` means for a relayed value, and who evaluated an Artificial Analysis or a vendor row (no field names an actor). Those stay in each row's existing `date` field and no evaluated date or evaluator is claimed.
- A6: an effort class is valid when it is in VARIANT_CLASS_ORDER (the closed class set of benchmark-effort-variant.js). A free-text status is invalid; only current, historical or withdrawn are accepted.

## Tasks
- T1 (S2-S10, delegated Builder): validator and evaluationKeyOf in benchmark-provenance.js, additive `evaluation` in addEvidence, declared facts in the official, independent, Artificial Analysis and OpenRouter ingestion paths. Status: done. RED: test/evidence-evaluation-metadata.test.js 23 tests, 20 fail on base 27efdcc7a (the 3 that pass are the historical-shape test and two tests that cannot see a silently dropped field); after the validator, key and registry 17 pass and the 6 source-ingestion tests still fail; GREEN: 23 of 23. Focused set 244 of 244; the 43 top-level test files that import a changed module plus 4 routing-cache consumers, 985 of 985. No existing test pin changed. Commit: see git log of this branch.
- T2 (S11, differential): done. Scratch HOME copies of the production caches, M0 worktree at 27efdcc7a vs this branch, 22 identities, 21 catalog models, 7 capabilities, 25 roles, presets at high, medium and low, bestEfficientModelPerRoleGlobal, buildEfficientTeam, buildAiTeam: byte-identical after normalizing the scratch path; the baseline is deterministic (two M0 runs identical). Rows carrying an evaluation per source and non-null evaluationKey: artificial-analysis-free 176/176 and 0; openrouter-benchmarks:openrouter 38/38 and 0; openrouter-benchmarks:design-arena 13/13 and 0; anthropic-official 12/12 and 0; openai-official 5/5 and 0; tbench-leaderboard 8/8 and 0.
- T3 (independent review): pending, orchestrator.

## Log
- L1 (2026-12-08), owner authorization:
  - Objective: "Ampliar de forma aditiva el almacenamiento de evidencia mediante los mecanismos existentes, sin modificar scoring, admisión, cualificación, routing ni políticas."
  - Corrections to the specification: "1. Conservar el objeto opcional evaluation y los metadatos propuestos." / "2. Preservar el valor original de effort y su normalización cuando estén documentados." / "3. No inventar harness, evaluador, fechas, relaciones o configuraciones desconocidas." / "4. Distinguir fabricante, proveedor de acceso, creador del benchmark, evaluador y publicador." / "5. Mantener la independencia metodológica como una decisión posterior de admisión." / "6. No invalidar una evaluación histórica únicamente por antigüedad." / "7. Si se calcula evaluationKey, garantizar que identifique la evaluación efectiva y no solamente una combinación de modelo y benchmark. Si la identidad es insuficiente, conservar null." / "8. La ausencia de evaluationKey no debe cambiar el tratamiento actual de las filas históricas. La deduplicación efectiva y las nuevas restricciones de admisión corresponden a M2 y M3." / "9. No incorporar nuevas filas de benchmarks en M1. Utilizar fixtures para probar los casos de republicación."
  - Validation: "Compatibilidad de registros históricos." / "Persistencia y recuperación del nuevo objeto." / "Compatibilidad del caché de routing." / "Preservación de metadatos desconocidos." / "Validación de campos inválidos." / "Diferencial con cero cambios en percentiles, gaps, evidencia por rol, presets y selectores." / "Pruebas focalizadas y revisión independiente proporcional."
  - Limits: "No modificar el candidato aceptado ni integrar automáticamente sus cambios en integration/der-recovery." / "No activar el contrato de admisión." / "No ejecutar C1–C5, M2–M5, sondas de modelos, instalaciones, merge, push ni activaciones."
