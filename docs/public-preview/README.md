# Kairo Runtime Public Preview

Status: Public Preview, not yet published. Package: `@kal-elsam/kairo-runtime` 0.37.0-beta.1.

The Preview lets you delegate coding work from a Claude Code session to Builder and Reviewer roles that run on Claude Code or Codex, using the subscriptions you already have. A central Orchestrator launches every agent. Kairo routes each role to a provider and model dynamically, from the approved project team, quota and model access. The Builder and the Reviewer are independent: the Reviewer runs on a different provider than the Builder. The Preview covers global install, onboarding of new and existing projects, recovery, rollback and uninstall, and basic resource accounting. Other providers are disabled. Automated delivery (push, pull request) is denied to delegated agents unless the Deliverer role holds a record that a human created. Bridge launches (`kairo-codex`, `kairo-claude`) are denied while the project's admission contract is inactive. Activating it is your decision; the Preview does not do it.

| Read | When |
| --- | --- |
| [Quickstart](quickstart.md) | Install, onboard a project, run a Builder and a Reviewer, roll back |
| [Supported providers](supported-providers.md) | What is supported, how routing picks a model, what "disabled" means |
| [Known limitations](known-limitations.md) | What you may observe and the workaround, including manual recovery |

Requirements: Node.js 22.19.0 or newer, Claude Code and Codex CLI signed in. Tested with codex-cli 0.175.0.
