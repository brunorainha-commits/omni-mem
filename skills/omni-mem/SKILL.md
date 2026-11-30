---
name: omni-mem
description: Inspect, search, pin, prune, backfill, or diagnose Omni-Mem cross-agent persistent memory across Antigravity, Claude Code, and OpenAI Codex. Use when the user asks about remembered context, cross-agent handoffs, memory stats, deleting wrong memories, syncing AGENTS.md, or troubleshooting memory hooks.
---

# Omni-Mem Operations

Omni-Mem stores all cross-agent memories in `~/.omni-mem/memory.db` (SQLite WAL + FTS5 + BM25 + Ebbinghaus decay) with zero external services, zero background daemons, and automatic secret redaction.

## When to use MCP tools vs CLI

- **Inside a coding session** (search, save, timeline, forget, stats, audit, GC, dashboard report, AGENTS.md sync): use the `omni-mem` MCP tools (`mem_search`, `mem_save`, `mem_timeline`, `mem_forget`, `mem_stats`, `mem_audit`, `mem_gc`, `mem_report`, `mem_sync_agents_md`).
- **Diagnostics, backfill, audit, dashboard, or maintenance**: run the CLI directly:

```bash
# Full health check across Antigravity, Claude Code, and Codex
node --no-warnings ~/.gemini/config/plugins/omni-mem/src/cli.mjs doctor

# Audit DB/WAL size, cap utilization per project, noise candidates, and last Auto-GC
node --no-warnings ~/.gemini/config/plugins/omni-mem/src/cli.mjs audit

# Run immediate garbage collection (noise scrub + hard caps + TTL purge + FTS5 optimize + WAL truncate + vacuum)
node --no-warnings ~/.gemini/config/plugins/omni-mem/src/cli.mjs gc

# Generate and open on-demand interactive HTML dashboard (~/.omni-mem/dashboard.html, zero daemon)
node --no-warnings ~/.gemini/config/plugins/omni-mem/src/cli.mjs report --open

# Restore an archived memory by numeric ID
node --no-warnings ~/.gemini/config/plugins/omni-mem/src/cli.mjs restore 1 25

# Optional: run LLM distiller on demand (requires distiller.enabled=true in ~/.omni-mem/config.json)
node --no-warnings ~/.gemini/config/plugins/omni-mem/src/cli.mjs distill --force

# Preview exact SessionStart injection (with Git branch, open loops & file drift) for current workspace
node --no-warnings ~/.gemini/config/plugins/omni-mem/src/cli.mjs preview

# Backfill existing Antigravity + Claude Code + Codex session transcripts
node --no-warnings ~/.gemini/config/plugins/omni-mem/src/cli.mjs ingest-history 30
```

## Configuration

Optional settings live in `~/.omni-mem/config.json`:
- `sessionStartMaxChars` (default `3400`), `jitRecallMaxChars` (default `1400`), `jitMinScore` (default `0.42`)
- `maxCorePerProject` (default `80`), `maxSessionsPerProject` (default `12`), `maxTodosPerProject` (default `8`)
- `sessionTtlDays` (`14`), `todoTtlDays` (`7`), `unaccessedTtlDays` (`45`), `purgeAfterDays` (`60`)
- `distiller`: optional detached LLM synthesizer (`enabled: false` by default; supports Ollama/OpenAI-compatible & Anthropic-compatible endpoints)
- `autoSyncAgentsMd` (default `false`)
