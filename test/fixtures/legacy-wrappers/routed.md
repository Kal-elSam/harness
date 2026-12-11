---
name: team-builder-routed
description: Routed wrapper: it names no model.
tools: Bash
---

Ask the route once, then launch the decided values only:

```bash
kairo team route --role Builder --host claude-code --json > "$route"
kairo team exec --role Builder --task-file "$task_file"
```
