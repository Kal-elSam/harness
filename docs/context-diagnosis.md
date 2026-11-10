# Context diagnosis

`kairo doctor` ends its report with a light, static context diagnosis. `kairo doctor --json` carries the same data under the single key `contextDiagnosis`.

It is informational. It never changes the doctor exit code, the `ok` flag or any existing check.

## What it is

A static estimate from files on disk. It does not know the real processed tokens and it does not know the tools actually loaded. It prints bytes only, never token figures. A token figure would need a valid measurement source; none is read.

## What it reads

- Instruction files a host could load: the global instruction file of each host Kairo has an adapter for (for example `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`), plus `AGENTS.md` and `CLAUDE.md` in the workspace root.
- `@path` imports (`.md`, `.mdc`, `.txt`) found in a `CLAUDE.md`, followed one level deep only. Import paths that look like credentials (`.ssh`, `.aws`, `.env`, names containing token, secret, credential, key) are not followed.
- MCP server names and scope only, from `~/.claude.json` (user, and local for the current workspace), `<workspace>/.mcp.json` (project), `~/.cursor/mcp.json` and `~/.codex/config.toml` (user). Each file is parsed in memory, but only the server names are kept. Env, headers, args, URLs and commands are not copied, returned or printed.

## What it reports

- Each instruction file with its byte size.
- Duplications: identical blocks (paragraphs, compared after lowercasing and collapsing whitespace) of at least 200 bytes that appear in more than one file, with the files involved and the duplicated bytes.
- MCP servers by name and scope.
- Files that are absent, unreadable or malformed, listed as such. A problem with one file never stops the diagnosis.
- Recommendations derived from the findings (large file, duplication, many MCP servers, broken imports).

## What it skips, and why

- Every file is resolved with `realpath` before it is opened, and the checks apply to the resolved path, not to how the path is spelled. An instruction file or import is read only when it resolves to a regular file inside the workspace root or inside a host configuration directory Kairo already reads (`~/.claude`, `~/.codex`, `~/.cursor`, and the other adapter directories). MCP configuration files must resolve inside the home directory or the workspace.
- A resolved path under a credential location (`.ssh`, `.aws`, `.gnupg`, `.config/gh`, `.netrc`, `.npmrc`, key, token, secret, credential and `.env` files) is skipped, not opened by the diagnosis. A broken link or a path that cannot be resolved is skipped too. These checks reduce exposure; they are not an isolation guarantee (see Known limits).
- Skipped files are listed under "Absent or unreadable" as `skipped: <reason>`. The reason never includes the resolved target.
- The TOML file `~/.codex/config.toml` is scanned with string and comment state, so text inside a string value or a comment is not read as a server table. Only the server name of `[mcp_servers.NAME...]` tables is taken; sub-tables such as `mcp_servers.NAME.env` give `NAME` only. If the scan cannot be done with confidence (unterminated string, unsupported layout such as an inline `mcp_servers` table), the file is reported as unreadable and no server is listed from it.

## What it never does

It starts no process, opens no network connection, calls no model, starts no gateway or indexer and writes no file. It does not target credential stores or token files; see Known limits for what the path checks do not cover.

## Caps

| Cap | Value |
| --- | --- |
| Instruction files read (imports included) | 20 |
| Size of one instruction file | 256 KiB; larger files are listed with their size and not read |
| MCP configuration files inspected | 4 fixed locations (`~/.claude.json`, `<workspace>/.mcp.json`, `~/.cursor/mcp.json`, `~/.codex/config.toml`); the cap constant `maxMcpFiles` is 6, so it does not limit today's four |
| Size of one MCP configuration file | 2 MiB; larger files are reported as too large |
| Smallest duplicated block | 200 bytes |
| Large file recommendation | above 20 KiB |
| Many MCP servers recommendation | 5 or more |

The caps are exported as `CONTEXT_DIAGNOSIS_CAPS` in `src/global/context-diagnosis.js`.

## Known limits

These describe the current behavior of `src/global/context-diagnosis.js`. They do not claim absolute isolation.

- Linked configuration outside the allowed roots is omitted. A file is read only when its resolved path lies inside an allowed root: for instruction files and imports, the workspace or a host configuration directory; for MCP configuration files, the home directory or the workspace. A symlink, or a linked configuration directory, that resolves outside those roots is skipped and listed as `skipped: resolves outside the workspace and the host configuration directories`. For example, a `~/.claude/CLAUDE.md` linked into a dotfiles repository outside `~/.claude` is not diagnosed. This is a known limitation: such content is missing from the totals and from the duplication check.
- The `realpath` check and the file read are two separate operations. The code resolves the path, runs the root and credential checks, then stats and reads the resolved path in later calls. It does not hold an open file handle across them and does not refuse links at open time. If a component of the path is replaced between the check and the read, the read can follow the new target. This race is accepted as robustness debt, not closed.
- Credential checks are relative to the root that matched. The credential pattern is applied to the part of the resolved path below the matching root, not to the whole path. If the workspace itself lies under a sensitive directory (for example `~/.ssh/project`), files directly in the workspace are read, because the part below the workspace root (such as `AGENTS.md`) matches no credential pattern. MCP configuration files are checked against the home directory first, so a workspace under `~/.ssh` is skipped for those, but a workspace under a sensitive directory outside the home directory is not. Do not run `kairo doctor` from inside a credential directory, and do not read these checks as isolation.

See also [context-budget.md](context-budget.md), which measures Kairo's own static footprint, and [mcp-per-project.md](mcp-per-project.md), which uses this diagnosis to review MCP servers per project.
