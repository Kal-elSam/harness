# Getting started

This guide takes you from install to your first piece of work. You do not need to know how
Kairo works inside, choose models, or turn on any governance feature.

## 1. Install

Kairo needs Node.js 22.19 or newer.

```bash
npm install -g @kal-elsam/kairo-runtime
```

You can also run it without installing, by writing `npx @kal-elsam/kairo-runtime setup`
instead of `kairo setup` below. Kairo configures the AI tools you already use; it does not
install them.

## 2. Run setup

Open a terminal in your project (a Git repository or any folder) and run:

```bash
kairo setup
```

On a terminal, setup walks through four steps and asks before it changes anything.

### Step 1: Detect

Setup lists every supported host with three separate facts:

| Fact | What it means |
| --- | --- |
| executable | The host's command was found on your PATH (with its path), was not found, or is not checked because Kairo knows no command name for that host. |
| configuration | A Kairo-managed or host configuration folder was detected. A folder alone does not prove the tool is installed. |
| authentication | `verified` only when the host's own status command ran successfully (exit code 0) and reports a signed-in account; `credentials stored, not verified` where the status only proves stored credentials exist (OpenCode); `not signed in`; `not verifiable` (for example Cursor, whose status is advisory); or `not checked` with the reason (the status command timed out, could not run, or exited with an error code). |

A host with a configuration folder but no command on PATH is listed as `configuration detected,
executable not found`. It is not preselected in step 2; install the host, or type it explicitly.

Detection runs each host's version command and its sign-in status command, and only
for hosts whose command was found on PATH. For a signed-in Codex it also runs `codex app-server`
to read the model catalog. It never calls a model and never spends quota. The checks for all
hosts run at the same time, and each command is limited to 10 seconds, so the longest the Detect
step can wait is about 20 seconds (one version call plus one status call per host, in parallel).
Step 4 detects once more, so a whole guided run can spend about 40 seconds in detection in the
worst case.

The read-only preview you get off a terminal, and `--dry-run`, read provider state more than once, so the Detect commands (including
`codex app-server`) can run more than once in a single run, and, only
inside a Git repository, also run the existing analyst discovery. That discovery runs more host
commands (for example `claude -p /usage --output-format json`, `codex app-server`,
`cursor-agent models`, `opencode models`, `opencode stats` and `pi --help`) and makes network
requests (such as the Hugging Face leaderboard API). Setup also asks the local Ollama server
(`http://127.0.0.1:11434/api/tags` by default) which models it has; this happens in `--dry-run` and
when setup applies, but not in the off-terminal preview, and the request can be made more than once in a single run. With the default address the request
stays on your machine; if `OLLAMA_HOST` points to another host, the request goes to that host.
A host command may create its own files when it is invoked. See the
[CLI reference](cli-reference.md) for the full list.

### Step 2: Configure

Setup proposes to configure the hosts whose command was found. Press Enter to accept, or type a
comma-separated list such as `claude,codex` to change it; only the hosts you confirm are set up,
including the Claude Code kit and the `kairo-router` plugin, which run only when Claude is among
them. The shared project file `.kairo/roles.json` is written only with agents of the hosts you confirm: an existing agent file of an unselected host is not registered there. When no host command was found, nothing is selected by default: install a host and run
`kairo setup` again, or type the host you want. You are not asked to pick models or to enable
anything else.

Setup then offers, optionally, to add your own [Artificial Analysis key](artificial-analysis.md).
Answer `n` (the default) to skip it. If you add one, setup can check it with the service when
you ask, and the key is stored only after you confirm the changes in step 3. If you cancel, the
key is discarded.

### Step 3: Review and apply

Setup prints the plan it would apply: the steps that will run for your selection and the files and
directories it will **create**, **modify** (only Kairo's own managed part; the rest of the file is
kept), **replace** (the whole existing file) and **keep**, with counts, short paths, the owner and
the backup of each file that changes. Long lists are summarized per directory; run
`kairo setup --dry-run --verbose` for every file. Then it asks `Apply these changes? [y/N]`, and when
the plan replaces existing files the question names how many. The default is no: only `y` or `yes`
applies; Enter, end of input or any other answer changes and stores nothing. Existing files that
Kairo changes are backed up first. `kairo rollback` restores only the backups under
`~/.harness/backups`: those of the managed instruction files, the Codex hook file and the OpenCode
plugin. Backups kept next to the file (the Claude kit and the roles files) are not restored by it:
restore them by hand by copying the backup file back over the file. SDD skill backups are not restored
by it either: use `kairo components rollback sdd-core --receipt <id>`. Kairo's own component copies
under `~/.harness/components` have no backup. A symbolic link under `~/.harness/components` is never
overwritten or followed, even when you confirm: the plan lists it under "Will not be written
(conflict ...)", and setup then fails for that component with the link path and the manual
resolution (remove or replace the link with a regular file or directory, then run `kairo setup`
again). That conflict is found before anything is written, so the run writes nothing at all, not even
the components without a link. Already have hosts, plugins or tools configured? Read [Kairo with an existing setup](existing-setups.md).

### Step 4: Verify

After a successful apply, setup shows:

- the doctor result in a few lines (`kairo doctor` has the details);
- what is really available now for each host you configured: `ready` (command found and
  signed in), `installed, not signed in`, `installed, authentication not verifiable`, or
  `not installed`;
- the Artificial Analysis key status;
- one next command to run.

Setup does not check paid model access, because that calls the providers' models. When you want
that check, run `kairo team verify-access --refresh` yourself.

## 3. Form your team

Setup itself calls no model. It reads local files, runs the detection commands described above and,
for the preview, reads provider state. Checking paid model access is a separate step that you start.
The order for a new user is:

1. Run `kairo setup`. It installs the managed files and shows what it found.
2. Check model access, only if setup says it is needed. A fresh Kairo home has no access
   evidence, so `kairo team analysts` lists no analyst and says why (`model access is not verified`).
   The step is `kairo team verify-access --refresh`. For Claude it makes one model call per model in the
   catalog (13 at the time of writing) plus a sign-in check, and those calls count against your plan or
   credits: models your plan denies cost nothing, allowed ones cost about one cent each. For Codex
   it reads the model list and makes no model call. Setup prints this step, with its consumption, as
   the next command when it is the one that unblocks you. It never runs it.
3. Choose an analyst with `kairo team analysts`, then run
   `kairo setup --analyst MODEL --yes` (or `kairo team analyze --analyst MODEL --yes`). Analysis is a
   model call and spends provider usage, so it also needs an explicit analyst and `--yes`.
4. Review the draft with `kairo team show`, then run `kairo team approve --yes`. If approval fails,
   the command prints each reason, for example a seat that has no model, and `kairo team show`
   prints the reason next to that role.

Without a key from [Artificial Analysis](artificial-analysis.md) Kairo has no benchmark scores, so some
seats can stay empty. That is reported as a reason; no score is made up.

### If you have no Artificial Analysis key

You can still form and approve a team. Kairo does not pick a model for a seat it has no evaluation for;
you pick it, and the product keeps saying that its capability is unverified.

1. Verify access. Run `kairo team verify-access --refresh` if setup asked for it. A model is offered
   for assignment only when its access is verified.
2. Analyze. Choose an analyst with `kairo team analysts` and run
   `kairo team analyze --analyst MODEL --yes`.
3. Assign. `kairo team show` lists each empty seat (for example Technical Lead and Quality Lead), each
   role the project needs that has no seat, and the models with verified access you can give them. Preview
   with `kairo team assign --role "Technical Lead" --model MODEL`, then apply with `--yes`. The preview
   says: `Capability is unverified for MODEL in ROLE: no capability evaluation is available for this
   role. The assignment is your decision and gives no capability credit.`
4. Approve. Run `kairo team approve --yes`. Your manual seats are accepted for the model you chose;
   every other rule still applies (a Reviewer on a different provider than the Builders, availability and
   access). `kairo team show` then marks those seats `capability unverified, manual`.

Four things are kept apart. Verified access means the provider lets you use the model. An approved
assignment means you authorized that model for that role. Verified capability means there is valid
evidence, from Artificial Analysis or from a local role probe, that the model meets the role's
requirements. A verified result means one specific run produced evidence and passed the required checks.
Your assignment gives the first two, never the last two. `kairo team rebuild` keeps manual assignments
that are still valid and tells you the role, the model and the reason for any it cannot keep. When you
later add a key, Kairo can recommend better, and your manual decisions are not changed for you.

## 4. Start working

Run the next command that setup printed. In a Git project with no approved team it is
`kairo team onboarding`, which gives read-only advice for your first session. Later, `kairo status`
shows the health of your setup at any time.

If a host shows `installed, not signed in`, sign in with that host's own login command, then run
`kairo team providers` to see the new state.

## Running setup again

Running `kairo setup` again is safe. It shows the current state, leaves anything already current
as it is, and keeps a stored Artificial Analysis key. The preview lists what is already current as
kept, and as changes only what would really change, plus the few records Kairo rewrites on every
run (its state, its history and an SDD record), each with the reason. If a run stops part way, or a step reports a failure (for example a conflict with a symbolic link
or the SDD skills step), setup exits with a non-zero code, never prints `Setup complete`, records the
attempt as failed in the history and records no installation in the state. It reports what was
applied and what was not (from every receipt), the backups it took (each one exists) and recovery
commands that work in the state it leaves (`kairo rollback --to <timestamp> --apply` restores the
snapshot under `~/.harness/backups`; for SDD skill backups it names the SDD rollback or says which file
to copy where); run `kairo setup` again after you remove the cause and it repairs what is still missing.

## Scripts and CI

Off a terminal, `kairo setup` only prints a read-only preview (the same Detect facts, the list of
files and directories it would change, and the next command) and never waits for input. Use `kairo setup --yes` to apply without questions, or
`kairo setup --dry-run` to preview. `kairo setup --yes` and the explicit `--adapters` and
`--components` flags behave as before.
