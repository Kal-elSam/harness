# Kairo pane

The Kairo pane is a read-only panel in the Claude Code plugin `kairo-router`. It shows the state Kairo reported on your last prompt. It starts no analysis, makes no model call, and adds no process call of its own: drawing it reads stored state and the clock only.

## Toggle

- `/kairo-pane` opens the pane, or closes it when it is open.
- On a fullscreen surface the pane opens once per session by itself.
- If the surface cannot place a pane, the command answers `Kairo pane unavailable.`

## Rows

Rows appear top to bottom in this order.

| Row | Meaning |
| --- | --- |
| `Data: 6:00 am, 2h 5m old` | When the quota figures below were observed (local time) and how old they are. The age grows while you read, even with no new prompt. `- STALE snapshot` is added when the source says the figures are stale. `Data: No information` means the source gave no observation time. |
| `claude: 5h 80% remaining (resets Nov 11), week 60% remaining (resets Nov 17)` | One row per provider with quota data: share still available per window, and the reset day or time when known, or `(Reset time unavailable)` when the source gave none. |
| `<provider>: data unavailable` | A provider that matters to your plan, but reported no quota data. A provider with no data that nothing refers to is not listed. |
| `Master Orchestrator (...)` and the table | The approved team, one row per role: `Role \| Model (provider) \| Now`. Roles are grouped under their cell; roles without a cell appear under `Other`. |
| `Running:` | Delegations running now, one entry per running launch. An entry disappears when the launch ends. Past runs are not listed. `Running: none` when nothing runs. |
| `Verdicts: N pending (list: kairo team verdict --pending)` | Number of delegated results that still wait for a verdict. `Verdicts: 0 pending` when none. |

## Values in the team table

- `routed`: the role has a model and Kairo can use it. `routed (not independent)`: the route is not provider-independent from the work it reviews.
- `waiting until <date and time>`: the role waits for a known time.
- `waiting: <reason>`: the role waits and the source gave a reason, shown whole in the pane.
- `waiting: No information`: the role waits and the source gave neither a valid time nor a reason.
- `not assigned`: the row has no usable model and no usable provider. A model or a provider alone is shown alone.
- `stale`, `error`, `not_routed`, `admission_unavailable`, `manual_handoff`, `no_provider_available`: states Kairo reports for a role that cannot be routed now.
- `Plan not configured (check: kairo team onboarding --json)`: `kairo team routes` answered with status `none` and no rows, so no team or plan is configured for this project. The command reads the team state (`no_team`, `default_team`, `suggested` or `stale`) without changing anything; `default_team` means Kairo's official default team has at least one seat but is not approved, so the pane still shows no plan. It appears in the pane only, never in the prompt.
- `No eligible routes`: a last row under the table when every role in the plan is not routed (waiting, blocked, stale, error and the like). Each role above it keeps the reason Kairo gave. The table sent to the model does not carry this row.
- `Routing information unavailable`: `kairo team routes` failed, timed out, printed something that is not valid, or answered in a way that is neither a plan nor "no team". The pane states no cause and prints no command. A directory that is not a Git repository ends here too: `kairo team routes` exits with an error there, which looks the same as any failure. Before the first prompt of a session the pane also shows this row, because nothing has been read yet.
- `Quota: unavailable`, `Verdicts: unavailable`: that source did not answer on the last prompt.

The Pacing line sent to the model uses the same words: `No writer selected` when Kairo names no next writer, and `(Reset time unavailable)` for a window with no reset time. A provider with no data is listed as `No quota data`, never as exhausted; only a reason Kairo confirmed, shown in the table, says a provider is exhausted.

## Where the data comes from

On each prompt the plugin reads Kairo once for each source, each with a two second limit:

| Row | Source |
| --- | --- |
| Quota and `Data:` | `kairo team pacing --json --no-wait` |
| Team table | `kairo team routes --json` |
| Verdicts | `kairo team verdict --pending --json` |
| `Running:` | The plugin's own launch hooks (no command) |

All commands use `--cwd` with the session directory. The pane shows what these answered at your last prompt; between prompts only the age in `Data:` changes. A source that fails shows its `unavailable` row and never blocks the prompt.

To see every pending verdict, run `kairo team verdict --pending` (add `--json` for scripts).

## When Kairo is missing, disabled or has no data

The pane keeps working: every source that fails shows its `unavailable` row, and the prompt goes through unchanged. A project without an approved team shows `Plan not configured`; the first prompt of the session then carries Kairo's onboarding question (for a project without a strategy but with a seated official default team it only informs that the team is not yet approved, and the prompt is not interrupted). A failing routes command shows `Routing information unavailable`.

## What the pane does not know

- Whether an active admission contract exists. The pane and the prompt do not read it; only a delegated launch does. A team without an active contract looks the same as any other team.
- Anything older than your last prompt, or what happened outside this session.
- Quota Kairo has not observed: a missing figure is shown as `data unavailable` or `No information`, not guessed.
- Provider execution proof. A `routed` row says what Kairo assigned, not that the provider ran it.
- Usage billed outside the providers Kairo reads.

Long rows (a wait reason is cut at 160 characters) wrap inside the pane; the width belongs to the host.
