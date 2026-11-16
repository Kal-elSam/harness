Objective: Kairo recovers the decisions in force before deciding, after compaction and across hosts.
Branch: feat/host-continuity (worktree ../agentic-harness-worktrees/host-continuity). Test runner: `node --test`.

## Specs

- S1. Pin the owner decision documents in Engram so they are injected after compaction. Owner (verbatim): "entonce porque no entrar y revisas memorias? nodos? tenemos todo ahi y no tienes acceso a el? no recuerdas?"
- S2. Store the owner decision documents in the repo as canonical sources, verbatim.
- S3. Decision Registry: an index of those documents with id, status, source and revision. Spec ids are namespaced by feature.
- S4. Context hydration. Kairo core builds a bounded Host Context Brief; host adapters inject it at session start, on resume and after compaction. The command is a pure read with no persistent suppression unless a session id is given. Authorized 2026-11-16.
- S5. Decision Guard. The authoritative boundary is the registration and replacement of decisions through kairo decisions add. The check is deterministic acknowledgement and provenance, not semantic contradiction detection. A proposal made only in chat has no deterministic control; this limit is stated in the docs. Authorized 2026-11-16.

Authorization for S1 to S3 (owner, verbatim): "si, autorizado, haz los pasos 1 a 3". Order given by the owner (verbatim): "SI, DEPSUES DE SOLUCIONAR LA PERDIDA DE MEMORIAS".

## Tasks

- T1 [S1] inline — Engram observations 10086, 10095, 10096 and 10303 pinned — done 2026-11-16
- T2 [S2] delegated — Risk: none; docs/decisions/OD-KAIRO-*.md — done pending parent check
- T3 [S3] delegated — Risk: none; docs/decisions/registry.json, docs/decisions/README.md, test/decision-registry.test.js — done pending parent check
- T4 [S4, S5] inline, unit 1 core commands — done, commit 6a448c39c (with dependencies linked: decision-registry 18, context-hydrate 7, decisions-cli 6, cli-help 7, continue 19, checkpoint-trigger 27, all passing)
- T5 [S4, S5] delegated, unit 2 host adapters — done pending parent check; uncommitted
- T6 [S4, S5] independent verification — pending

## Log

- L1 (2026-11-16, owner, verbatim): "entonce porque no entrar y revisas memorias? nodos? tenemos todo ahi y no tienes acceso a el? no recuerdas?" / "si, autorizado, haz los pasos 1 a 3" / "SI, DEPSUES DE SOLUCIONAR LA PERDIDA DE MEMORIAS"
- L2 (2026-11-16, diagnosis, verified by the orchestrator): after compaction the Engram hook post-compaction.sh injects recent observation titles and up to 20 pinned observations; only one observation was pinned and none of the decision documents. The hook text orders mem_session_summary and mem_context and the host skipped both; nothing enforces it. The compaction summary named no decision document. ADAPTIVE_TEAM_LIFECYCLE existed in no repo file. Spec ids repeat across feature documents (S16 in three, S17 in two). The S16 of evidence-standard-team was written on 2026-11-16 and no S17 existed there; the decisions of 2026-11-14 are the OD-KAIRO documents.
- L3 (2026-11-16): files created by T2 and T3, with the sha256 of each document file:
  - docs/decisions/OD-KAIRO-DYNAMIC_MODEL_CATALOG_AND_CELL_COMPOSITION.md sha256:ca39189d63892f2c4edb345b74b1fb3b83ae17b21de4bf9fb0abba9598579e48
  - docs/decisions/OD-KAIRO-ADAPTIVE_TEAM_LIFECYCLE.md sha256:bee33c5a6ce3193a0a85b738ef13dab42fd86693ef9b66631b457bd3cab28773
  - docs/decisions/OD-KAIRO-PERSISTENT_HOST_CONTINUITY.md sha256:4cce987ad089d2a9b99b5aa8de63fd3a428a901a75b17589a679cdd26784928f
  - docs/decisions/OD-KAIRO-UNIFIED_CONTEXT_AND_DECISION_CONTINUITY.md sha256:1d09f0cf84d42b50402e3b114795c2dab0ad1a261789ae2b2b6064610af0fa01
  - docs/decisions/registry.json, docs/decisions/README.md, test/decision-registry.test.js

- L4 (2026-11-16, owner authorization for S4 and S5, verbatim): "pueds debemos rslverlo todo, no puede quedar a medias".
- L5 (2026-11-16): the branch was rebased onto feat/evidence-standard-team because the installed runtime and the kairo-router plugin 0.9.1 come from that line and main is 307 commits behind it.
- L6 (2026-11-16, accepted plan critique): registration through kairo decisions add is the authoritative boundary and launch checks are supplemental; three registry states with governed commands refusing unverifiable sources; structured proposal header instead of free mentions; supersession only by explicit input; add validates the whole registry under a lock; blocking match uses ids, curated aliases and path mappings while term overlap is advisory; hydrate is stateless unless a session id is given; the feature document uses the task line format the existing parser reads.
- L7 (2026-11-16, unit 1 constraints): single writer, allowed surfaces only, no commits or remote effects. Baseline node --test test/continue.test.js: 17 pass / 2 fail (tests 13, 14); node --test test/checkpoint-trigger.test.js: 22 pass / 5 fail. CLI startup lacks @clack/prompts; dependencies are not changed.

- L8 (2026-11-16, unit 1 implementation): added decision-registry.js (shared validation, three load states, deterministic matching/headers/guard, locked atomic registration) and context-hydrate.js (bounded brief, canonical Git worktree resolution, post-stdout once markers). Added isolated scoped CLI parsing/early lazy dispatch, curated mappings, help and docs. Reused acquireRequestLock from architect-store.js; canonical root resolution and retry on directory-creation races were necessary to use it safely with concurrent adds and macOS temp aliases. No host adapters changed; no paths dropped.
- L9 (2026-11-16, observed verification): initial RED: node --test test/decision-registry.test.js had 6 pass / 8 fail; node --test test/context-hydrate.test.js had 0 pass / 5 fail (missing new modules). Subsequent RED assertions exposed malformed paths type throwing and subdirectory commands missing the worktree root; both fixed. Final: node --test test/decision-registry.test.js 18 pass / 0 fail (including incident acknowledgement and two independent-process adds); node --test test/context-hydrate.test.js 7 pass / 0 fail; node --test test/decisions-cli.test.js 4 pass / 2 fail; node --test test/cli-help.test.js 0 pass / 1 file-load failure. CLI/help failures are the baseline ERR_MODULE_NOT_FOUND for @clack/prompts; no dependencies installed or stubs used. node --test test/continue.test.js remains 17 pass / 2 fail (13 and 14); node --test test/checkpoint-trigger.test.js remains 22 pass / 5 fail (16–19 and 27). git diff --check passes. Unit 1 is partial pending real CLI/help execution in a dependency-complete environment; T5 adapters and T6 independent verification remain pending. Risk: item 1 (stored decision supersession), item 4 (cross-process lock ordering). Retained scratch root: /tmp/kairo-host-continuity-unit1.qwaCHc; earlier fixture roots listed in /tmp/host-continuity-scratch-paths.txt. Logs: /tmp/host-continuity-*-final.log. No commits or remote effects.
- L10 (2026-11-16, unit 2 host adapters; the task asked for L7, which already exists, so this is the next free id): kairo-router 0.9.2 hydrates the Host Context Brief on the first main prompt after session start or compaction (kairo context hydrate --host claude-code, retry on failure), guards Agent launches that carry an Allowed edit surfaces heading through kairo decisions check (exit 2 denies; exit 3, failure or timeout allow unless a docs/decisions/ surface), denies subagent writes of docs/decisions/registry.json; the Codex UserPromptSubmit hook appends kairo context hydrate --host codex --session ID --once output and skips hydration without a session id. Baseline at 6a448c39c: plugin 584 pass / 0 fail; test/codex-pacing.test.js 4 pass / 1 fail (real cached CLI test, environment). Final: plugin 596 pass / 0 fail; codex-pacing 8 pass / 0 fail; 24 files referencing kairo-router or plugin.json 414 pass / 2 fail (runner.mjs and context-budget.json are not test files, same as baseline). A Codex writer stopped on an out-of-surface test file and a Claude writer finished. Not committed.
