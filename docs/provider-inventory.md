# Provider inventory

Run `kairo team providers [--json] [--cwd PATH]` for a read-only inventory of
Codex, Claude, Cursor, and OpenCode Go. No model is run and no login is started.
Text output has one line per provider; JSON returns `{ "providers": [...] }`.

Each row includes `providerId`, `configured`, `installed`, `authenticated`, `models` (catalog
IDs or `"unknown"`), `remainingPercent` (number or `"unknown"`), and `available`.
A row also carries `modelEvidence` when at least one catalog model has a cached
evidence state: a list of `{ "modelId", "evidence" }` where `evidence` is `allowed`,
`denied`, `probe_timeout` or `never_tested` (a probe timeout is neither a denial nor
"never tested"). The field is additive and absent when no model carries evidence;
`models` keeps its routing meaning. Text output appends the same data as
`evidence=MODEL:STATE,MODEL:STATE` after `available=` and `reason=`.
Unavailable providers include a short `reason`: `not_configured`, `not_installed`,
`not_authenticated`, `no_quota_data`, `quota_exhausted`, or `catalog_unknown`,
with configuration, installation and authentication checked first, then quota, then catalog.
Availability requires installed CLI, authenticated session, available quota,
and a known model catalog; catalog presence alone is not proof of entitlement.

Codex lists its real catalog through `codex app-server`'s `model/list` RPC.
Claude retains its existing documented catalog and cached entitlement reader.
Cursor's pool-level evidence is not a model catalog; OpenCode Go has no catalog
reader here. Both therefore report unknown catalogs. Quota uses existing recent
usage caches only; missing or stale quota remains unknown. `--cwd` selects the
working directory for Codex catalog discovery, without writing project state.

## Team providers

Only providers in the profile field `teamProviders` can hold team roles. It
defaults to `["claude", "codex"]`; a profile without the field behaves exactly
as before. Valid ids are `cursor`, `codex`, `claude`, `opencode`, `pi` and
`opencode-go`; an unknown id, an empty list or a non-array value is rejected
with the allowed ids. A provider outside the list shows `configured: false`
and `available: false` with reason `not_configured`.

Change the list with `kairo team providers --enable ID` or
`kairo team providers --disable ID`; both write the global profile
(`~/.harness/profile.json`) and keep its other fields. The project profile
(`.harness/kairo.json`) may also set `teamProviders` and overrides the global one.

A change to `teamProviders`, or a configured provider losing its install or login
(`not_installed`, `not_authenticated`), re-forms the approved team automatically;
see [team-reform.md](team-reform.md). A provider whose model catalog is empty or
unreadable (`catalog_unknown` in this inventory) does not re-form the team: the
refresh holds the approved team unchanged and reports `catalog_unavailable`
(`catalog_empty` or `catalog_read_failed`) with `wouldReform`. Only the explicit
`kairo team rebuild` and your approval change the team then. A role change with
healthy catalogs also re-forms as before.
