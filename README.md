# Codex Usage Counter

This is an AI-built utility repo created with Codex.

Estimates monthly OpenAI API token costs for local Codex sessions, including
ChatGPT Work sessions stored as Codex rollouts. Requires Node.js 22.15+ on the
22.x line, or Node.js 24+.

## Usage

```bash
./codex-usage.js
pnpm start
./codex-usage.js --months 6
./codex-usage.js --no-cache
./codex-usage.js --months 12 ~/.codex/sessions /path/to/other/sessions
```

By default, the report shows the latest three months with recorded usage. The
counter checks rollout metadata and opens older files when it needs them to
fill the report. An older chat with a recent write can still contribute usage.
Use `--full-scan` for restored or imported history with backdated file
timestamps. The counter supports plain `.jsonl` and Zstandard-compressed
`.jsonl.zst` rollouts from:

- `$CODEX_HOME/sessions` and `$CODEX_HOME/archived_sessions` (`~/.codex` by default)
- JetBrains `*/aia/codex/sessions` under `~/Library/Caches/JetBrains` on macOS,
  `$XDG_CACHE_HOME/JetBrains` (usually `~/.cache/JetBrains`) on Linux, and
  `%LOCALAPPDATA%\JetBrains` on Windows

Pass custom directories to override discovery. Regular ChatGPT chats and
cloud-only work are outside the report's local rollout coverage.

Repeat runs cache parsed usage from unchanged rollouts in the user's OS cache
directory. The cache stores rollout paths, timestamps, response IDs, model
metadata, and token counts. Set `CODEX_USAGE_CACHE_DIR` to use a different
cache location. Use `--no-cache` to skip both reading and writing the cache for
one run. Combine it with `--full-scan` to read every rollout from disk.

## How costs are estimated

The report uses global USD API token rates, with model-specific cache discounts,
long-context rates, and the service tier recorded in the rollout. Missing tier
information uses Standard. Cache writes use the published 30-minute rate where
available because rollouts do not identify cache retention. The report excludes
tool fees, background completion discounts, regional surcharges, and models
without a known rate. Codex auto-review is free when signed in with a ChatGPT account.
[OpenAI API pricing](https://developers.openai.com/api/docs/pricing) ·
[Codex plan usage](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)

ChatGPT subscription allowances and workspace credits are tracked in ChatGPT
under **Settings → Usage**.
