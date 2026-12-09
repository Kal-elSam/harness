# Artificial Analysis key (bring your own)

Kairo uses benchmark data from [Artificial Analysis](https://artificialanalysis.ai) (AA) to compare models. Reading that data needs an AA API key.

## What the key is

- It is your own key for the AA model-evaluation API.
- It is separate from the Claude and Codex subscriptions Kairo uses to run work. Neither one pays for or unlocks the other.
- Kairo ships no key and no shared credential. The published package contains none.
- It is optional. Without it Kairo installs and runs its basic functions.

## Commands

| Command | What it does | Network |
| --- | --- | --- |
| `kairo aa-key set` | Add or replace the key. | No |
| `kairo aa-key status [--json]` | Show whether a key is set and its source (`environment`, `file` or `none`). | No |
| `kairo aa-key check [--json]` | Validate the key against the AA service. | Yes, only here |
| `kairo aa-key remove` | Delete the stored key file. | No |

The key is never accepted as a command-line argument, because it would land in your shell history and the process list. `set` reads it from standard input (at most 1024 bytes; larger input is refused without being echoed), or from a hidden prompt when standard input is a terminal (the terminal mode is restored on every exit, including a stream error). `kairo aa-key` accepts only the actions `set`, `status`, `check`, `remove` and the flags `--json`, `--help`. Any other argument, in any position, is refused with an error that names only the command, the actions and the flags, never the argument:

```bash
printf '%s\n' "$YOUR_OWN_KEY" | kairo aa-key set
kairo aa-key set        # hidden prompt on a terminal
```

`status` prints the source and whether a key is set. It never prints the key, a prefix or a length.

`check` is the only way Kairo contacts AA to validate a key, apart from the optional check offered during interactive setup. Install, `doctor`, `status`, `set` and background paths never validate it. Each failure is explained without echoing the key:

- no key configured
- rejected by the service (HTTP 401 unauthorized, or 403 forbidden)
- rate limited (HTTP 429; the free API has a daily request limit of 100 requests per 24 hours)
- service or network unavailable
- unexpected answer (this includes any HTTP redirect: Kairo sends the key only to the fixed HTTPS host `artificialanalysis.ai`, never follows a redirect, and reports it as an unexpected answer)

`remove` deletes the file, says when there was none, and reminds you if `ARTIFICIAL_ANALYSIS_API_KEY` is still set.

## Data source and request budget

Kairo reads the documented free endpoint, `GET https://artificialanalysis.ai/api/v2/language/models/free`, one page at a time. `kairo aa-key check` sends one GET to the same URL with no `page` parameter, so the service answers with its first page.

- The documented free limit is 100 requests per 24 hours, according to the Artificial Analysis documentation.
- Kairo reuses its local snapshot for 6 hours. While the snapshot is younger than that, it makes no request.
- After a failed request (for example HTTP 401, 403, 429 or 410, a timeout or an invalid page list), Kairo makes no new request for 1 hour. During that hour it returns the cached snapshot, or `unknown` when there is none, with the same error text. The attempt time is stored in the snapshot file, never the key.
- Only one process per Kairo home fetches at a time. It takes an exclusive lock file next to the snapshot (`model-intelligence.json.lock`) and re-reads the snapshot under the lock. A process that does not get the lock makes no request and returns the stored snapshot with a message that a refresh is already in progress. A lock older than 60 seconds (or dated in the future) is treated as left by a crashed process and taken over.
- Team preview actions run in cache-only mode: they never contact Artificial Analysis and never write, and they show the stored snapshot whatever its age, or `unknown`.
- The free endpoint carries no per-benchmark scores (such as GPQA or HLE). Those fields stay empty, and Kairo does not invent them.

## Where it is stored and how it is protected

- File: `~/.harness/secrets/artificial-analysis.key` inside the Kairo home configuration directory, never inside a repository or the working directory.
- On POSIX systems the file mode is `0600` and the `secrets` directory is `0700`. Writes are atomic: a private temporary file in the same directory, then a rename. A failed write leaves the previous key intact and no temporary file behind.
- Kairo refuses to read, write or remove, and explains the fix, when the location breaks any of these rules (POSIX):
  - Links: the user home directory the Kairo home lives in, its `.harness` directory, the `secrets` directory and the key file must be real, not symbolic links. A symbolic link is accepted only above the Kairo home and only when root owns it, such as `/var` or `/tmp` on macOS. A link owned by anyone else, anywhere on the path, is refused because that user or another account could have planted it.
  - Ancestors: every directory from the key file up to the filesystem root (after resolving the root-owned links above) must be a real directory owned by you or by root and not writable by group or others. The refusal names the offending directory and says to run `chmod go-w` on it. The one exception is a sticky directory owned by root, such as `/tmp` on Linux: it is accepted as an ancestor above the Kairo home, never as the Kairo home or the `secrets` directory.
  - Accepted as usual: a private home under the standard temporary location on Linux (`/tmp` with the sticky bit, root owned) and on macOS (`/var/folders/.../T`, reached through root-owned links), and the ordinary home directories of both systems (`/home/<user>`, `/Users/<user>`) when they are not group or other writable.
  - The key file is opened without following links and checked on the open descriptor (regular file, owner, mode `0600`) before it is read from that same descriptor. Removal and the directory used by the atomic write follow the same discipline, and a file or directory swapped between the check and the open is refused. Node has no `openat`, so ancestors are checked by path; the ancestor rule closes that gap because only you or root could swap one.
  - File and directory: the file is not a regular file, either is owned by another user, or the file or `secrets` directory grants any group or other permission (fix with `chmod 600` on the file or `chmod 700` on the directory).
  - Repositories: the location is inside a git work tree or a bare repository. A bare repository is recognized by its `HEAD`, `objects` and `refs` entries, at the Kairo home or any ancestor.
- The key is never written to logs, traces, diagnostics, doctor output, reports, error messages or backups. Backups copy only managed configuration files; the key file is not one of them. `kairo uninstall` does not remove the key file. When one is stored, uninstall prints one line naming the file (path only) and how to delete it by hand, because `aa-key` may no longer be available afterwards. Before uninstalling you can run `kairo aa-key remove`.
- A `0600` file is not encryption. It is not equivalent to storing the key in the operating system keychain. Anyone who can read your account files can read the key.
- Windows: mode bits and ownership are not enforced there. Kairo still checks for symbolic links, non-regular files and git repositories.

## Resolution order

One function resolves the key for every consumer:

1. `ARTIFICIAL_ANALYSIS_API_KEY`, when it holds a well-formed key (8 to 256 printable characters, no spaces).
2. The stored key file.
3. None.

A blank or malformed environment value does not shadow a stored key; `status` says it was ignored.

## Degraded mode (no key)

Kairo does not invent rankings or current data. Without a usable key:

- The model reader returns the last cached snapshot marked `cached` with its real age, or `unknown` with no models when no valid snapshot exists. The reason is stated: no key configured, with the command to add one.
- No request is made to AA.
- `doctor` shows one informational line (key set or not, and its source). It never changes the doctor result and makes no network call.
- Setup states whether a key is set and names the command to add one. This line appears in both the plain `kairo setup` preview and the explicit-adapter setup. Interactive setup with explicit prompts may offer to add and check one, and you can skip it. Non-interactive setup and `--yes` never prompt, never read a key and never use the network.
- Plain `kairo setup` on a terminal (the guided four-step flow) offers the key in its Configure step. The typed key is kept in memory and stored only after the apply succeeded; cancelling, a refused confirmation or a failed apply discards it. `kairo aa-key set` adds one at any time.
- `kairo team show` labels its Master Orchestrator suggestion: with cached evaluation data it says the suggestion is based on cached data and gives its age; with no data it says evaluation data is unavailable and names `kairo aa-key set`. A live suggestion is unchanged.
