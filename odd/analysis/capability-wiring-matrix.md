# Capability wiring matrix: official path vs project path

Date: 2026-11-27. Documentation only; no code change. Recorded by Sam's decision: the unit after step 4 wires the two paths using what already exists, with no new mechanisms. This document proposes no design.

**Central finding.** Both paths use the same selector with different inputs. Almost nothing is missing; each capability lives in only one path.

## Evidence each path reads

| Capability | Official | Project | Citation |
|---|---|---|---|
| External benchmarks (Artificial Analysis, OpenRouter, terminal-bench, official snapshots) | yes | yes | official default-evidence.js:201-208; project src/global/team/service.js:1614-1647 |
| Quota per provider | yes | yes | official default-preset.js:701-711; project src/global/team/service.js:1658-1663 |
| Generation rule | yes | partial | official default-preset.js:735-737; project src/global/team/service.js:1704 passes generationInventory to buildAiTeam, but src/global/team/project-router.js:556-558 calls buildAiTeam without it; which of the two calls governs the project ranking is NOT VERIFIED; quota distribution (src/global/intelligence/model-distribution.js:148) ignores the rule, per L18 |
| roleTelemetry | no | yes | official default-team-bootstrap.js:138-155 does not receive it; project src/global/team/service.js:1703-1704 |
| Ledger verdicts | no | yes, via roleTelemetry | project src/global/team/service.js:1646-1656 |
| Per-role aptitude proofs | only checks whether the proof exists | reads the store | official default-preset.js:518-522; project model-intelligence.js:1548-1552, generation-competitiveness.js:81-95 |
| Effort-evaluation results and Hugging Face | no | yes | — |
| Observed consumption per launch (launch-consumption.js) | no | consumer in ranking NOT VERIFIED | — |

The official path excludes telemetry on purpose: default-evidence.js:197-200 says telemetry "would read the run store". The official team started as a cache-only recommendation and later became executable.

## Quota, effort and model change

- Effort drops one level at quota 25% or below (effort-policy.js:69-71).
- Effort is decided in several places: default-preset.js:798-808, routing-input-cache.js:447-450, and team-exec.js:392-395 and 542-566.
- A 10% reserve is applied in quota-pacing.js:63 and 146. In the official path, being under the reserve only adds candidates from another provider (model-intelligence.js:712-718); it does not move the seat.
- The official path returns the fixed seat (project-router.js:80-111, routing-input-cache.js:462-475). Quota distribution runs only on the project path (project-router.js:986, model-distribution.js).
- Destination of the capacity handover on the official path (team-exec.js:535-566): NOT VERIFIED.
- The usableSnapshotRows counter (default-evidence.js:220-226) counts only Artificial Analysis rows. OpenRouter rows come in through a separate registry.

## Owner decisions vs current state

| Decision | State |
|---|---|
| Exclude superseded generations (official-team-readiness.md:51,84) | done in official; missing in project distribution |
| "Cuota del proveedor casi agotada: considerar otra composición autorizada" (OD-KAIRO-ADAPTIVE_TEAM_LIFECYCLE.md:240, branch feat/host-continuity) | done in project; not in official |
| Adaptive effort (official-team-readiness.md:18-31) | partial |
| "Dinámico por tarea; selecciona sólo los roles necesarios" (OD-KAIRO-ADAPTIVE_TEAM_LIFECYCLE.md:46-50) | partial; official uses fixed approved seats |
| "Ledger y resultados reales, no benchmarks como veredicto" (OD-KAIRO-ADAPTIVE_TEAM_LIFECYCLE.md:577,615) | done in project via roleTelemetry; not in official |
| Token efficiency (official-team-readiness.md:8) | partial; cost uses list price |

## Facts outside the repo, recorded only

Sam's global agent wrappers (team-builder-codex, team-reviewer-codex, team-researcher-codex) pin gpt-6.1-sol, and Kairo marks that model superseded. Those files are Sam's global config, and they are not touched.

## Related, from L20

The justified_legacy Technical Lead alternatives rest on one tau-airline signal each. Those results are provisional.

## Open product decision for Sam (not resolved here)

The official team is per account; telemetry is per project.

## Measured cost of the reanalysis

Three relays to Codex spent about 240,000 Claude tokens in wrappers.

## Unevaluated external candidates

Recorded only; none is approved for implementation. Candidates 1 and 2 wait until after step 4 and the wiring unit.

### 1. h4ckf0r0day/obscura

- What it is: a headless browser in Rust for agents and scraping.
- Data read with gh on 2026-11-27: 37,686 stars; last push 2026-11-25; created 2026-04-13.
- Its README declares V8, the CDP protocol, Puppeteer and Playwright compatibility, 30 MB memory, screenshots and PDF without Chromium, and license Apache-2.0. GitHub does not classify the license. The performance figures come from the README only and are NOT VERIFIED.
- Possible use in Kairo: a deterministic CLI tool for the research role and for reading public sources (`obscura fetch URL --eval`).
- Limits:
  - It has its own engine, not Chromium, so it cannot verify a UI as a user sees it.
  - It has no logged-in session from the real browser.
  - Its anti-detection feature is not something Kairo needs or should use.

### 2. unclebob/ub-mode

- What it is: a single-file skill (SKILL.md) that imposes engineering discipline: TDD, root cause, verifiable units, a logbook, context care and worktree cleanup.
- Data: 8,938 stars; last push 2026-11-02.
- It overlaps with ODD and gentle-ai. Sam's standing rule is that Kairo complements gentle-ai and does not overlap it, so the skill is not adopted.
- What is new is its deterministic tools:
  - unclebob/crapper: complexity, coverage and CRAP per function;
  - unclebob/dryer: duplication;
  - unclebob/mutator: mutation testing.
- They declare support for Clojure, Java, Go, TypeScript, Rust, Python and Swift. JavaScript is not listed, so whether they work on Kairo's JavaScript core is NOT VERIFIED.
- Possible use: deterministic gates for the quality cell, without spending model reasoning.
- Input: Sam's official team design proposal is stored verbatim in odd/analysis/official-team-design-input.md.

### Optional hardened isolation mode

Sam contributed these candidates on 2026-11-27. Recorded only: no evaluation or installation.

- Podman rootless (one container per agent)
- `faern/agent-sandbox` (a Podman-based reference)
- `NVIDIA/OpenShell`
- `apple/container`
- Docker Sandboxes, local

None of these candidates reduces tokens; they isolate execution, not model context. Subscription authentication inside a container is **NOT VERIFIED**. Claude uses the macOS Keychain.

Wire Kairo's existing native containment into `team exec` before pursuing any container. `team exec` does not currently use these components: `readonly-containment.js`, `codex-delegated-sandbox.js`, `claude-write-containment.js`, and `delegated-write-admission.js`.
