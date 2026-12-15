# Kairo project inventory

Snapshot date: 2026-12-15. Snapshot base: `integration/mvp` at `9cd8b2887`, main checkout `/Users/kal-el/Desktop/agentic-harness`.

Origin: the owner asked (2026-12-15, original Spanish): "estamos perdiendo de vista todas las carpetas que tenemos, por eso decir de unificar todo y que podamos tener acceso internamente todo; porque cada que cambiamos de rama perdemos informacion de lo demas que teniamos ya hecho".

This file is a point-in-time record. It was produced from read-only commands (`git for-each-ref`, `git rev-list --count`, `git bundle list-heads`, `ls`, `du -sh`, `head`). Nothing was moved, copied, extracted or deleted. Where integration status could not be established from those commands, the row says `unknown` and names the command that would decide it. Re-run the commands to refresh it.

## 1. Purpose and rules (proposed, pending owner acceptance)

All items in this section are proposed. None is in force until the owner accepts it.

1. `integration/mvp` in `/Users/kal-el/Desktop/agentic-harness` is the single working base.
2. The Orchestrator always starts in that checkout, on that branch.
3. Never switch branches in the main checkout.
4. Side work uses a git worktree under `/Users/kal-el/Desktop/agentic-harness-worktrees/<name>`.
5. Knowledge (decisions, task boards, roadmap, this inventory) is committed on `integration/mvp`, so it does not depend on which branch someone has checked out.

Observed state against these rules: `git worktree list` shows exactly one worktree (the main checkout on `integration/mvp`). No linked worktree is registered. The directories under `agentic-harness-worktrees` are preservation material, not live worktrees (section 5).

## 2. Locations

| Root | Size | Role |
| --- | --- | --- |
| `/Users/kal-el/Desktop/agentic-harness` | 659M | Main git checkout, branch `integration/mvp`. Source, `odd/tasks/` task boards, `docs/`. Holds 22 local branches (section 3) and 10 preserve refs (section 4). |
| `/Users/kal-el/Desktop/agentic-harness-worktrees` | 742M | Preservation and evidence area: git bundles, patch backups, evidence folders, two vendored git repos, loose logs. Contents in sections 4 and 5. |
| `/Users/kal-el/Desktop/kairo-pilot-runs` | 280K | Contains one directory, `governed-first-run-2026-11-27`. |

`kairo-pilot-runs/governed-first-run-2026-11-27` is a disposable test target (slugify/clamp sample project). It is its own git repository (last commit `20ec901` 2026-11-27 `docs: add pilot readme`; files: `src/`, `test/`, `README.md`, `package.json`). Orchestrator sessions run from it split Engram memory into two projects: `harness` and `governed-first-run-2026-11-27`. Memory saved in one project is not visible from the other.

## 3. Branches

Local branches of the main repository (22). Ahead = `git rev-list --count integration/mvp..B`. Behind = `git rev-list --count B..integration/mvp`. Upstream is the configured upstream, empty when none. Date is the last commit date.

Status rule: `integrated` only when ahead is 0. Any branch with ahead above 0 is not proven integrated by this method, because a commit can be integrated under a different hash (cherry-pick, squash). Those rows are `unknown`; the deciding command is below the table.

| Branch | Last commit | Ahead | Behind | Upstream | Last subject | Status |
| --- | --- | --- | --- | --- | --- | --- |
| `integration/mvp` | 2026-12-14 | 0 | 0 | | fix(team): scope declared-limit staleness to the affected roles | integrated (this is the base) |
| `main` | 2026-11-04 | 0 | 681 | origin/main | Merge pull request #498 from Kal-elSam/feat/orchestrator-delivery-guard | integrated (ancestor of `integration/mvp`) |
| `backup/integration-mvp-first-run-c81f428a2` | 2026-11-20 | 4 | 293 | | fix(intelligence): historical evidence without identity no longer enables new admissions | unknown |
| `der/l1-core` | 2026-12-07 | 2 | 111 | | fix(team): bind launch grants to route and run, enforce budget and constraints (L1-core review F2-F7) | unknown |
| `docs/ecc-consolidation-audit` | 2026-11-30 | 5 | 233 | | docs(odd): record T6, the owner requirements L6 to L9 and the pending reviews | unknown |
| `docs/external-code-reuse-matrix` | 2026-12-03 | 14 | 117 | | docs(research): extract the quota incident diagnosis and add the incorporation backlog | unknown |
| `feat/host-continuity` | 2026-11-16 | 5 | 374 | | docs(odd): close host-continuity T6 with the recheck, full suite and local install evidence (L12) | unknown (carries `docs/decisions`, see below) |
| `feat/l2-global-install` | 2026-12-10 | 9 | 21 | origin/main | docs(odd): record the L2 global install log | unknown |
| `feat/launch-grants` | 2026-11-25 | 4 | 279 | | fix(team): correct the launch authority core after the independent review | unknown |
| `feat/quota-observations` | 2026-11-25 | 2 | 279 | | feat(observability): persist quota observations with provenance and a trusted read path | unknown |
| `feat/router-provider-authority` | 2026-11-24 | 55 | 573 | origin/feat/router-provider-authority | docs(odd): record the first-run requirements R1-R5 and the findings MA52-MA57 (L107) | unknown |
| `fix/exec-requires-route` | 2026-11-25 | 1 | 279 | | feat(team): checkpoint the exec adapter options for governed Codex launches | unknown |
| `fix/l2-preview-work` | 2026-12-11 | 11 | 21 | | test(l2): align suite expectations with Public Preview corrections (work branch) | unknown |
| `fix/legacy-evidence-policy` | 2026-11-20 | 2 | 293 | | fix(intelligence): historical evidence without identity no longer enables new admissions | unknown |
| `fix/no-authorized-route-presentation` | 2026-11-13 | 55 | 573 | | fix(team): expose rebuild failure cause | unknown |
| `fix/p6-relay-model` | 2026-12-14 | 4 | 2 | | fix(router): classify the check-agent answer once and accept only the core's supported allow and billing-refusal shapes on a relay | unknown |
| `fix/team-analyze-error-detail` | 2026-11-04 | 1 | 681 | origin/main | fix(team): show the real reason when team analyze fails | unknown |
| `recovery/operability` | 2026-12-02 | 3 | 357 | | fix(team): limit direct writes to validated edit tools inside a verified Git project | unknown |
| `wip/central-2026-12-15` | 2026-12-14 | 56 | 573 | | chore(wip): preserve central checkout state before MVP consolidation | unknown |
| `wip/launch-grants-2026-12-15` | 2026-12-14 | 5 | 279 | | chore(wip): preserve launch-grants task log | unknown |
| `wip/no-authorized-route-2026-12-15` | 2026-12-14 | 56 | 573 | | chore(wip): preserve Codex handoff note | unknown |
| `wip/preview-fix-2026-12-15` | 2026-12-14 | 1 | 2 | | chore(wip): preserve preview-fix state (deferred parent billing, consolidation log, T2 verdict test) | unknown |

How to decide a row marked `unknown`: run `git cherry integration/mvp <branch>`. A line starting with `-` is patch-equivalent to a commit already on `integration/mvp`; a line starting with `+` is not. All lines `-` means integrated under different hashes. Any `+` line means pending review, unless the owner marks the branch superseded. Cherry-pick equivalence does not detect squashed or manually re-applied work; for those, compare `git diff integration/mvp...<branch> --stat` against the base.

Observations that do not change any status:

- `feat/router-provider-authority`, `fix/no-authorized-route-presentation`, `wip/central-2026-12-15` and `wip/no-authorized-route-2026-12-15` all show a behind count of 573 and an ahead count of 55 or 56. They appear to share a lineage; this is not verified.
- `backup/integration-mvp-first-run-c81f428a2` and `fix/legacy-evidence-policy` have the same last subject. Whether one contains the other is not verified (`git merge-base --is-ancestor` decides it).
- `fix/p6-relay-model` and `wip/preview-fix-2026-12-15` are within 2 commits of `integration/mvp` (behind 2), so they are the cheapest rows to classify.
- `feat/l2-global-install` and `fix/team-analyze-error-detail` have `origin/main` configured as upstream. This is the configured value, not a statement about their content.
- Branches named in `_retire-20261207.log` were retired on 2026-12-07 with an ancestor check; the log is in `agentic-harness-worktrees` (section 5).

`docs/decisions`: the directory exists on `feat/host-continuity` (`git ls-tree feat/host-continuity docs/decisions` returns tree `3235091c353c6ac694faf295cc5ee26b9d9763e7`). It is absent on `integration/mvp` (`git ls-tree integration/mvp docs/decisions` returns nothing). Decisions recorded there are not visible from the working base.

## 4. Bundles and preserve refs

Seven git bundles sit in `/Users/kal-el/Desktop/agentic-harness-worktrees`. Head counts and ref names come from `git bundle list-heads <file>`. Whether each bundle's commits are already in the main repository is `unknown`; the deciding command is `git bundle verify <file>` run from the main repository (reports missing prerequisites) combined with `git branch --contains <sha>` for each head sha.

| Bundle | Size | Heads | Head refs |
| --- | --- | --- | --- |
| `_backup-branches-20261014.bundle` | 12.1M | 16 | `archive/kairo-cp-0.8.0-832a5ec`, `feat/effort-tier-outcome-validation`, `repair/kairo-workspace-snapshot`, `wip/fbc-corrections`, `feat/unified-kairo-workspace-completion`, `feat/ratatui-host`, `docs/r8-local-validation-20260929`, `docs/odd-ratatui-tracking-20260930`, `feat/kairo-parity`, `feat/team-selection-evidence`, `feat/connections-backend`, `feat/kairo-gentle-provider-state`, `feat/kairo-gentle-status-v2`, `feat/kairo-gentle-sdd-projection`, `feat/kairo-gentle-panel-actions`, `feat/kairo-gentle-companion-docs` (all under `refs/heads/`) |
| `_backup-local-only-branches-20261029.bundle` | 13.6M | 4 | `preserve/herd-main-wip`, `preserve/ratatui-owned-window-crt`, `backup/m3-before-rewrite-20260716114010`, `backup/p02-defective-vendor` (under `refs/heads/`) |
| `_backup-remote-unique-20261014.bundle` | 11.7M | 26 | Under `refs/remotes/origin/`: `feat/kairo-gentle-companion-docs`, `backup/ratatui-host-20260929`, `backup/ratatui-host-01-quick-ask-events-20260929`, `backup/ratatui-host-02-sidecar-ask-events-20260929`, `backup/ratatui-host-03-rust-ask-render-20260929`, `backup/ratatui-host-04-ask-terminal-failed-20260929`, `backup/ratatui-host-05-ask-persist-restore-20260929`, `backup/ratatui-host-06-ask-pty-e2e-20260929`, `backup/ratatui-host-07-ask-quit-tool-fixes-20260929`, `feat/jev-shadow-comparison`, `feat/cursor-reactive-invalidation`, `feat/kairo-control-plane-0.8.0`, `feat/kairo-workspace-isolation`, `feat/kairo-workspace-routes`, `feat/kairo-workspace-snapshot`, `feat/kairo-workspace-compact-ui`, `feat/kairo-workspace-safety`, `feat/kairo-gentle-provider-state`, `feat/kairo-pi-p01-2-fast-widget`, `feat/kairo-workspace-direct-pi`, `feat/kairo-gentle-status-v2`, `feat/kairo-gentle-sdd-projection`, `feat/kairo-pi-p01-1-widget-ui`, `feat/unify-pi-source`, `feat/kairo-pi-p01-team`, `feat/kairo-gentle-panel-actions` |
| `_backup-startup-analyst-team-20261015.bundle` | 12.0M | 1 | `refs/heads/feat/kairo-startup-analyst-team` |
| `_backup-wip-branches-20261014.bundle` | 1.4M | 2 | `refs/heads/feat/kairo-decision-assistant`, `refs/heads/feat/kairo-fleet-gentle-fidelity` |
| `_preserve-dirty-20261207.bundle` | 18.3M | 10 | `refs/preserve/20261207/<name>` for the 10 names mapped below |
| `_retire-patcheq-tips-20261207.bundle` | 18.0M | 7 | `backup/team-independent-preflight-ba784c61b`, `fix/selector-viability-contract`, `feat/evidence-openrouter-key`, `fix/generation-justified-legacy`, `fix/owned-evidence-identity`, `fix/onboarding-default-team`, `b3/pilot-reproduction` (under `refs/heads/`) |

### `_preserve-dirty-20261207.manifest.txt`

The manifest header states: bundle verified ok, refs `refs/preserve/20261207/<name>`. Columns: name, source branch, source HEAD, snapshot commit, tree, porcelain count (dirty entries preserved), diff hash, after-equal and restore-tree-ok (both `yes` for every row).

| Name | Source branch | Snapshot commit | Dirty entries | Ref |
| --- | --- | --- | --- | --- |
| `der-recovery` | `integration/der-recovery` | `dfb644167cc5de4c880ba89dacfe207b950bc401` | 14 | `refs/preserve/20261207/der-recovery` |
| `u2-u5` | `feat/router-u2-u5` | `874adfdf299534218a240cef6c7ab3c36dc84ca5` | 13 | `refs/preserve/20261207/u2-u5` |
| `ma53-composition` | `fix/ma53-composition-consistency` | `abb15a03a14ef56b316713fadb54a3867f9a09a2` | 10 | `refs/preserve/20261207/ma53-composition` |
| `agentic-harness` | `feat/router-provider-authority` | `9c73ee742025e8c4bc4f16588b24e351768166a5` | 8 | `refs/preserve/20261207/agentic-harness` |
| `selector-viability-contract` | `fix/selector-viability-contract` | `41c7a9b31d9e5baec322b16e851b37151959e710` | 5 | `refs/preserve/20261207/selector-viability-contract` |
| `runtime-stage-03` | `integration/runtime-stage-03` | `cb9960244944accaddfb2e664cfe8cc371e3feb8` | 4 | `refs/preserve/20261207/runtime-stage-03` |
| `single-builder-reservation` | `fix/single-builder-reservation` | `3c265f3839cdb544ea8c959d2b83bd382a568bc2` | 2 | `refs/preserve/20261207/single-builder-reservation` |
| `no-authorized-route-presentation` | `fix/no-authorized-route-presentation` | `3931cb9d8c8d19f07f76e47d01fb27707df0517a` | 1 | `refs/preserve/20261207/no-authorized-route-presentation` |
| `launch-grants` | `feat/launch-grants` | `8852074aa0dede51a00899575ebc5cf1fa4319c1` | 1 | `refs/preserve/20261207/launch-grants` |
| `integration-mvp` | `integration/mvp-first-run` | `3d1fd983ca843d8a9c01f95ea6ba0b11befbf9c7` | 1 | `refs/preserve/20261207/integration-mvp` |

Preserve refs in the main repository: `git show-ref | grep refs/preserve` returns 10 refs, one per manifest name, and each sha equals the manifest's snapshot commit. So the snapshots are reachable from the main repository without the bundle. Note that the manifest's `integration-mvp` row came from `integration/mvp-first-run`, not from the current `integration/mvp`. Several source branches named in the manifest (for example `integration/der-recovery`, `feat/router-u2-u5`, `fix/ma53-composition-consistency`) are not in the local branch list in section 3.

## 5. Preserved folders and loose files

Contents of `/Users/kal-el/Desktop/agentic-harness-worktrees`. None of these directories is a registered git worktree. "Git repo" means the directory answers `git -C <dir> log -1`.

| Directory | Size | Git repo | Description |
| --- | --- | --- | --- |
| `_preserve-ignored-20261207` | 492K | no | 24 entries: ignored-file backups (`*.tar.gz` per branch such as `b3-pilot-reproduction`, `evidence-standard-team`, `core-hook-*`; `claude-CLAUDE.md.orig`, `codex-AGENTS.md.orig`). No MANIFEST or RESTORE file. Matches the 2026-12-07 preserve run by name only. |
| `der-canary-decoy-20261204` | 0B | no | Empty. Role from the name only (canary decoy for the 2026-12-04 DER work). No manifest. |
| `der-main-decoy-20261204` | 0B | no | Empty. Role from the name only. No manifest. |
| `der-l2a-evidence-20261204` | 2.2M | no | Evidence of a 2026-12-04 L2a canary run: `canary-task.md`, `canary-ws`, `canary.events.jsonl`, `codex-home`, `config-binding.txt`, `dependencies-verify.txt`, `effective-features.txt`, `global-config.before`. No manifest. |
| `der-l2a-evidence-20261204.failed-20261204T175522Z` | 4K | no | Failed earlier attempt of the same run (`canary-ws`, `codex-home`, `global-config.before`, `reference`, `ro-decoy`, `scratch`, `synthetic-home`). No manifest. |
| `der-preservation-20261204` | 2.7M | no | Worktree preservation set. `STATUS` reads `COMPLETE`. `RESTORE.md`: "Restore one preserved worktree state", with `git worktree add --detach` from `NAME/HEAD`, then `git apply --binary` of `staged.patch` and `unstaged.patch`. Holds `ma53-composition`, `no-authorized-route-presentation`, `runtime-stage-03`, `selector-viability-contract`, `single-builder-reservation`, `u2-u5`, plus `MANIFEST.txt` and `SHA256SUMS-ALL`. |
| `u2-u5-preserved-2026-11-10` | 1.6M | no | `MANIFEST.md`: preserved diff of 13 pending files from branch `feat/router-u2-u5` (HEAD `62a9dd6f8`), "excluded from release 0.37.0; not merged anywhere". Holds `u2-u5-working-tree.patch`, `base`, `files`, `SHA256SUMS`. |
| `u2-u5-private-backup` | 236K | no | Two patches with sha256 files: `slice-d-62a9dd6f8.patch` and `slice-d-62a9dd6f8-unit4.patch`. No manifest. Same sha prefix as the u2-u5 source HEAD. |
| `gentle-shell-g2-full` | 137M | yes | Last commit `f3643f9` 2026-10-27 `test(agents): pin that writer launches never ask the model selector`. Node package with `node_modules`, `extensions`, `odd`. No MANIFEST or RESTORE. |
| `gentle-shell-upstream-4.3.0` | 40M | yes | Last commit `d5d692a` 2026-10-16 `chore(release): prepare gentle-pi 4.3.0`. Upstream snapshot of gentle-pi 4.3.0. No MANIFEST or RESTORE. |
| `release-v0.37.0-pilot-evidence` | 430M | no | 34 entries of pilot and e2e evidence: `candidate-*`, `final-e2e-*`, `codex-trust-override*`. No MANIFEST or RESTORE. |

Loose files at the root of `agentic-harness-worktrees`:

| File | Size | Description |
| --- | --- | --- |
| `_archive-leftovers-20261014.tgz` | 41M | Archive of leftovers from 2026-10-14. Contents not inspected. |
| `_remote-branch-deletion-plan-20261014.txt` | 6.7K | Plan for deleting origin branches, fetched 2026-10-14. Header says "NOT executed". Classes: A contained elsewhere, B unique work bundled first, KEEP. |
| `_retire-20261207.log` | 10.6K | Retirement log of 2026-12-07, base `integration/der-recovery@03706bff5`. Columns: branch, sha, containment (for example `ancestor`), worktree. |
| `_preserve-dirty-20261207.manifest.txt` | 2.7K | Manifest for the bundle of the same name (section 4). |

## 6. Task boards

`odd/tasks/` on `integration/mvp` holds 50 board files (`ls odd/tasks/*.md | wc -l`).

- Candidate single board: `odd/tasks/kairo-runtime-mvp.md`. Its header states the objective "Kairo Runtime 0.37.0, first governed release" under OD-MVP-1 and OD-MVP-VERSION, with `release/v0.37.0` as a future integration target (not created) and delivery strategy `ask-on-risk`. Candidate only: acceptance by the owner is pending.
- `odd/tasks/mvp-consolidation.md` belongs to the `fix/public-preview-blockers` work. Its header reads "Branch: fix/public-preview-blockers; base: 222764a66fe711c610576240c6c1cab569518e39; local work units only." It is present on `integration/mvp` (carried by commit `4bec0d023`). A local branch named `fix/public-preview-blockers` is not in the branch list in section 3. The closest local branch by subject is `fix/l2-preview-work`, but that link is `unknown`; `git branch -a --list '*public-preview*'` decides whether the named branch exists anywhere.
- The remaining 48 boards are not classified here. Which of them are closed, which feed the single board, and which belong to branches in section 3 is `unknown`.

## 7. Open actions (not executed)

1. Bring `docs/decisions` from `feat/host-continuity` to `integration/mvp` (see section 3).
2. Reconcile the single board (`odd/tasks/kairo-runtime-mvp.md`) with the owner roadmap of 2026-12-15, and decide where `odd/tasks/mvp-consolidation.md` fits.
3. Classify each `unknown` row: the 20 branch rows in section 3 with `git cherry`, the 7 bundle rows in section 4 with `git bundle verify` and `git branch --contains`, and the unclassified boards in section 6.
4. Owner decision on the proposed rules in section 1.
5. Decide whether Orchestrator sessions should stop running from `kairo-pilot-runs/governed-first-run-2026-11-27`, so Engram memory stays in one project.
