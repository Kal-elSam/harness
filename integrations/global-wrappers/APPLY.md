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

Apply only after the installed runtime ships `kairo team route --role ... --host` and `kairo team exec --task-id --sandbox`.

## Not touched: Gentle AI owned

`team-jd-judge-codex.md` and `team-plan-critic-codex.md` are the Gentle AI judge and critic actors. They are not part of this set, are not mapped to another role, and keep their independence contract. Reported for the Owner: both still carry fixed models chosen by a quota script (`gpt-6-astra` or `gpt-6.1-sol`, high effort). Changing that is Gentle AI contract territory.

## Codex agent files (`codex-agents/`)

Copy over `~/.codex/agents/{worker,verifier,test_runner,architect,explorer}.toml`. They drop `model` and `model_reasoning_effort` and keep their instructions, `sandbox_mode` and permissions. A Codex agent file has no field for a dynamic model, and inheriting the session model is not dynamic selection. These files are therefore not a launch path: governed delegation goes through `kairo team route --host codex --role ROLE --json` and `kairo team exec`.

What a native `spawn_agent` of such an agent meets (see the guard test in `test/static-pin-wrappers.test.js`, and `test/stage02-u6-launch-authority.test.js` rule 12):

- Launch authority active for the project: declined with `launch_authority_unavailable`, and `kairo team exec --role` is named.
- Launch authority not active: allowed unchanged (`authority_not_activated`). The agent has no model of its own, so it runs on the session model and effort, not on the Kairo route.

Not touched: `~/.codex/config.toml` sets a session default `model` and `model_reasoning_effort`. That is the session default, not an agent pin.

## Rollback

Copy the files from the backup directory back to the same names.
