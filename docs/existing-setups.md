# Kairo with an existing setup

This guide is for you if you already use AI hosts, plugins and tools (Claude Code, Codex, OpenCode,
Cursor, Gentle AI, Engram, CodeGraph and others) and you want to add Kairo without losing anything.

The rule: **Kairo never overwrites configuration it does not own without telling you first.** Before
it installs or modifies anything, `kairo setup` shows a preview of the files and directories it will
create, modify, replace or keep. You do not have to remove any other tool.

## What Kairo touches

| Where | What Kairo does | Backup |
|---|---|---|
| `~/.<host>/...` instruction files (for example `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.config/opencode/AGENTS.md`) | Adds or updates only its own block between `<!-- harness:managed:start -->` and `<!-- harness:managed:end -->`. Everything outside the markers stays as it is. | Yes, before the file changes (`~/.harness/backups`). |
| `~/.codex/hooks.json` | Adds or updates only its own hook registrations. Every other hook stays registered. | Yes (`~/.harness/backups`). |
| `~/.config/opencode/plugins/kairo-pacing.js` | Writes its own plugin file only when the path is free or already holds a Kairo file (it carries a Kairo marker). A file without the marker is left alone. | Yes, when it replaces an older Kairo file. |
| `~/.claude/agents/kairo-*.md`, `~/.claude/commands/kairo-continue.md`, the Kairo section of `~/.claude/CLAUDE.md` | The Claude Code kit. Only files that carry the Kairo marker are updated; any other file at those paths is skipped. | Yes, a copy next to the file (`<file>.kairo-backup.<stamp>`). |
| `~/.agents/skills/sdd-*` and `~/.claude/skills/sdd-*` | The SDD skills. A file that exists and was not written by Kairo, or that you changed, is kept byte for byte. | Yes, for a Kairo file that drifted (`~/.harness/integrations/sdd-core/backups`). |
| `~/.harness/` | Kairo's own state, component copies, history, SDD records and backups. | Backups only for the files above. |
| `<project>/.kairo/roles.json` and the Kairo role files of the hosts you select | Written only when the project already has an approved team (or when you pass `--analyst`). Existing role entries stay. | Yes, a copy next to the file. |
| `~/.harness/secrets/` | The optional Artificial Analysis key you type, in a private file. The preview shows its path, never its content. | Not applicable. |
| Claude plugin files | The router step runs `claude plugin marketplace add` and `claude plugin install`; the Claude CLI writes its own files. | Not applicable. |

## What Kairo never touches

- Settings and MCP configuration of other tools (for example `settings.json`, `.mcp.json`,
  `opencode.json`, `config.toml`). Entries for Engram, CodeGraph, Gentle AI or any other plugin stay
  exactly as they are.
- Agent, command and skill files of other tools, even in the same directories as Kairo's files.
  The preview lists each shared directory with the number of other items that stay untouched
  ("Not touched").
- Project files that are not Kairo's (for example your project `AGENTS.md`, or agent files of
  another tool in `.claude/agents`).
- A file at a Kairo path that holds foreign content: it is listed under "Kept as it is" and skipped.

Kairo does not install, remove or require Gentle AI, Engram, CodeGraph or any other tool.

## How to read the preview

`kairo setup` on a terminal prints the preview in step 3 (Review and apply), before the question.
Off a terminal, `kairo setup` and `kairo setup --dry-run` print the same list and write nothing.

```text
Will create: 91 file(s), 72 directories
Will modify (Kairo changes only its own managed part; the rest of the file is kept): 1 file(s)
  ~/.codex/AGENTS.md  (yours, with a Kairo managed part; ...; backup at: ~/.harness/backups/<timestamp>/.codex__AGENTS.md)
Will replace (the whole existing file is replaced): none
Kept as it is: 7 file(s)
Not touched: other items in 3 directories that Kairo also writes to
```

- **Will create**: the path does not exist yet.
- **Will modify**: the file exists and Kairo changes only its own managed part. The owner reads
  "yours, with a Kairo managed part" when your content is in the same file.
- **Will replace**: the whole existing file is replaced (for example a Kairo-owned agent file that
  differs from the shipped copy). The confirmation question then says how many files it replaces.
  The line tells whether a backup is taken and where.
- **Kept as it is**: the file is relevant to your selection and is not changed, because it is
  already current or because it is not Kairo's.
- Paths start with `~/` (your home) or `./` (the project). Long lists are summarized per
  directory. Use `kairo setup --dry-run --verbose` to print every file.
- **Will be written by this step, details not available in advance**: a step cannot list its files
  before it runs (the team analysis, the roles files that depend on it, and the files the Claude CLI
  writes when it installs the router plugin). They are named, not guessed.
- **Rewritten on every run**: `~/.harness/state.json`, `~/.harness/history.jsonl` and a new SDD
  record under `~/.harness/integrations/sdd-core/` change on every apply, with the reason shown. A
  second run with nothing else to do lists only these.
- A step that cannot be planned (for example a `hooks.json` that is not valid JSON) is shown as
  "Could not be planned" in the off-terminal preview. The guided flow stops at the Review with the
  reason before asking anything. Fix the file first.

## Cancel

Nothing is written before the confirmation. Answer anything other than `y` or `yes` (Enter
included), end the input or interrupt (Ctrl-C) at any question, and the home and the project stay
byte for byte as they were. A key you typed is discarded.

## Backups and how to roll back

- `~/.harness/backups/<timestamp>/` holds a copy of each managed instruction file, the Codex hook
  file and the OpenCode plugin before it changed. List the snapshots with `kairo backups`. To roll
  back, preview a restore with `kairo rollback --to <timestamp>` and apply it with
  `kairo rollback --to <timestamp> --apply`. The command takes a safety backup of what it replaces.
  It restores only these backups.
- Kit, roles and `roles.json` backups sit next to the file as `<file>.kairo-backup.<stamp>`.
  `kairo rollback` does not restore them: copy the backup file back over the file by hand.
- SDD skill backups are under `~/.harness/integrations/sdd-core/backups`; `kairo rollback` does not
  restore them either. Restore with `kairo components rollback sdd-core --receipt <id>`.
- Component copies under `~/.harness/components` have no backup.

If a run fails part way, setup reports what was applied and what was not. The preview you saw lists
the backups it announced; run `kairo setup` again and it repairs only what is still missing.

## Reinstalling over a previous Kairo install

The preview says what is already current and will be kept, and lists as changes only what would
really change. Kairo's own block in your instruction files is replaced and your content around it
is kept.

## Known limits

- A managed instruction file that is a symbolic link is written through the link: the target file
  changes, not the link, and a backup of it is taken. The preview names the target. The
  `~/.codex/hooks.json` file and the OpenCode plugin are different: when one is a symbolic link, Kairo
  replaces the link itself with a regular file (for the hook file the content is merged and a backup
  is taken) and the file the link pointed to is left unchanged. These entries are listed under "Will
  replace", with the link named, and the confirmation question names them.
- A Kairo component file that you replaced with a symbolic link to your own file, and any Kairo file
  that Kairo replaces inside a directory that is a link, is overwritten where the link leads when it
  differs from the shipped copy. The preview lists it under "Will replace" as not Kairo's, names the
  real target and says whether a backup is taken (none for a component copy). SDD skill files and kit
  files that are themselves links are kept and never written.
  A linked file whose target stays inside the Kairo home is listed as Kairo's, with its target and
  warning, and its content is overwritten all the same.
- Component copies under `~/.harness/components` are Kairo's own. If you edited one, a run replaces
  it and takes no backup.
- `kairo rollback` restores only the `~/.harness/backups` snapshot. It does not delete the files a run
  created, and it does not restore the kit, roles or SDD backups described above.
- On a first install the Claude kit finds `~/.claude/CLAUDE.md` already created by the managed
  adapter, so a copy of that Kairo-written file is kept next to it.
- A step that fails mid-run can leave the files earlier steps wrote (the preview lists them); there is
  no single transaction around the whole setup.
