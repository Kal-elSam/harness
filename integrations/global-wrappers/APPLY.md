# Global wrappers without static model pins

Proposed replacements for hand-installed global agent files that pinned a Codex model. Nothing here is applied by Kairo: no generator in this repo writes these files, so a normal `kairo sync` neither restores the old pins nor installs these files. Nothing is integrated, installed or activated by this change.

Originals are backed up byte for byte in `~/.harness/backups/static-pins-20261207/` (`SHA256.txt` lists every hash).

## Claude Code wrappers (`claude-agents/`)

| File | Role used for route and exec | Sandbox |
|------|------------------------------|---------|
| `team-builder-codex.md` | Builder | workspace-write |
| `team-reviewer-codex.md` | Reviewer | read-only |
| `team-researcher-codex.md` | Explorer (existing read-only role; `Researcher` is an available responsibility the route does not know) | read-only, web search |

Each wrapper is one script. The decision comes from the task when it carries `kairo-provider:`, `kairo-model:`, `kairo-effort:`, `kairo-role:` lines (used verbatim, the route is not asked again); otherwise from exactly one `kairo team route --role ROLE --host claude-code [--task-id ID --admission-contract 1] --json`. Any decision that is not `ROUTED` for provider `codex`, any other provider, or a role that is not the wrapper's own, stops with `status: blocked` followed by the exact route output. The wrapper never selects a replacement: the Orchestrator re-routes, through the existing handover of the kairo-router hook.

The live files `~/.claude/agents/team-*-codex.md` are symlinks into `~/.config/skillshare/agents/`. Write the new content over the SOURCE files there (skillshare owns the links, `~/.config/skillshare/config.yaml`). Do not replace the symlinks.

Substitution: a wrapper never selects a replacement. When the route confirms the provider exhausted (`WAIT_FOR_AVAILABLE_PROVIDER`), a Builder or Explorer wrapper prints `status: blocked`, `reason:` and the same `fallback: kairo-<role>` line that `kairo team exec` prints. The kairo-router hook already runs `kairo team detect-exhaustion` on that result and starts its one bounded handover (register.ts:1474-1479, :1762-1842). The Reviewer prints no such line (independent-review roles never get a replacement, launch-decision.js:373). A route that names another provider, waits for an independent review, or is not `ROUTED` prints no such line: the wrapper was the wrong tool, and the Orchestrator re-delegates from the exact route output.

Apply wrappers only to a runtime that supports `--host` on `team route` and `--sandbox` and `--task-id` on `team exec`. Check on the target runtime (no output means compatible):

```sh
for f in --sandbox --task-id; do kairo help | grep -E '^\s+team exec ' | grep -q -e "$f" || echo "missing in team exec: $f"; done
kairo help | grep -E '^\s+team route --role' | grep -q -e '--host' || echo "missing in team route: --host"
```

On 2026-12-07 the installed `kairo` printed `missing in team exec: --sandbox`, so these wrappers are NOT applicable to it yet.

## Not touched: Gentle AI owned

`team-jd-judge-codex.md` and `team-plan-critic-codex.md` are the Gentle AI judge and critic actors. They are not part of this set, are not mapped to another role, and keep their independence contract. Reported for the Owner: both still carry fixed models chosen by a quota script (`gpt-6-astra` or `gpt-6.1-sol`, high effort). Changing that is Gentle AI contract territory.

## Codex agent files (`codex-agents/`)

Copy over `~/.codex/agents/{worker,verifier,test_runner,architect,explorer}.toml`. They drop `model` and `model_reasoning_effort` and keep their instructions, `sandbox_mode` and permissions. A Codex agent file has no field for a dynamic model, and inheriting the session model is not dynamic selection. These files are therefore not a launch path: governed delegation goes through `kairo team route --host codex --role ROLE --json` and `kairo team exec`.

What a native `spawn_agent` of such an agent meets (see the guard test in `test/static-pin-wrappers.test.js`, and `test/stage02-u6-launch-authority.test.js` rule 12):

- Launch authority active for the project: declined with `launch_authority_unavailable`, and `kairo team exec --role` is named.
- Launch authority not active: allowed unchanged (`authority_not_activated`). The agent has no model of its own, so it runs on the session model and effort, not on the Kairo route.

Not touched: `~/.codex/config.toml` sets a session default `model` and `model_reasoning_effort`. That is the session default, not an agent pin.

## Install condition for the five toml files

They stay unapplied until launch authority v1 is verified active for the projects where Codex runs. Check (needs `"effective": true`; this change does not activate anything, and does not touch v2):

```sh
kairo team admission status --launch-protocol kairo.launch-directive/v1 --json
```

On 2026-12-07 it answered `"state":"inactive","effective":false`. While it is not active, a native spawn of these files is allowed unchanged and runs on the session model, which is not dynamic routing.

## Rollback

Copy the files from the backup directory back to the same names.
