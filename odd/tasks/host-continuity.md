Objective: Kairo recovers the decisions in force before deciding, after compaction and across hosts.
Branch: feat/host-continuity (worktree ../agentic-harness-worktrees/host-continuity). Test runner: `node --test`.

## Specs

- S1. Pin the owner decision documents in Engram so they are injected after compaction. Owner (verbatim): "entonce porque no entrar y revisas memorias? nodos? tenemos todo ahi y no tienes acceso a el? no recuerdas?"
- S2. Store the owner decision documents in the repo as canonical sources, verbatim.
- S3. Decision Registry: an index of those documents with id, status, source and revision. Spec ids are namespaced by feature.
- S4. Context hydration at session start, resume and after compaction (kairo context hydrate, host hook). Not authorized for implementation yet; design pending.
- S5. Decision Guard for governed operations over the registry. Not authorized for implementation yet; design pending.

Authorization for S1 to S3 (owner, verbatim): "si, autorizado, haz los pasos 1 a 3". Order given by the owner (verbatim): "SI, DEPSUES DE SOLUCIONAR LA PERDIDA DE MEMORIAS".

## Tasks

| ID | Specs | Route | Status | Evidence |
|----|-------|-------|--------|----------|
| T1 | S1 | inline | done 2026-11-16 | Engram observations 10086, 10095, 10096 and 10303 pinned |
| T2 | S2 | delegated | done pending parent check | Risk: none; docs/decisions/OD-KAIRO-*.md |
| T3 | S3 | delegated | done pending parent check | Risk: none; docs/decisions/registry.json, docs/decisions/README.md, test/decision-registry.test.js |
| T4 | S4 | design | not started, needs owner approval | |
| T5 | S5 | design | not started, needs owner approval | |

## Log

- L1 (2026-11-16, owner, verbatim): "entonce porque no entrar y revisas memorias? nodos? tenemos todo ahi y no tienes acceso a el? no recuerdas?" / "si, autorizado, haz los pasos 1 a 3" / "SI, DEPSUES DE SOLUCIONAR LA PERDIDA DE MEMORIAS"
- L2 (2026-11-16, diagnosis, verified by the orchestrator): after compaction the Engram hook post-compaction.sh injects recent observation titles and up to 20 pinned observations; only one observation was pinned and none of the decision documents. The hook text orders mem_session_summary and mem_context and the host skipped both; nothing enforces it. The compaction summary named no decision document. ADAPTIVE_TEAM_LIFECYCLE existed in no repo file. Spec ids repeat across feature documents (S16 in three, S17 in two). The S16 of evidence-standard-team was written on 2026-11-16 and no S17 existed there; the decisions of 2026-11-14 are the OD-KAIRO documents.
- L3 (2026-11-16): files created by T2 and T3, with the sha256 of each document file:
  - docs/decisions/OD-KAIRO-DYNAMIC_MODEL_CATALOG_AND_CELL_COMPOSITION.md sha256:ca39189d63892f2c4edb345b74b1fb3b83ae17b21de4bf9fb0abba9598579e48
  - docs/decisions/OD-KAIRO-ADAPTIVE_TEAM_LIFECYCLE.md sha256:bee33c5a6ce3193a0a85b738ef13dab42fd86693ef9b66631b457bd3cab28773
  - docs/decisions/OD-KAIRO-PERSISTENT_HOST_CONTINUITY.md sha256:4cce987ad089d2a9b99b5aa8de63fd3a428a901a75b17589a679cdd26784928f
  - docs/decisions/OD-KAIRO-UNIFIED_CONTEXT_AND_DECISION_CONTINUITY.md sha256:1d09f0cf84d42b50402e3b114795c2dab0ad1a261789ae2b2b6064610af0fa01
  - docs/decisions/registry.json, docs/decisions/README.md, test/decision-registry.test.js
