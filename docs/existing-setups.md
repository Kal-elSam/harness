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

How answers are read: in the `[Y/n]` confirmations of `kairo setup`, `kairo sync` and `kairo upgrade`,
only `y` or `yes` (any letter case, spaces ignored) or an empty line, where the prompt shows yes as its
default, applies the change. `n`, `no`, any other text (for example `maybe`), the end of input and an
interrupt cancel, write nothing and report that nothing was applied. The guided setup question
`Apply these changes?` accepts only an explicit `y` or `yes`.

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

`kairo install` and `kairo setup` keep the components of an existing install unless you pass a selection
(`--components` or `--no-default-components`): with no selection, the saved list in `~/.harness/state.json` is
applied exactly, nothing added and nothing removed, and the output names it (`Components: ...`). The catalog
defaults apply only on a new install. An install where `sdd-core` was retired stays without it.

### SDD operations and kept conflicts

`kairo sync --dry-run` lists the SDD operations the applied run performs (files to create, update or keep
because of a conflict, with their home-relative paths) and the records it writes (`~/.harness/state.json`,
`~/.harness/history.jsonl`, the SDD receipt and backups), so nothing the applied run writes is hidden from the
preview; `kairo diff` lists the same operations as planned changes. When an existing SDD file conflicts with
the Kairo copy (you created or edited it), `install`, `setup`, `sync` and `upgrade` keep it unmodified and print
a warning that names it. Inspect it with `kairo components verify sdd-core`; to replace it with the Kairo copy
(a backup is taken first) run `kairo components configure sdd-core --overwrite-conflicts`.

## Retiring sdd-core

`sdd-core` is no longer part of a default install, but an install made earlier keeps it in its saved
component list, so `kairo sync` keeps maintaining it. To make Kairo stop managing it, run the explicit
command. Setup, sync and upgrade never run it.

```bash
kairo components retire sdd-core --dry-run   # the plan: nothing is written
kairo components retire sdd-core --yes       # apply
```

The command asks no question: without `--dry-run` or `--yes` it refuses and changes nothing, in a
terminal or not. With both flags, `--dry-run` wins and nothing is written.

What it does:

- Removes `sdd-core` from the saved component list, so a later `kairo sync` no longer selects it.
- Rebuilds the managed block of each instruction file from the remaining components. Only the SDD Core
  section goes; your text outside the markers is not touched.
- Deletes the SDD skill files and the files under `~/.harness/components/sdd-core/` that Kairo wrote and
  that are still byte-identical to what it recorded.
- Backs up every file it changes or deletes under `~/.harness/backups/` before touching anything, and
  appends one `components retire` line to the history.

What it keeps, and says so in the plan:

- A skill file or asset you edited after Kairo wrote it (`kept-modified`).
- A file you adopted with `kairo components adopt sdd-core`, and any file Kairo has no record of
  (`kept-not-owned`). A path listed as adopted is kept whatever its content.
- An instruction file whose path in the saved state is not the one the adapter registry defines, or
  whose adapter the registry does not know (`kept`, with the reason). Only registry paths are rewritten.
- A file already gone (`already-absent`); it is never recreated.
- A folder it did not empty. The SDD persona is state only (no host file), so it is cleared from state.

If a step fails, the command finishes the other resources, reports each failed path with its error,
exits non-zero and keeps tracking only what is not removed yet. Run it again to finish. A second run
after success changes nothing.

To bring `sdd-core` back, select it explicitly: `kairo install --components orchestrator,sdd-core`.

## Known limits

- A managed instruction file that is a symbolic link is written through the link: the target file
  changes, not the link, and a backup of it is taken. The preview names the target. The
  `~/.codex/hooks.json` file and the OpenCode plugin are different: when one is a symbolic link, Kairo
  replaces the link itself with a regular file (for the hook file the content is merged and a backup
  is taken) and the file the link pointed to is left unchanged. These entries are listed under "Will
  replace", with the link named, and the confirmation question names them.
- A symbolic link under `~/.harness/components` is never overwritten, followed or replaced, even with
  `--yes`. If a Kairo component file, or a directory on its way, is a symbolic link (whatever it points
  to, inside or outside `~/.harness`, or to nothing), Kairo does not write, create, delete or replace
  anything at or through that link, and the link and the bytes of what it points to stay exactly as they
  were. The preview lists the link under "Will not be written (conflict: ...)", and setup fails for that
  component: the output names the component and the link path, never the content of the target, and
  tells you the manual resolution: remove or replace the link with a regular file or directory, then run
  `kairo setup` again. The link is found by a preflight before the first write of the run (managed
  configuration, components, SDD skills), so with a link conflict nothing at all is written: not even the
  components that have no link, and no history line. The output says so (`Applied: nothing`, every
  component listed as not installed) and there is nothing to recover. Kairo has no option to follow a
  link and no automatic fix. Each component file is written to a temporary file in its own directory and
  moved into place with a rename after a last check of the destination and of every directory on its
  way, so a link that appears in between is not written through (a link placed at the final path in the
  last instant is replaced by the rename, never written through). That last check also looks at the
  temporary file, and a rename that fails after it is reported as the same conflict. What remains: a
  process with write access to the Kairo home that acts between that last check and the rename can still
  redirect one write. Such a process can already modify your files directly, and an existing link is never
  written through. Setup with explicit adapters states a link conflict before any confirmation (the link
  path, that nothing will be written, the manual resolution), asks no question and exits non-zero. After a
  failed or partial SDD run, a skill file is taken over by the next run only when it is byte for byte the
  copy the plan would write; a receipt file alone never decides it. SDD skill files and kit files that are themselves links are kept and never written.
- `kairo sync` and `kairo upgrade` apply the same rule and fail instead of skipping the linked
  component. With `--yes`, they run the same preflight as setup before their first write: when a
  component file, a directory on its way or the components directory is a symbolic link, nothing at
  all is written (no component, no managed configuration, no backup, no state change), the exit code
  is non-zero, no success line is printed (`Applied upgrade ...`, `Applied repairs ...`), and the
  output names the component, the link path and the manual resolution (never the content of the
  target) and says what was and was not updated (`Applied: nothing`, the components listed as not
  installed). The history records the run as `failed` (never `applied` or `repaired`) with the operation
  `component files`; with `--json` the same status is carried as `ok: false`, `status: "failed"`
  and `failed` next to the existing fields. After you replace the link with a regular file or directory
  the next run succeeds and records success. A run with no link behaves as before. `--yes` means
  "accept the permitted changes": it never authorizes writing at or through a link and never turns an
  error into success. Previews (`--dry-run`, `upgrade` without `--yes`) write nothing and still list the
  linked component as not written.
- Every confirmation of an interactive setup (the wizard, the readline plan question, the guided
  `kairo setup` flow after its Review), of an interactive `kairo sync` and of an interactive
  `kairo upgrade --yes` is asked only after the link conflicts have been looked for. With a conflict the
  link path and the manual resolution are shown, no question is asked (the guided flow still prints its
  Review, then states the conflict instead of asking `Apply these changes?`), nothing is written and the
  command exits non-zero. A skipped question is never consent: on a detected conflict no apply is called at
  all (the guided flow, the interactive sync and the interactive upgrade report the failure from a read-only
  plan), so a link that another process removes right afterwards does not turn into a write nobody confirmed.
  Only an explicit yes answered in the run, or `--yes` given by you to a non-interactive run, reaches an
  apply. The preflight summary that `kairo sync` and `kairo upgrade` print before they
  apply states the link conflict too; it never says that the home is clean or that no change is planned. The conflicts are looked for again
  immediately before the apply, so a link created after you confirmed ends in the same outcome with
  nothing written; the residual race described above (a process with write access to the Kairo home acting
  between the last check and the rename) is unchanged, and none of this is absolute protection against
  concurrent changes by the same user. If another process of the same user moves a component directory
  while Kairo is writing into it, Kairo reports a conflict and writes nothing through a link, and a temporary
  file named with the Kairo temporary prefix may remain in the moved directory and can be deleted.
- `kairo doctor` and `kairo status` look at the component paths without following links. A component
  file, a directory on its way or the components directory that is a symbolic link is never healthy,
  whatever the link points to: the check is reported as `CONFLICT` (the link stands where Kairo would
  write and points inside `~/.harness` or to nothing) or `UNSAFE_TARGET` (the link points outside
  `~/.harness`), the component is listed under the same label, `ok` is false and the exit code is
  non-zero. The message names the link path and the manual resolution, never the content of the
  target. The link checks are read-only, read no file content and make no network call, and
  `kairo sync` cannot repair a link: resolve it by hand. When one directory (for example the components
  directory) is the link, every component below it is reported under the same label.
- Component copies under `~/.harness/components` are Kairo's own. If you edited one, a run replaces
  it and takes no backup.
- `kairo rollback` restores only the `~/.harness/backups` snapshot. It does not delete the files a run
  created, and it does not restore the kit, roles or SDD backups described above.
- On a first install the Claude kit finds `~/.claude/CLAUDE.md` already created by the managed
  adapter, so a copy of that Kairo-written file is kept next to it.
- A step that fails mid-run can leave the files earlier steps wrote (the preview lists them); there is
  no single transaction around the whole setup. A step that reports its failure in its result (the SDD
  skills step, or a component link conflict) fails the whole setup on every path (`--yes`, explicit
  `--adapters` or `--components`, `--json` and the guided flow): the exit code is not zero, the
  diagnostic names the operation and the reason, `Setup complete` is not printed, the history records
  the attempt as `failed` with the operation, and no installation is recorded in `~/.harness/state.json`
  (a state file that existed before is left byte for byte as it was).
  The output lists every effect of the run, taken from every receipt (the adapters, the component files
  and the SDD receipt), and what was not applied; it names each backup that exists, including the ones
  recorded inside the SDD receipt, and only recovery commands that work in the state the run leaves:
  `kairo rollback --to <timestamp> --apply` restores the `~/.harness/backups` snapshot, and the SDD
  rollback (`kairo components rollback sdd-core --receipt <id>`) is named only when sdd-core was already
  installed; otherwise the text says which backup file to copy where. The SDD skill files a failed run
  wrote are taken over by the next run (the SDD receipt of the failed run is the evidence), so running
  `kairo setup` again after you remove the cause repairs what is missing without reporting a conflict
  on files Kairo wrote itself.
