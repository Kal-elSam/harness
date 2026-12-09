---
title: Models overview
url: https://platform.claude.com/docs/en/models/overview
description: Claude is a family of state-of-the-art large language models developed by Anthropic. This guide introduces the available models and compares their performance.
---

# Models overview

Trimmed from the live page read on 2026-11-26 (official-team-readiness, live-data corrections): the two tables keep their live
layout (feature rows with linked labels, a "Default effort" row and no "Effort levels" row; an "All models" table without ids).
Rows the adapter does not read are cut.

## Latest models

| Feature | Claude Fable 5.2 | Claude Opus 5.5 | Claude Sonnet 5.5 | Claude Haiku 5.5 |
| :---- | :---- | :---- | :---- | :---- |
| Description | For demanding reasoning and long-horizon agentic work | For long-running agentic coding and knowledge work | The best combination of speed and intelligence | For high-volume, latency-sensitive tasks such as classification, extraction, and routing |
| Model page | [Claude Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/overview) | [Claude Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/overview) | [Claude Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/overview) | [Claude Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/overview) |
| [Pricing](https://platform.claude.com/docs/en/about-claude/pricing) | $8 / input MTok, $40 / output MTok | $4 / input MTok, $20 / output MTok | $2 / input MTok, $10 / output MTok | From $0.10 / input MTok, From $0.50 / output MTok |
| Claude API ID | `claude-fable-5-2` | `claude-opus-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` |
| [Thinking](https://platform.claude.com/docs/en/build-with-claude/thinking) | Adaptive (always on) | Adaptive (always on) | Adaptive | Adaptive |
| [Default effort](https://platform.claude.com/docs/en/build-with-claude/effort) | `high` | `medium` | `high` | `medium` |
| [Context window](https://platform.claude.com/docs/en/build-with-claude/context-windows) | 1M tokens | 1M tokens | 1M tokens | 1M tokens |
| Max output | 128K tokens | 128K tokens | 128K tokens | 128K tokens |
| [Retirement](https://platform.claude.com/docs/en/about-claude/model-deprecations) | Not sooner than November 9, 2027 | Not sooner than September 22, 2027 | Not sooner than September 28, 2027 | Not sooner than October 7, 2027 |
| Claude API alias | `claude-fable-5-2` | `claude-opus-5-5` | `claude-sonnet-5-5` | `claude-haiku-5-5` |
| [Amazon Bedrock ID](https://platform.claude.com/docs/en/build-with-claude/claude-in-amazon-bedrock) | `global.anthropic.claude-fable-5-2` | `anthropic.claude-opus-5-5` | `anthropic.claude-sonnet-5-5` | `anthropic.claude-haiku-5-5` |

* **Default effort:** The effort parameter’s default on the Claude API. Set effort explicitly to use a different level.

## All models

| Model | Capabilities: Context window | Capabilities: Max output | Base tokens: Input | Base tokens: Output |
| :---- | :---- | :---- | :---- | :---- |
| [Claude Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/overview) | 1M tokens | 128K tokens | $8 / MTok | $40 / MTok |
| [Claude Mythos 5.2](https://platform.claude.com/docs/en/models/mythos-5-2/overview) ([limited availability](https://support.claude.com/en/articles/14604842)) | 1M tokens | 128K tokens | $8 / MTok | $40 / MTok |
| [Claude Opus 5](https://platform.claude.com/docs/en/models/opus-5/overview) | 1M tokens | 128K tokens | $5 / MTok | $25 / MTok |
| [Claude Sonnet 5](https://platform.claude.com/docs/en/models/sonnet-5/overview) | 1M tokens | 128K tokens | $2 / MTok | $10 / MTok |
| [Claude Haiku 4.5](https://platform.claude.com/docs/en/models/haiku-4-5/overview) | 200K tokens | 64K tokens | $1 / MTok | $5 / MTok |
