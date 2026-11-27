# Codex-Bridge Rules

- When delegating work to the local OpenAI Codex CLI, use the `codex-bridge` MCP tools (`codex_doctor`, `codex_run`, `codex_resume`, `codex_status`, `codex_cancel`, `codex_locks`) instead of raw shell `codex` commands.
- Always specify the narrowest possible `owned_paths` for write tasks, and do not modify files inside an active job's `owned_paths` until the job finishes or is cancelled.
- Mark tasks that use single-concurrency local resources (such as headless renderers or exclusive builds) with `serial: true`.
