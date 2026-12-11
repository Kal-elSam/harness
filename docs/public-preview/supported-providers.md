# Supported providers

The Public Preview supports two providers: Claude Code and Codex. Everything else is disabled.

| Provider | Host | Preview status | Bridge |
| --- | --- | --- | --- |
| Claude Code | `claude` CLI, Claude subscription | Supported | `kairo-claude`, authorized only for the contained transport |
| Codex | `codex` CLI, Codex subscription | Supported. Tested with codex-cli 0.175.0 | `kairo-codex` |
| OpenCode, OpenCode Go, OpenCode Zen, Cursor, Gemini | - | Disabled (see below) | `kairo-opencode`, `kairo-opencode-go`, `kairo-opencode-zen`, `kairo-cursor`, `kairo-gemini` are refused |

Kairo uses the subscriptions you already have. It does not install the CLIs, create accounts or add credentials. Check what Kairo sees with:

```bash
kairo team providers
kairo team preflight
kairo team verify-access --refresh
```

`kairo team providers` lists installation, authentication and whether each provider is configured for team roles (the default team providers are `claude` and `codex`). `kairo team preflight` shows quota, model access and catalog evidence for both. Every observation carries its source, time and validity; unknown or expired evidence is never treated as available. `--refresh` probes Claude and Codex. For Claude, `verify-access --refresh` makes one model call per catalog model and counts against your plan.

## How routing picks a model

Routing is dynamic and by role. No role is bound to a fixed model.

1. The approved project team seats each role (for example Builder and Reviewer) with a provider, model and effort. A model is eligible for a role only with verified access and evidence that it qualifies for that role.
2. When work is delegated, the router asks the core for the route of that role: `kairo team route --role Builder`. The answer is a cached route constrained to the host in use. It does not probe providers.
3. The route takes current quota into account. Quota counts only when the evidence is fresh. Policy can move a launch to a cheaper model (reassignment code `pacing_downgrade`), to the other provider after a limit (`provider_handover_exhausted`), or to another eligible model (`availability_fallback`, `quota_reroute`).
4. Independence is part of the route. A Reviewer is seated on a different provider than every Builder. With per-task admission on, a provider that wrote for the task is excluded from reviewing it (`independent_review`).
5. Effort must be one the model lists. Otherwise the launch is refused before anything starts (`effort_unsupported`).

See what Kairo decided and what actually ran:

```bash
kairo team routes             # current cached route of every approved role
kairo team pacing             # quota, local resets
kairo team launches           # recommended -> requested -> reported model per launch
kairo team consumption        # recorded consumption (run `consumption collect` first)
```

`recommended` is a plan, not the executed model. `reported` is declared by the launched process. The served model is not attested for host subagents or for Codex, so it reads `unknown`.

Refresh stale inputs with `kairo team route --refresh`. This may probe providers.

## What "disabled" means

For OpenCode, OpenCode Go, OpenCode Zen, Cursor and Gemini, the Preview gives no launch authorization:

- A launch from their bridge agents is denied by the guard.
- `kairo team check-agent` and `kairo team grant-agent` refuse them with: `<name> is disabled: only kairo-codex (and kairo-claude for the contained transport) are authorized bridges. Nothing was launched.`
- The adapters and registry entries stay in the package. Nothing is deleted. They are frozen and not supported in the Preview.
- An uncontained `kairo-claude` transport (a routed Claude model with no Agent-tool alias) is disabled too. The launch is denied with a reason.

The two supported bridges, `kairo-codex` and `kairo-claude`, are denied (`handover_unavailable`) while the project's admission contract is inactive. The activation command is `kairo team admission activate --hook-protocol kairo.launch-directive/v1`. Activation is your decision: the Preview does not activate it.

Automated delivery (`git push`, `gh pr create` and the other delivery operations) is denied to delegated agents. Only the Deliverer role can deliver, and only while a human authorization record created with `kairo team delivery authorize` matches the repository.

## Next step

[Quickstart](quickstart.md) or [known limitations](known-limitations.md).
