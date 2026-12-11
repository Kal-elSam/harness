# public-preview-parent-diagnostics
Objective: record metadata-only diagnostics for parent_message_absent (and the three sibling parent-transcript reasons) so its cause (write timing vs wrong path/session) can be determined.
Branch: fix/public-preview-blockers. Delivery: local work-unit commits only, no push. Runner: `node --import ./test/helpers/test-isolation-preload.mjs --test <files>`.

## Specs
- S1: "Implementar la instrumentación mínima propuesta para parent_message_absent."
- S2: "Registrar exclusivamente los metadatos necesarios para determinar sincronización y correlación."
- S3: "No registrar contenido del transcript, secretos ni credenciales."
- S4: "Utilizar fixtures deterministas para comprobar las hipótesis antes de efectuar lanzamientos reales."
- S5: "No introducir esperas, retries automáticos ni modificaciones de autoridad sin una causa demostrada."
- S6: "No debilitar facturación ni fijar modelos."
- S7: "Reutilizar los mecanismos existentes." / "No contratar APIs." / "No ejecutar benchmarks propios." / "No introducir modelos fijos." / "No fabricar crédito, consumo ni verdicts."
- S8: "Aplicar pruebas focalizadas y la revisión formal correspondiente."
- Scope of S1-S3 (owner brief, additive only): `diagnostic` on a parent_message_absent, parent_transcript_partial, parent_transcript_format_unknown or parent_transcript_unreadable refusal (bytes, mtimeMs, tailTruncated, parsed, shaped, assistant, torn, lastLineTorn, lastRowAt, sessionIdInRows, toolUseIdRef, idMentionedElsewhere, checkedAt); surfaced as `billing.diagnostic` in `check-agent --json`; recorded in the routing-trace row of a billing denial with the hook facts pathSource, hasSessionId, hasTranscriptPath, hasToolUseId; documented in docs/cli-reference.md. No waits, retries, authority or decision changes.

## Tasks
- T1 (S1-S6): ODD doc + RED tests H1-H7 and trace-row test in test/billing-parent-diagnostics.test.js. delegated. status: done. RED: see Log.
- T2 (S1-S3, S5-S6): telemetry facts, effective-model diagnostic, claude-hooks pass-through, routing-trace sanitizer, register.ts hook facts, docs. delegated. status: done. GREEN: see Log.
- T3 (S4, S8): differential check, verification commands, one work-unit commit. delegated. status: done.

## Log
- L1 (verbatim original request):
"""
**A. Facturación — autorizado**

Implementar la instrumentación mínima propuesta para parent_message_absent.

Registrar exclusivamente los metadatos necesarios para determinar sincronización y correlación.

No registrar contenido del transcript, secretos ni credenciales.

Utilizar fixtures deterministas para comprobar las hipótesis antes de efectuar lanzamientos reales.

No introducir esperas, retries automáticos ni modificaciones de autoridad sin una causa demostrada.

No debilitar facturación ni fijar modelos.

**C. Límites**

- Reutilizar los mecanismos existentes.
- No contratar APIs.
- No ejecutar benchmarks propios.
- No cualificar todo el catálogo.
- No introducir modelos fijos.
- No iniciar optimizaciones de contexto.
- No instalar ni activar un nuevo candidato.
- No fabricar crédito, consumo ni verdicts.

Aplicar pruebas focalizadas y la revisión formal correspondiente.
"""
- L2 (2026-12-11, coordinator): edit surface extended with src/global/observability/agent-session-telemetry.js, src/global/team/claude-hooks.js (billing.diagnostic pass-through), src/global/team/routing-trace.js (additive parentDiagnostic sanitizer, billing denials only), test/claude-hooks.test.js, test/billing-governed-paths.test.js, test/routing-trace.test.js (only to tolerate the additive key).
- L3 (2026-12-11, evidence): RED test/billing-parent-diagnostics.test.js on the base code: 13 tests, 9 failed (H1-H6, H7 decision, unreadable, trace row), 4 passed (previous-behavior guards, one-read spy, invalid-diagnostic drop, non-denial row). GREEN after implementation: 13/13. Router plugin (`node scripts/run-router-plugin-test.mjs`): 3 new hook tests failed without register.ts change, 984/984 pass with it.
- L4 (2026-12-11, evidence): differential check of `check-agent` on 13 fixtures, base `d57dae4` copy vs change: the only difference is the additive `billing.diagnostic` (absent, partial, foreign, other-session, unreadable); every other byte identical. Full suite: 1013 failures with the change, 1008 on a base copy; all are missing packages (@clack/prompts, zod, @modelcontextprotocol/server) and the 6 tests of test/core-hook/hook-legacy-differential.test.js fail identically on a base checkout with git history.
