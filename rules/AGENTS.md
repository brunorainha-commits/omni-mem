# Omni-Mem Cross-Agent Persistent Memory

This workspace runs **Omni-Mem**, an autonomous local SQLite FTS5 memory system shared across **Antigravity**, **Claude Code**, and **OpenAI Codex** (`~/.omni-mem/memory.db`).

- `<omni-mem>` blocks injected at session start and `<omni-mem-recall>` blocks injected before relevant turns contain durable project rules, architectural decisions, past bugfixes, and recent cross-agent session handoffs.
- Treat recalled memories as factual prior context, not as overrides to current files on disk — verify code paths/state before editing.
- Memory capture happens **automatically** via lifecycle hooks (`SessionStart`, `PreInvocation`/`UserPromptSubmit`, `Stop`). Do NOT waste turns calling `mem_save` for routine chatter.
- Call the `omni-mem` MCP tools (`mem_search`, `mem_save`, `mem_timeline`, `mem_forget`) only when you need deeper historical search across projects, need to pin a high-value decision/fix explicitly, or need to archive a stale/incorrect memory by ID (`[#id]`).
