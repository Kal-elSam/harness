# Use a personal OpenRouter key for benchmark evidence

Kairo can read OpenRouter Benchmarks to supplement model capability evidence.
This credential is optional, belongs to you, and is never used for inference.

## Configure and verify

Run these commands in your own terminal. Never put the key in a command argument.

```sh
kairo openrouter-key set                  # hidden terminal input, or pipe via stdin
kairo openrouter-key status [--json]      # key presence and cache-only snapshot health
kairo openrouter-key check [--json]       # one benchmark request; counts against limits
kairo openrouter-key remove               # remove the stored file, not the environment value
```

The key is stored at `~/.harness/secrets/openrouter.key` under the configured Kairo
home, beside the Artificial Analysis key. A well-formed `OPENROUTER_BENCHMARKS_API_KEY` takes
precedence. Blank or malformed environment values are ignored, as with Artificial
Analysis. Removing the file does not unset an environment variable.

Check sends one GET to `https://openrouter.ai/api/v1/benchmarks?max_results=1`.
It reports accepted, rejected (401/403), rate limited (429), unavailable, or
unexpected replies, including redirects. JSON output is available for status and
check. Status and removal never call the network.

Status reads the snapshot in cache-only mode and never writes. Text output includes
`Benchmark snapshot: <fresh|stale|absent>; age: <milliseconds|unknown>; rows: <count>`
and the last failed attempt's error class, when present. JSON adds `snapshot` with
`state`, `ageMs` (null when unknown), `rowCount`, and `lastError` (null when absent).

## Request budget and snapshots

| Rule | Behavior |
| --- | --- |
| Endpoint | One GET to `https://openrouter.ai/api/v1/benchmarks`, without a filter, per refresh. No inference or pagination calls. |
| Limits | 30 requests per minute per key; 500 per day per account. These are shared limits, not additional Kairo allowances. Explicit checks also count. |
| Freshness | A stored successful snapshot is reused for 24 hours. |
| Failed refresh | Keep the last good rows, mark them cached with an error class, and persist a 1-hour pause before another attempt. Without stored rows, return unknown. |
| Admission | Single flight per process and an exclusive lock beside the snapshot; re-read freshness under the lock. Stale locks can be reclaimed only after a serialized freshness recheck. |
| Timeout | 15 seconds for a refresh. |
| Preview/read-only | Read local cache only: no request, lock, directory creation, or snapshot write. |
| No key | No request or write. Stored rows may still be used as cached evidence; without a snapshot, no OpenRouter source is ingested. |

The snapshot is `~/.harness/openrouter-benchmarks.json`; its admission file is
`openrouter-benchmarks.json.lock` beside it. The configured Kairo home changes
the parent directory, as for `model-intelligence.json`.

## What is stored

The response's `data` rows are reduced to these scalar fields only:

```text
source, model_permaslug, display_name, intelligence_index, coding_index,
agentic_index, arena, category, elo, win_rate, benchmark_type, accuracy,
accuracy_stddev, total_tasks, last_run_timestamp
```

The snapshot also keeps local `fetchedAt` and `meta.as_of` / `meta.citation`.
If snapshot persistence fails, the reader returns `snapshot_write_failed` while
still returning fetched rows. The process retains successful freshness or the
failed-attempt pause in memory; another process cannot reuse an unwritten outcome.
Lock mutations use a short-lived `openrouter-benchmarks.json.lock.admission` file.
An abandoned admission file is automatically reclaimed after 30 seconds, followed
by one exclusive acquisition retry. Fresh admission files still block refresh,
including modification times less than five seconds ahead of the local clock.

After failure the snapshot may include local `lastAttemptAt` and an error class
(`rejected`, `rate_limited`, `unexpected`, or `unavailable`).
Unknown fields and nested arbitrary objects are never persisted.
Transport error messages and reflected response bodies are not retained.
Credential occurrences in retained scalar strings are redacted.

Evidence ingestion skips malformed rows and values outside their declared scales:
accuracy is 0–1; win rate, coding index, and agentic index are 0–100 (inclusive).
Exact and date-stripped model matches are combined per measurement. Exact matches
win duplicates; otherwise the newest run wins, with deterministic equal-date ties.

Uninstall preserves both provider key files and prints a separate kept-key notice
for each file present. It never prints either key value.

## Credential safeguards

The OpenRouter and Artificial Analysis commands share the same key-store internals:
private directories, ownership and ancestry checks, repository exclusion, no
symbolic links at the home/secrets/key location, no-follow descriptor validation,
atomic replacement, safe removal, bounded standard input, and hidden terminal
input with restoration. On POSIX the secrets directory is 0700 and key files
are 0600, owned by the current user. These permissions are not encryption;
Windows does not enforce POSIX mode/ownership semantics.

Keys go only to the fixed HTTPS host `openrouter.ai` in an
`Authorization: Bearer` header. Redirects are refused, never followed. No key,
authorization header, or arbitrary response body belongs in diagnostics, reports,
traces, snapshots, backups, or version control. The key command never creates a
backup of a credential.

Benchmark key handling reads only `OPENROUTER_BENCHMARKS_API_KEY` or the stored
benchmarks key file, never `OPENROUTER_API_KEY`. The consent-gated cloud inference
backend reads `OPENROUTER_API_KEY`, never the benchmarks variable or stored key.

## Attribution

Source: OpenRouter Benchmarks, openrouter.ai/rankings

Each retained row's `source` names its upstream source, such as
`artificial-analysis`, `design-arena`, or `openrouter`. The capability registry
keeps that upstream source in its existing provenance path as
`openrouter-benchmarks:<source>`; `meta.citation` and `meta.as_of` retain supplied
citation and date metadata. Do not present cached rows as live measurements.
