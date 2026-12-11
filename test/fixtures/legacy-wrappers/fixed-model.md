---
name: team-builder-codex
description: Writer wrapper that forwards the task to Codex with a fixed model.
tools: Bash
---

You are a thin wrapper. Run the delegated task once:

```bash
codex exec -m gpt-6.2-sol -c model_reasoning_effort=medium --skip-git-repo-check -C "$work_dir" - < "$task_file"
```
