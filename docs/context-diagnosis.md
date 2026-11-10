# Context diagnosis

`kairo doctor` ends its report with a light, static context diagnosis. `kairo doctor --json` carries the same data under the single key `contextDiagnosis`.

It is informational. It never changes the doctor exit code, the `ok` flag or any existing check.

## What it is

A static estimate from files on disk. It does not know the real processed tokens and it does not know the tools actually loaded. It prints bytes only, never token figures. A token figure would need a valid measurement source; none is read.

## What it reads

- Instruction files a host could load: the global instruction file of each host Kairo has an adapter for (for example `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`), plus `AGENTS.md` and `CLAUDE.md` in the workspace root.
- `@path` imports (`.md`, `.mdc`, `.txt`) found in a `CLAUDE.md`, followed one level deep only. Paths that look like credentials (`.ssh`, `.aws`, `.env`, names containing token, secret, credential, key) are never followed.
- MCP server names and scope only, from `~/.claude.json` (user, and local for the current workspace), `<workspace>/.mcp.json` (project), `~/.cursor/mcp.json` and `~/.codex/config.toml` (user). Only the names of the servers are read from these files. Env, headers, args, URLs and commands are never copied, returned or printed.

## What it reports

- Each instruction file with its byte size.
- Duplications: identical blocks (paragraphs, compared after lowercasing and collapsing whitespace) of at least 200 bytes that appear in more than one file, with the files involved and the duplicated bytes.
- MCP servers by name and scope.
- Files that are absent, unreadable or malformed, listed as such. A problem with one file never stops the diagnosis.
- Recommendations derived from the findings (large file, duplication, many MCP servers, broken imports).

## What it skips, and why

- Every file is resolved with `realpath` before it is opened, and the checks apply to the resolved path, not to how the path is spelled. An instruction file or import is read only when it resolves to a regular file inside the workspace root or inside a host configuration directory Kairo already reads (`~/.claude`, `~/.codex`, `~/.cursor`, and the other adapter directories). MCP configuration files must resolve inside the home directory or the workspace.
- A resolved path under a credential location (`.ssh`, `.aws`, `.gnupg`, `.config/gh`, `.netrc`, `.npmrc`, key, token, secret, credential and `.env` files) is never opened. A broken link or a path that cannot be resolved is never opened either.
- Skipped files are listed under "Absent or unreadable" as `skipped: <reason>`. The reason never includes the resolved target.
- The TOML file `~/.codex/config.toml` is scanned with string and comment state, so text inside a string value or a comment is never read as a server table. Only the server name of `[mcp_servers.NAME...]` tables is taken; sub-tables such as `mcp_servers.NAME.env` give `NAME` only. If the scan cannot be done with confidence (unterminated string, unsupported layout such as an inline `mcp_servers` table), the file is reported as unreadable and no server is listed from it.

## What it never does

It starts no process, opens no network connection, calls no model, starts no gateway or indexer, writes no file and reads no credential store or token file.

## Caps

| Cap | Value |
| --- | --- |
| Instruction files read (imports included) | 20 |
| Size of one instruction file | 256 KiB; larger files are listed with their size and not read |
| MCP configuration files inspected | 4 fixed sources |
| Size of one MCP configuration file | 2 MiB; larger files are reported as too large |
| Smallest duplicated block | 200 bytes |
| Large file recommendation | above 20 KiB |
| Many MCP servers recommendation | 5 or more |

The caps are exported as `CONTEXT_DIAGNOSIS_CAPS` in `src/global/context-diagnosis.js`.

See also [context-budget.md](context-budget.md), which measures Kairo's own static footprint.
