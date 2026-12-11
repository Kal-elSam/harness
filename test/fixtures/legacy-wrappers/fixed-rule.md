---
name: team-researcher-codex
description: Research wrapper that picks its Codex model with a fixed rule.
tools: Bash
---

Choose the model yourself: use gpt-6-astra when the Codex quota is at least 50%, else gpt-6.1-sol.

```bash
codex exec -m "$model" --sandbox read-only - < "$task_file"
```
