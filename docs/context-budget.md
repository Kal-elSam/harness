# Context budget

Kairo puts several kinds of text into an agent host session. This budget measures each one separately and fails a test when one grows without a recorded reason. It protects against silent growth; it does not force a reduction.

## What it covers

| Component | Source | Measured as |
| --- | --- | --- |
| `managed-block` | `buildManagedBody` in `src/global/managed-body.js` | Body between `<!-- harness:managed:start -->` and `<!-- harness:managed:end -->`, rendered from the repository's bundled component catalog for the claude adapter. A fixed fake home (`/home/budget`) keeps paths deterministic. Your installed `~/.claude/CLAUDE.md` is not read. |
| `claude-md-block` | `renderClaudeMdSection` in `src/global/hosts/claude-kit.js` | The block `kairo setup` writes, including markers and a fixed shell-quoted managed command. The fixture uses a long CLI path with a space. |
| `agent-description:kairo-<provider>` | `renderWrapperAgent` in `src/global/hosts/claude-code.js` | The `description:` value of each installed wrapper agent (the provider wrappers and, since L2 U4, the contained Claude transport `kairo-claude`), which is what a session lists. |
| `agent-file:kairo-<provider>` | same | The full wrapper agent definition file. |
| `kit-agent-description:<name>` | `renderKitAgent` over every entry of `KIT_AGENTS` in `src/global/hosts/claude-kit.js` | The `description:` value of each native Kairo agent (the six core agents and every catalog role that has a kit agent), including its quotes. `KIT_AGENTS` is the pool of renderable agents, not what setup installs: setup registers the six baseline agents plus the project's active responsibilities (L2 U3), so a session lists fewer descriptions than this table. |
| `kit-agent-file:<name>` | same | The full native agent definition file. |
| `router-plan-table`, `router-plan-table-blocked`, `router-plan-sentence`, `router-plan-reminder`, `router-pacing-line`, `router-pacing-line-degraded`, `router-pending-verdict`, `router-stale-load-warning` | `hooks/register.ts` in `integrations/claude-code/kairo-router` | Per-prompt router output for fixed inputs, one figure per piece: nine ROUTED roles; one waiting Builder row with a 135 character blocked-route reason, drawn as the per-prompt context draws it (60 character reason cut; the pane's longer cut is not counted); the sentence after the table; the reminder used when there is no table and no onboarding ask; claude and codex with 5h and week windows; the same line when claude's 5h window has no reset time, codex has no data and no writer is selected; two waiting results; versions `0.2.1` loaded and `0.3.1` installed. |
| `router-onboarding-ask:<state>` | `asks` in `src/global/team/onboarding.js` | One figure per ask (`not_git`, `no_team`, `default_team`, `default_team_no_git`, `suggested`, `stale`). The router injects the ask verbatim in place of the reminder, on the first prompt of a session only. |
| `router-codegraph-addition` | `filterCodegraphContext` in `src/global/team/claude-hooks.js` | The stdout of `kairo team prompt-context`, which the router injects when it starts with `CodeGraph`. Fixed input: a 300-character title and five symbol lines cut to 220 characters, close to the filter's cap. |

Agent figures are reported twice on purpose: the description is loaded into every session that lists agents, the file only when the agent runs.

The set of per-prompt router additions is checked by a structural test that drives the registered prompt hook with deterministic stubs. It fails when the context the hook adds is not exactly stale warning, pending-verdict reminder, plan table with its sentence, pacing line and CodeGraph addition, in that order. A new addition therefore cannot reach a session without being measured and listed. The test sees only additions that the stubbed world triggers.

## CodeGraph addition cap

`runTeamPromptContextCli` passes CodeGraph's output through `filterCodegraphContext` with its defaults: at most 5 symbol lines of 220 characters, and the whole text at most 1500 characters (`maxChars`); a head that alone exceeds the cap yields nothing. A test pins both. The cap is in characters, so a multi-byte path can exceed 1500 bytes; the budget covers the fixed ASCII input above, not that case.

## What it does not cover

- It is Kairo's own static footprint, not the total context of a session (host system prompt, tools, MCP servers, user instructions and the conversation are outside it).
- It is not a count of processed tokens. The unit is bytes of rendered text; characters are recorded for information. No tokenizer is used.
- Router output varies with state. Only the fixed inputs above are measured; real prompts with other roles, cells, providers, versions or CodeGraph results will differ.
- `renderKitCommand` (the `/kairo-continue` slash command file) is not budgeted: a session loads it only when the user runs the command, and it is one fixed short file.
- Separate figures are never added up. Pieces that do not load together (the agent file, the router plan table versus the no-table reminder or an onboarding ask) would give a meaningless total.

Separate live observation, a different quantity: in the MVP log, disabling the router plugin changed the first request by 481 tokens (one sample). That is the effect of disabling the router, not Kairo's total cost, and it is not comparable with the byte figures below.

## Baseline

Measured 2026-11-10 at commit `202f5a1ca5101efd707dff809e30fc09978e2830` (plus the export-only changes of MA20, which do not change any rendered text). Budget equals baseline.

The four `kairo-researcher` and `kairo-change-verifier` kit entries were measured 2026-11-19 at commit `7bbd79e4e1139c4db79ed952bd69de5db2bf46dd`, when the Researcher and Change Verifier joined the catalog as available responsibilities (a native agent is generated for every catalog role). Budget equals baseline.

L2 U3 (2026-12-09, owner decision: derived names): `kairo-technical-lead` and `kairo-test-repro-runner` are the canonical names of the two core agents that were `kairo-architect` and `kairo-test-runner`; the legacy names leave the kit, so their rows are gone, and the `claude-md-block` row grows by 11 bytes for the longer names. The renamed agents were re-measured at commit `3de070c9ea73b80cd7927476792afcbae0ce9685`.

L2 U5 (2026-12-09, MA55): the `kit-agent-file:kairo-deliverer` entry grows from 2069 to 2321 bytes (budget raised with an increase record): rule 10 states that delivery runs only under a human authorization for the branch and commit, the push and `gh pr` forms the guard can bind, and that a denial is reported, not worked around. The file is loaded only when the Deliverer launches; the description entry is unchanged.

| Component | Bytes | Characters |
| --- | ---: | ---: |
| `managed-block` | 3145 | 3143 |
| `claude-md-block` | 957 | 957 |
| `agent-description:kairo-codex` | 54 | 54 |
| `agent-file:kairo-codex` | 3104 | 3104 |
| `agent-description:kairo-opencode` | 57 | 57 |
| `agent-file:kairo-opencode` | 3119 | 3119 |
| `agent-description:kairo-opencode-go` | 60 | 60 |
| `agent-file:kairo-opencode-go` | 3134 | 3134 |
| `agent-description:kairo-opencode-zen` | 61 | 61 |
| `agent-file:kairo-opencode-zen` | 3139 | 3139 |
| `agent-description:kairo-cursor` | 55 | 55 |
| `agent-file:kairo-cursor` | 3109 | 3109 |
| `agent-description:kairo-gemini` | 55 | 55 |
| `agent-file:kairo-gemini` | 3109 | 3109 |
| `agent-description:kairo-claude` | 55 | 55 |
| `agent-file:kairo-claude` | 3138 | 3138 |
| `kit-agent-description:kairo-builder` | 137 | 137 |
| `kit-agent-file:kairo-builder` | 1359 | 1359 |
| `kit-agent-description:kairo-explorer` | 132 | 132 |
| `kit-agent-file:kairo-explorer` | 1139 | 1139 |
| `kit-agent-description:kairo-deliverer` | 114 | 114 |
| `kit-agent-file:kairo-deliverer` | 2321 | 2321 |
| `kit-agent-description:kairo-reviewer` | 144 | 144 |
| `kit-agent-file:kairo-reviewer` | 1075 | 1075 |
| `kit-agent-description:kairo-debugger-fix` | 142 | 142 |
| `kit-agent-file:kairo-debugger-fix` | 1489 | 1489 |
| `kit-agent-description:kairo-debugger-diagnosis` | 126 | 126 |
| `kit-agent-file:kairo-debugger-diagnosis` | 1262 | 1262 |
| `kit-agent-description:kairo-test-designer` | 131 | 131 |
| `kit-agent-file:kairo-test-designer` | 1249 | 1249 |
| `kit-agent-description:kairo-frontend-builder` | 97 | 97 |
| `kit-agent-file:kairo-frontend-builder` | 1359 | 1359 |
| `kit-agent-description:kairo-backend-builder` | 96 | 96 |
| `kit-agent-file:kairo-backend-builder` | 1352 | 1352 |
| `kit-agent-description:kairo-planner` | 127 | 127 |
| `kit-agent-file:kairo-planner` | 1230 | 1230 |
| `kit-agent-description:kairo-security-reviewer` | 108 | 108 |
| `kit-agent-file:kairo-security-reviewer` | 1247 | 1247 |
| `kit-agent-description:kairo-devops` | 123 | 123 |
| `kit-agent-file:kairo-devops` | 1370 | 1370 |
| `kit-agent-description:kairo-verifier` | 117 | 117 |
| `kit-agent-file:kairo-verifier` | 1164 | 1164 |
| `kit-agent-description:kairo-refactorer` | 115 | 115 |
| `kit-agent-file:kairo-refactorer` | 1356 | 1356 |
| `kit-agent-description:kairo-documenter` | 105 | 105 |
| `kit-agent-file:kairo-documenter` | 1330 | 1330 |
| `kit-agent-description:kairo-technical-lead` | 156 | 156 |
| `kit-agent-file:kairo-technical-lead` | 1278 | 1278 |
| `kit-agent-description:kairo-execution-coordinator` | 143 | 143 |
| `kit-agent-file:kairo-execution-coordinator` | 1399 | 1399 |
| `kit-agent-description:kairo-quality-lead` | 156 | 156 |
| `kit-agent-file:kairo-quality-lead` | 1362 | 1362 |
| `kit-agent-description:kairo-test-repro-runner` | 120 | 120 |
| `kit-agent-file:kairo-test-repro-runner` | 1179 | 1179 |
| `kit-agent-description:kairo-frontier-authority` | 114 | 114 |
| `kit-agent-file:kairo-frontier-authority` | 1204 | 1204 |
| `kit-agent-description:kairo-delivery-coordinator` | 121 | 121 |
| `kit-agent-file:kairo-delivery-coordinator` | 1285 | 1285 |
| `kit-agent-description:kairo-researcher` | 144 | 144 |
| `kit-agent-file:kairo-researcher` | 1446 | 1446 |
| `kit-agent-description:kairo-change-verifier` | 165 | 165 |
| `kit-agent-file:kairo-change-verifier` | 1540 | 1540 |
| `router-onboarding-ask:not_git` | 241 | 241 |
| `router-onboarding-ask:no_team` | 452 | 452 |
| `router-onboarding-ask:suggested` | 308 | 308 |
| `router-onboarding-ask:stale` | 395 | 395 |
| `router-onboarding-ask:default_team` | 388 | 388 |
| `router-onboarding-ask:default_team_no_git` | 465 | 465 |
| `router-codegraph-addition` | 1464 | 1464 |
| `router-plan-table` | 524 | 524 |
| `router-plan-table-blocked` | 255 | 255 |
| `router-plan-sentence` | 86 | 86 |
| `router-plan-reminder` | 204 | 204 |
| `router-pacing-line` | 211 | 211 |
| `router-pacing-line-degraded` | 144 | 144 |
| `router-pending-verdict` | 122 | 122 |
| `router-stale-load-warning` | 63 | 63 |

Budgets above their baseline (each has an `increases` record in the budget record):

| Component | Baseline bytes | Budget bytes | Date | Reason |
| --- | ---: | ---: | --- | --- |
| `claude-md-block` | 785 | 957 | 2026-12-10 | Includes the 11-byte canonical-name increase and measures the single resolved command instead of a bare `kairo`. |
| `router-pacing-line` | 211 | 231 | 2026-11-10 | M17 increment 2: the word `left` after each quota percentage (5 bytes each, four in the fixed input), so remaining quota is not read as used. |
| `router-pacing-line-degraded` | 144 | 151 | 2026-11-10 | M17 final adjustment (Sam, OD-MVP-M17 FINAL_ACCEPTANCE_SCOPE): a window with no reset time says `Reset time unavailable` instead of `resets unknown` (+8 bytes) and no selected writer says `No writer selected` instead of `next writer unknown` (-1 byte). The baseline is the previous text for the same input; complete data is unchanged. |

The budget record is `test/fixtures/context-budget.json`.

## Occupancy before and after the L2 migration

The component budget above measures rendered text in isolation. This section measures what a Claude Code session loads at start from Kairo-owned files in one home, before and after the L2 migration (`kairo runtime migrate --yes`, then `kairo setup --yes`, as the migration output asks). Everything ran in isolated homes under `mktemp -d` with a fake `claude` CLI; the real `~/.claude` and `~/.harness` were not read or written.

Method. BEFORE: a `git archive` of the L2 base commit `fc2d6b69677ce774e6237103c2f4d0ee267d9a49` ran `kairo setup --yes` against a home that holds only the user's `CLAUDE.md` (31 agent files, 1 command, the legacy `kairo-router@kairo` plugin cache). AFTER: the same home, then `runtime migrate --yes` of a packed archive of this branch, then `kairo setup --yes`. Bytes are measured; tokens are only estimated as `ceil(bytes / 4)` (no tokenizer). A session lists an agent as `name: description`, so the agent figure is that string; the agent file is loaded only when the agent runs. Figures for the agent list, the plugin and the slash command do not depend on the home path; the `CLAUDE.md` figure does (see below).

| Component | Bytes before | Bytes after | Delta | Tokens (estimate) before, after |
| --- | ---: | ---: | ---: | --- |
| Agent list entries (31 before, 13 after) | 4110 | 1409 | -2701 | 1028, 353 |
| of which description values only | 3503 | 1188 | -2315 | 876, 297 |
| `CLAUDE.md` Kairo blocks (managed block + kit block) | 1406 | 1704 | +298 | 352, 426 |
| Slash command description (`/kairo-continue`) | 75 | 75 | 0 | 19, 19 |
| Enabled plugin: `plugin.json` + `hooks/hooks.json` | 1303 | 1303 | 0 | 326, 326 |
| Kairo MCP entries, settings hooks, skills | 0 | 0 | 0 | 0, 0 |
| On demand only: agent files | 52411 | 32141 | -20270 | not loaded at start |
| On demand only: `/kairo-continue` file | 497 | 749 | +252 | not loaded at start |

What changed. The agent list shrinks because the migration removes the 19 Kairo-marked legacy kit agents (the blanket kit, `kairo-architect`, `kairo-test-runner`); the six baseline agents stay, the contained Claude transport `kairo-claude` joins (L2 U4). The descriptions of the surviving agents are byte-identical except `kairo-technical-lead` and `kairo-test-repro-runner`, which L2 U3 rewrote (the same names at the L2 base held different text). The managed kit block names the resolved, quoted Kairo command once; the rules list only its arguments. The AFTER row is the measured isolated-test output; its byte count depends on the scratch and Node paths. Normalizing the managed block home to `/home/budget` and substituting the component fixture’s quoted command gives 1565 bytes (~392 tokens), which the occupancy test enforces. The per-prompt router additions are unchanged: no `router-*` entry of the component budget differs between the L2 base and this branch.

Historical count (before deduplicating the managed command; not remeasured): `claude -p` with the `/context` slash command (Claude Code 2.1.341, no model call, `HOME` and the project in scratch): custom agents 1.4k to 466 tokens, memory files (`CLAUDE.md`) 446 to 618 tokens, total 15.0k to 14.3k of 400k. The isolated homes contain only Kairo-owned files, so this is Kairo's part of a session, not the full occupancy of a real session (other plugins, MCP servers, skills, the owner's instructions).

Historical behaviour after `/clear` (same pre-fix run). One headless session ran `/context`, `/clear` and `/context` again (stream-json input; the output carries a `conversation_reset` event with `trigger: clear` and a new session id). Every startup category is identical before and after `/clear` in both homes (custom agents, memory files, skills, system prompt and tools); the second report adds only a `Messages` row of 132 tokens, the transcript of the two local commands. So `/clear` reloads the same Kairo-owned startup context: the migration shortens the agent list and lengthens `CLAUDE.md`, and the result is stable across `/clear`. The earlier whole-environment diagnosis (post-`/clear` HUD about 70%, Engram #15941) cannot be reproduced in an isolated home; it needs the supervised check below.

Supervised check on the real environment (read-only for Kairo files, no model call; it reads the real `~/.claude`, so run it yourself, once per installation state):

```sh
cd <project> && printf '%s\n' '{"type":"user","message":{"role":"user","content":"/context"}}' '{"type":"user","message":{"role":"user","content":"/clear"}}' '{"type":"user","message":{"role":"user","content":"/context"}}' | claude -p --input-format stream-json --output-format stream-json --verbose > context.jsonl
```

The two `Context Usage` reports are the assistant text events of `context.jsonl`; compare their categories before and after the migration.

What is enforced. `test/l2-t9-context-occupancy.test.js` builds the AFTER home in a scratch directory (a legacy kit, the migration, `kairo setup --yes`, stub provider CLIs so the wrapper set is the same on every machine) and checks: the agent list is the six baseline agents plus the wrappers, within the recorded budget and smaller than the legacy list; every description is short and its definition stays in the on-demand file; each `CLAUDE.md` block appears once and the only growth over the plain block is the pinned command (four occurrences, counted and measured path independently, with the managed block measured under the budget's fixed home); exactly one Kairo plugin is enabled in the project and it ships no agents, skills, commands or MCP file; no Kairo MCP entry, settings hook or skill. The BEFORE figures are a recorded measurement (`occupancy.before` in `test/fixtures/context-budget.json`, with its commit and method); a test never reads git history. Growth of an AFTER figure is recorded in the same section, like a component budget.

Findings, reported and not fixed by this measurement:

1. The always-loaded kit block now repeats the full managed-runtime command four times (+504 bytes, about 126 estimated tokens in the measured home; 203 in the long path of the test home), which is Kairo text loaded in every session. A shorter form (one pinned command, or a wrapper on `PATH`) would remove most of it. The component budget does not see it because it renders the block with the plain `kairo` command.
2. `kairo setup --yes` on a home that has the managed runtime but not the legacy plugin also installs the legacy `kairo-router@kairo` from GitHub: two Kairo plugins (two sets of hooks) are enabled in one project. `installRouter` in `src/global/team/setup-bootstrap.js` and `routerInstalled` in `src/global/team/setup-change-preview.js` look only for the legacy id. A migrated home avoids it because the legacy plugin is already installed there; a todo test pins the expected behaviour.
3. After migration the legacy plugin stays installed at user scope and is only disabled in the migrated project's local scope (L2 U7, open item 2), so other projects keep the legacy plugin enabled; the plugin manifest figure above is per project.
4. `kairo setup --yes` leaves `*.kairo-backup.<timestamp>` copies next to every agent file it rewrites. They do not end in `.md`, so a session does not list them (the figures above ignore them), but they accumulate in `~/.claude/agents`.

## Rules the tests enforce

1. Size: a component fails when it renders larger than its `budgetBytes`. A smaller component passes.
2. Budget record, for every entry (router ones included): `baselineBytes` is a positive integer and `input` says what was measured. `budgetBytes` must equal `baselineBytes`, or the entry must carry an `increases` list that explains each step. A budget below the baseline fails. A budget above the baseline with no such list fails, whatever other text the entry holds.
3. Mandatory content: each component must still contain the text routing, admission, review and continuity rely on (contract pointers including the handoff rules, the `kairo team route` and `kairo team exec` commands, the ROUTED requirement, the instruction to pass the delegated task through unchanged and to forward errors and the fallback block unchanged, the quota fallback block, the role-to-model rows, the pacing line with the next writer, the verdict command, the consent wording of each onboarding ask). Each marker names why it is required, so a budget cannot be met by deleting it. Markers labeled "identification" (names, headings, markers) only identify a component; they are not routing controls.
4. Per-prompt additions: the structural test above.
5. Exports: the exported helpers and constants keep their previous output byte-for-byte (`WRAPPER_COMMANDS`, the wrapper frontmatter, the onboarding asks by SHA-256, the router sentences).

## Run

```sh
node --test test/context-budget.test.js
node --test test/l2-t9-context-occupancy.test.js
npm run test:router-plugin
```

The plugin runner is local; it makes no model call. Plugin tests may import only their own files, so the budgets of the plugin-measured pieces are also embedded in `hooks/context-budget.test.ts` (`ROUTER_BUDGET_BYTES`), and the node test fails if they differ from the fixture.

## Raise a budget

Growth is allowed when it is deliberate. In the same change as the growth:

1. Edit `budgetBytes` of the component in `test/fixtures/context-budget.json`. Keep `baselineBytes` as the original measurement.
2. Append one record to its `increases` list:

   ```json
   { "date": "2026-11-12", "fromBytes": 3145, "toBytes": 3300, "reason": "what was added and why the session needs it" }
   ```

   The first record starts at `baselineBytes`, each record starts where the previous one ended, and the last one ends exactly at `budgetBytes`.
3. For a component measured by the plugin test (`router-plan-*`, `router-pacing-line`, `router-pacing-line-degraded`, `router-pending-verdict`, `router-stale-load-warning`), update `ROUTER_BUDGET_BYTES` in `integrations/claude-code/kairo-router/hooks/context-budget.test.ts` to the same number.
4. If a required marker moved or was reworded on purpose, update the marker in the test with the same reason.
5. A new per-prompt addition: measure it, add its component, and add it to the structural test's expected list.

Do not raise a budget to make a failing run pass without a reason a reviewer can read.

See also [context-diagnosis.md](context-diagnosis.md): `kairo doctor` gives a static, bytes-only diagnosis of the instruction files and MCP servers a host could load.
