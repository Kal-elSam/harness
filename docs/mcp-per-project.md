# MCP servers per project

How to load only the MCP servers a project needs, and how to check what your host has configured. Everything here is a manual step you decide to take. Kairo does not add, remove or edit MCP configuration for you, needs no gateway and starts no service.

Verified against: Claude Code 2.1.322 and codex-cli 0.167.0. Two kinds of statement appear below. Plain statements were checked with local help output or repository source on the machine that wrote this guide. Statements labelled **Official documentation** are taken from the URL given and were **not executed on this machine**.

## Why bother

Each enabled MCP server can add tool definitions to the session. In one measured sample (see [Measurements](#measurements)) the session with MCP servers cost 16,796 more prompt tokens than the same session without them. Fewer servers for a project is a cheap first lever. It is a sample, not a promised saving.

## Claude Code

### Where servers live (scopes)

`claude mcp add` takes `-s, --scope <scope>` with `local`, `user` or `project` (default `local`).

| Scope | Where it is stored | Who sees it |
| --- | --- | --- |
| `local` | Your user file `~/.claude.json`, under the current project path | You, in this project only |
| `user` | `~/.claude.json`, top-level `mcpServers` | You, in every project |
| `project` | `<repository>/.mcp.json` | Everyone who clones the repository |

Locations come from `src/global/context-diagnosis.js` (lines 197-200 and 237-241), which is what `kairo doctor` reads. The help text itself only names the scope words.

### Add a server for one project only

Run inside the project:

```bash
# only you, only this project (default scope)
claude mcp add --scope local <name> -- <command> [args...]

# shared with the team through .mcp.json
claude mcp add --scope project <name> -- <command> [args...]

# HTTP server
claude mcp add --transport http <name> <url>
```

`claude mcp add-json <name> <json>` takes the same `--scope` option. In an interactive session, a `.mcp.json` server must be approved before it connects: `claude mcp list` shows unapproved ones as "Pending approval", and `claude mcp reset-project-choices` clears the approved and rejected choices for the current project.

### Keep a global server out of one project

- One session, when no enterprise managed MCP file is deployed: `claude --strict-mcp-config --mcp-config <file-or-json>` uses only the servers in `--mcp-config` and ignores all other MCP configuration. With `--strict-mcp-config` and no `--mcp-config` the session has no MCP servers. This is how the M16 ablation was run. Flags checked with `claude --help`. **Official documentation** (https://code.claude.com/docs/en/managed-mcp, not executed here): when an enterprise `managed-mcp.json` is deployed, starting Claude Code with the strict MCP config flag exits at startup, with or without `--mcp-config`, and no user flag bypasses it. Both examples above apply only when no such file is deployed.
- Permanently, per project. **Official documentation** (https://code.claude.com/docs/en/mcp and https://code.claude.com/docs/en/settings-reference, not executed here):
  - Toggling a server in the `/mcp` panel inside a session persists a per-project `disabledMcpServers` entry in the user file.
  - Servers from the project `.mcp.json` are approved or rejected with the settings keys `enabledMcpjsonServers` and `disabledMcpjsonServers` (lists of server names), or all approved with `enableAllProjectMcpServers` set to `true`:

```json
{
  "enabledMcpjsonServers": ["<server-name>"],
  "disabledMcpjsonServers": ["<other-server-name>"]
}
```

```json
{
  "enableAllProjectMcpServers": true
}
```

- Reliable alternative: keep a server at `local` or `project` scope instead of `user`, so it loads only where you added it. To move one, `claude mcp remove <name> --scope user`, then add it again at a narrower scope.

### Check what is configured

```bash
claude mcp list          # configured servers, health-checked
claude mcp get <name>    # details of one server
```

Both can connect to servers while checking. `get` prints details of the server configuration, which may include environment values or headers: do not paste its output into issues or chats without reviewing it.

## Codex

### Where servers live

Codex servers are `[mcp_servers.<name>]` tables in `~/.codex/config.toml`, a user-level file (`src/global/mcp/client-config.js`, header comment, and `src/global/context-diagnosis.js` line 200).

```bash
codex mcp list [--json]
codex mcp get <name> [--json]
codex mcp add <name> -- <command> [args...]      # stdio server
codex mcp add <name> --url <url>                 # streamable HTTP server
codex mcp remove <name>
```

`codex mcp add` has no scope option in its local help. **Official documentation** (https://developers.openai.com/codex/cli/reference, not executed here): it writes to `config.toml` under the Codex home directory (the `CODEX_HOME` variable, by default the `.codex` directory in the home directory), not to a project file.

### Per-project selection

- Project file. **Official documentation** (https://developers.openai.com/codex/mcp, not executed here): a `.codex/config.toml` file in the project accepts `mcp_servers` tables, and it loads only for trusted projects.

```toml
# <project>/.codex/config.toml
[mcp_servers.<server-name>]
command = "<command>"
args = ["<arg>"]
```

- Turn off a globally configured server. **Official documentation** (https://developers.openai.com/codex/mcp and https://developers.openai.com/codex/config-advanced, not executed here): in a trusted project config, set `enabled` to `false` in that server's table; for one run, pass the config override flag.

```toml
# <project>/.codex/config.toml
[mcp_servers.<server-name>]
enabled = false
```

```bash
codex -c mcp_servers.<server-name>.enabled=false
```

  The `-c, --config <key=value>` flag, with a dotted path and a TOML-parsed value, is confirmed by local `codex --help`. That the `enabled` key works is from the documentation only.
- Also confirmed by local help, not per-project: `-p, --profile <name>` layers `$CODEX_HOME/<name>.config.toml` on top of the base user config. `-C, --cd <DIR>` sets the working directory.

## Which servers to enable

Enable a server because the project needs what it does, not because it is installed.

| Server | Kind | Worth enabling when | Skip it when |
| --- | --- | --- | --- |
| Engram | MCP server (persistent memory) | You work on the project across sessions and want decisions and fixes to survive them | One-off or throwaway work, or a project with no ongoing history |
| CodeGraph | MCP server (code index) | The codebase is large enough that structural questions (callers, call flow, blast radius) cost many file reads | Small repositories, or mostly docs and config |
| Context7 | MCP server (current library docs) | The project uses fast-moving libraries, frameworks or APIs where your model's training data may be stale | Work on internal code only, or on stable and well-known APIs |
| Graphify | **CLI, not an MCP server here** | You want an architecture graph under `graphify-out/` that you build yourself with the `graphify` command | You do not need a graph; there is nothing to enable in the MCP config |

Graphify note: this repository treats Graphify as an external CLI you run yourself (`docs/integrations.md`, "Engram/Graphify integration"; `repo-template/AGENTS.md` uses `graphify update .`). Kairo's own MCP server can answer graph queries (`kairo_graph_query` in [mcp.md](mcp.md)), but that is Kairo's server, not a Graphify one. The commands that install or start Engram, CodeGraph and Context7 are not covered here; follow each tool's own documentation.

## Security

- A `project`-scope `.mcp.json` is a file in the repository. Everyone who clones it receives and may be asked to approve it. Never put a key, token, password or private URL in it.
- Put secrets in your user-level configuration or in the environment, not in committed files. Prefer environment variable references where the host supports them. Codex: `codex mcp add <name> --url <url> --bearer-token-env-var <ENV_VAR>` reads a bearer token from the named environment variable instead of storing it (help-verified). Claude Code: `claude mcp add -e KEY=value` and `--header` store the value you type, in the file of the chosen scope. **Official documentation** (https://code.claude.com/docs/en/mcp, not executed here): the project MCP file supports `${VAR}` and `${VAR:-default}`, expanded in `command`, `args`, `env`, `url` and `headers`, so a committed file can hold a reference instead of a value:

```json
{
  "mcpServers": {
    "<server-name>": {
      "type": "http",
      "url": "<url>",
      "headers": { "Authorization": "Bearer ${<ENV_VAR>}" }
    }
  }
}
```
- Check before you commit: look at `.mcp.json` and `git diff` for anything that is not a placeholder such as `<your-token>`.
- `kairo doctor` reads server names and scope only. It never copies, returns or prints env, headers, args, URLs or commands, and it skips credential locations on a best-effort basis. See [context-diagnosis.md](context-diagnosis.md), including its [known limits](context-diagnosis.md#known-limits): the check is best effort, not isolation.

## Diagnosis with `kairo doctor`

`kairo doctor` ends with a context diagnosis section. `kairo doctor --json` carries the same data under the key `contextDiagnosis`.

| What you see | Meaning | What to do |
| --- | --- | --- |
| "MCP servers configured (name and scope only)" with `user`, `local`, `project` | Servers Kairo found in `~/.claude.json`, `<workspace>/.mcp.json`, `~/.cursor/mcp.json` and `~/.codex/config.toml` | Compare against what this project needs; move or remove the rest |
| Recommendation "N MCP servers are configured..." (appears at 5 or more) | The count crossed the threshold | Review the list above; disable servers the project does not use |
| "Absent or unreadable" entries | A config file was malformed, too large, skipped or missing | Fix it so the diagnosis and the host agree |

The diagnosis is static. It reads files on disk and does not know which tools the host actually loaded or how many tokens they cost. `claude mcp list` and `codex mcp list` list configured servers. The `/mcp` command inside a session shows the active ones (**Official documentation**, https://code.claude.com/docs/en/mcp, not executed here).

## Measurements

These are single samples from one machine and one configuration (Claude Code with `claude-sonnet-5-5`, one run per state, first request of a session that answered a one-line prompt). They are not guaranteed savings and not exact context occupancy. Source: M31 to M33 and L19 to L21 in the MVP feature document kept on the `feat/router-provider-authority` branch (decision M32 and log entries L19 to L21).

| What was measured | Figure | Notes |
| --- | --- | --- |
| Prompt tokens, all 19 configured MCP servers (9 connected) | 104,200 | State A, MCP enabled |
| Prompt tokens, same run plus `--strict-mcp-config` (0 servers, 0 MCP tools) | 87,404 | State M, MCP disabled |
| Difference A minus M | 16,796 | 16.1 percent of A; 472 MCP tools, 19 MCP commands and server instructions together. Per-server cost was not measured |
| Router plugin enabled vs disabled | 481 | A minus B; unrelated to MCP |
| Instruction file with two duplicated blocks vs without | 22,242 | 100,099 vs 77,857 prompt tokens, separate pair, different working directory; the feature document records contamination and no exact attribution is claimed |

Do not add these figures together: they come from different comparisons and are not comparable with each other (the third pair ran in another directory with other agents). Limits stated in the feature document: one sample per state; not statistically reproducible; the 87,404 tokens that remain without MCP were not split by source; "about 35 tokens per MCP tool" is an inference from a ratio, not an observation; the first-request token count is tokens processed, not a measured window occupancy; the instruction-file pair is contaminated and no exact attribution is claimed.
