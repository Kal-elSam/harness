Objective: one integrated, identifiable checkpoint of the Kairo runtime that installs and rolls back in isolation and is stored durably.
Branch: integration/runtime-baseline from 0b88c312f (feat/governed-first-run). Delivery: local work-unit commits, no push.
Test runner: node --import ./test/helpers/test-isolation-preload.mjs --test (npm test); plugin tests npm run test:router-plugin.

## Specs

- S1 U0 preservation: bundle of all refs, patches and untracked archives of the seven dirty worktrees, verified by isolated restore, protected against unauthorized access, no credential exposure, worktrees unmodified; an off-disk backup proposal without push.
- S2 U1 clean integrations: 74c0c4376, bf2742cd9, 24c2aa00c with their focused tests; V4 wiring is stage 02.
- S3 U2 exec guarantees of afcc2ea78: recover the intent from its tests, keep base implementations that already meet a guarantee, test first for missing ones, never revert later implementations.
- S4 U3 launch authority: integrate bd319992a and 5bf0c5941 with tests; not operational until connected and validated on the launch path; high risk, independent verification.
- S5 U4 host continuity: only compatible and needed parts; list what duplicates Engram or the session checkpoint.
- S6 U5 runtime identity: re-implement Runtime Convergence guarantees (Engram #14658, #14651, #14669) on the resulting code reusing packaging, installer, manifest and drift code; packaged distribution with detached integrity receipt; bound runtime without PATH fallback; states valid, absent, corrupt, incompatible; install, update, rollback with journal; no guard activation, no real host configuration change; high risk, independent verification.
- S7 U6 validation: full suite on the frozen branch compared with 0b88c312f; plugin tests; isolated HOME install, update, repeat, rollback; artifact, receipt and evidence under ~/kairo-local-dist/ and ~/kairo-backups/; bundle refreshed.
- S8 Launch rules (owner, verbatim): "Una generación actual y una recomendación ROUTED no son condiciones suficientes para lanzar un agente. Respeta también aptitud, facturación, permisos, disponibilidad y autorización efectiva." "Si la revisión independiente no puede realizarse bajo las políticas existentes, permanece pendiente." "Establece un máximo de 11 lanzamientos totales, incluyendo el ya consumido."
- S9 Scope (owner, verbatim): "No declares operativa la autorización de lanzamientos hasta acreditar su conexión efectiva con la ruta de ejecución." "No actives guards, admisión ni configuraciones reales. No instales globalmente ni comiences la etapa 02."

## Tasks

| ID | Specs | Route | Status | Evidence | Commits |
|----|-------|-------|--------|----------|---------|
| T0 | S1 | delegated Builder (claude-sonnet-5-5 routed by Kairo: ROUTED, current, entitlement allowed, evidence scored, admitted) | done | see ## Backup; restore 33/33 matches, 0 mismatches; status counts before = after | 703388369 |
| T1 | S2 | delegated Builder (same launch as T0) | partial, needs decision (bf2742cd9 characterization fails on this base) | see L2 | 06be0884f (bf2742cd9), e36e88871 (24c2aa00c); 74c0c4376 already in base as 1016fa18c |
| T2 | S3 | pending | pending | - | - |
| T3 | S4 | pending | pending | - | - |
| T4 | S5 | pending | pending | - | - |
| T5 | S6 | pending | pending | - | - |
| T6 | S7 | pending | pending | - | - |

Launch ledger (max 11, S8): launch 1 plan file (previous session); launch 2 this delegation (U0 and U1).

## Backup

- Directory: ~/kairo-backups/2026-11-30 (mode 700, every file mode 600); MANIFEST.txt lists every ref, artifact sha256 and size, and the restore results.
- Bundle: ~/kairo-backups/2026-11-30/harness-all.bundle, sha256 17d64c4363b5b717cd60c91575be52c5717cebae991ab8ee83eeb6a3a4e38728, 20908217 bytes.
- Ref counts: source 156 (git for-each-ref); bundle 188 (156 refs plus HEAD plus 31 worktrees/*/HEAD); restored mirror 156; refs/heads plus refs/tags 148 in source and mirror with identical names and object ids; git fsck --no-dangling on the mirror exit 0, no output.
- Dirty worktrees preserved (NAME.HEAD.txt, NAME.tracked.patch from git diff HEAD --binary, NAME.untracked.tar, NAME.ignored.txt names only without node_modules): u2-u5, ma53-composition, selector-viability-contract, single-builder-reservation, integration-mvp, launch-grants, no-authorized-route-presentation.
- Isolated restore (clone from bundle, detach at recorded HEAD, git apply, extract tar, sha256 against the original worktree file): u2-u5 13/13, ma53-composition 10/10, selector-viability-contract 5/5, single-builder-reservation 2/2, integration-mvp 1/1, launch-grants 1/1, no-authorized-route-presentation 1/1; total 33 compared, 33 matches, 0 mismatches; every patch applied cleanly.
- Worktree status counts before and after are identical (worktree-status-before.txt, worktree-status-after.txt). The registered worktree base-wt under a system temp path is missing on disk.
- Sensitive files: none (no changed or untracked path matched .env, credentials, secret, token, key, .pem, auth, id_rsa).
- Off-disk proposal (nothing executed): copy ~/kairo-backups/2026-11-30 to an encrypted external volume or an encrypted archive (for example age or an encrypted disk image) stored off this machine, and later push the leaf branches to the private backup remote under refs/heads/preserve/ when the owner authorizes.

## Log

L1 (2026-11-30, owner, verbatim):
"Apruebo el contenido técnico de la etapa 01, con las siguientes precisiones antes de ejecutarla. No necesitamos otro plan. Eficiencia de ejecución: Consolida U0 y U1 en una misma delegación cuando los permisos, la capacidad y el contexto lo permitan. Ejecuta las pruebas mediante herramientas deterministas inline cuando sea posible. Reduce U5 a las delegaciones estrictamente necesarias. Conserva las revisiones independientes de U3 y U5. Establece un máximo de 11 lanzamientos totales, incluyendo el ya consumido. No es obligatorio consumirlos todos. Si ese presupuesto resulta insuficiente, presenta el bloqueante concreto. Kairo debe seleccionar automáticamente los modelos y esfuerzos. No asignes modelos manualmente ni utilices bypasses. Durabilidad: Verifica los respaldos mediante restauración aislada, no únicamente con git bundle verify. Comprueba también la integridad de los cambios no commiteados y los archivos no rastreados. Protege los respaldos contra accesos no autorizados y evita exponer credenciales. Preserva una propuesta de respaldo independiente del disco actual. No hagas push todavía. Autorización efectiva: Una generación actual y una recomendación ROUTED no son condiciones suficientes para lanzar un agente. Respeta también aptitud, facturación, permisos, disponibilidad y autorización efectiva. Si la revisión independiente no puede realizarse bajo las políticas existentes, permanece pendiente. Alcance: Mantén U0–U6 y todas las restricciones acordadas. No declares operativa la autorización de lanzamientos hasta acreditar su conexión efectiva con la ruta de ejecución. No actives guards, admisión ni configuraciones reales. No instales globalmente ni comiences la etapa 02."

L2 (2026-11-30, U0 and U1 results):
- U0: backup under ~/kairo-backups/2026-11-30 (see ## Backup). Bundle sha256 17d64c43...e38728; refs source 156, bundle 188 (plus HEAD and 31 worktree HEADs), mirror 156 with identical refs/heads and refs/tags (148); fsck clean; isolated restore 33/33 files match; worktree status counts before = after; no sensitive paths. Feature document commit 703388369.
- Worktree integration/runtime-baseline at /Users/kal-el/Desktop/agentic-harness-worktrees/runtime-baseline; node_modules is a symlink to the governed-first-run worktree's node_modules (same package.json, no lockfile), ignored through .git/info/exclude (the .gitignore pattern node_modules/ does not match a symlink).
- U1 74c0c4376: cherry-pick is empty. The base already contains it as 1016fa18c (same subject and author date, rebased; range-diff differs only in context lines), so the pick was skipped; no commit.
- U1 bf2742cd9: picked cleanly as 06be0884f (same 4 files, 5886 insertions).
- U1 24c2aa00c: picked as e36e88871 (7 files, 695 insertions, 13 deletions, same stat as the original). The only conflict was docs/cli-reference.md, resolved by keeping the base text (Codex model/list paging and extra model fields) followed by the new usage-sample provenance text; no other edits. It only persists quota observations; connecting them to the selector (V4) belongs to stage 02 and is not claimed here.
- Focused tests (node --import ./test/helpers/test-isolation-preload.mjs --test FILES):
  - 74c0c4376 set: 260 tests, 218 pass, 42 fail. Per file: legacy-evidence-policy 10/0, generation-competitiveness 90/0, core-hook/manual-seat-real-flow 0/12, core-hook/unverified-review-row 2/25, owned-evidence-identity 9/0, primary-evidence-guard 39/1, role-aptitude-selection 13/0, team-compatibility 55/4. All 42 failures are "spawnSync git Unknown system error -86" and reproduce identically on 0b88c312f (scratch clone from the bundle): pre-existing and environmental. Cause: the test-isolation preload removes PATH entries that hold a real engram, claude or codex (here /opt/homebrew/bin), so git resolves to /usr/local/bin/git, an x86_64 binary that cannot execute (EBADARCH). With /usr/local/bin removed from PATH as a diagnostic only, the four files pass 12/0, 27/0, 40/0 and 59/0.
  - bf2742cd9 set: selector-viability-characterization 0 pass, 24 fail (20 assertion mismatches, 4 git -86). Identical at 06be0884f (before 24c2aa00c), so 24c2aa00c did not cause it. The same file passes 24/24 at bf2742cd9 itself (base 10b64c801, plain node --test). The tests pin the selector behavior of base 10b64c801, and 0b88c312f selects differently (for example in C1 quality: Builder and Technical Lead get claude-sonnet-5-5 and claude-opus-5-5 instead of claude-fable-5-1, and Quality Lead gets codex gpt-6-luna instead of BLOCKED reviewer_independence), so all 24 fail even with the git issue removed. Not fixed in this unit; owner decision needed: re-characterize on 0b88c312f or treat the differences as regressions to investigate.
  - 24c2aa00c set: quota-observations and usage-samples 41 pass, 0 fail.
- Next: owner decision on the bf2742cd9 characterization, then T2 (U2).
