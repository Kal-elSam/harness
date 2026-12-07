# Global wrappers without static model pins

Proposed replacements for hand-installed global agent files that pinned a Codex model. Nothing here is applied by Kairo: no generator in this repo writes these files, so a normal `kairo sync` neither restores the old pins nor installs these files.

Originals are backed up byte for byte in `~/.harness/backups/static-pins-20261207/` (see `SHA256.txt` there when present).

## Claude Code wrappers (`claude-agents/`)

| File | Role passed to route and exec | Sandbox |
|------|------------------------------|---------|
| `team-builder-codex.md` | Builder | workspace-write |
| `team-reviewer-codex.md` | Reviewer | read-only |
| `team-researcher-codex.md` | Researcher | read-only, web search |
| `team-plan-critic-codex.md` | Technical Lead | read-only |
| `team-jd-judge-codex.md` | Reviewer | read-only |

The live files `~/.claude/agents/team-*-codex.md` are symlinks into `~/.config/skillshare/agents/`. Write the new content over the SOURCE files in `~/.config/skillshare/agents/` (skillshare owns the links, `~/.config/skillshare/config.yaml`). Do not replace the symlinks.

Apply only after the runtime that ships `kairo team route --role ... --host` and `kairo team exec --task-id --sandbox` is the installed one.

## Codex agent files (`codex-agents/`)

Copy over `~/.codex/agents/{worker,verifier,test_runner,architect,explorer}.toml`. They drop `model` and `model_reasoning_effort`. A Codex agent file has no field for a dynamic model, so this is the minimal option: the file no longer pins anything, and provider, model and effort come from `kairo team route --host codex --role ROLE --json` followed by `kairo team exec`.

Not touched: `~/.codex/config.toml` sets a session default `model` and `model_reasoning_effort`. That is the owner's session default, not an agent pin, and it is outside this change.

## Rollback

Copy the files from the backup directory back to the same names.
