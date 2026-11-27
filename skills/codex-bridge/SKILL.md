---
name: codex-bridge
description: Dispatch and coordinate scoped tasks with your local OpenAI Codex CLI in the same workspace using codex-bridge MCP tools.
---

# ACB (Antigravity Codex Bridge) Workflow

Use `codex-bridge` MCP tools to delegate bounded tasks to your local OpenAI Codex CLI while keeping the coordinator in control of integration and verification.

## 1. Preflight Check (Zero Quota)
- Run `codex_doctor` before dispatching work or when troubleshooting CLI discovery, login status, or available MCPs.

## 2. Same-Workspace Collaboration Pattern
1. **Assign Narrow `owned_paths`**: Give each write job an explicit directory or file list (e.g., `["src/feature-a"]`) so concurrent jobs and the coordinator never overwrite each other.
2. **Dispatch (`codex_run`)**:
   - Use `sandbox: "read-only"` for analysis, audits, and reviews.
   - Use `sandbox: "workspace-write"` with `owned_paths` for implementation or asset generation.
   - Set `serial: true` if the task invokes a single-concurrency local tool (e.g., headless renderer or heavy build).
   - Use `wait: false` for long tasks and poll with `codex_status`, or `wait: true` for short tasks.
3. **Review & Revise (`codex_resume`)**:
   - Inspect the outputs and `last_message` returned by `codex_status`.
   - Pass `job_id` (or `thread_id`) to `codex_resume` with targeted revision instructions to iterate in the same Codex thread.
4. **Integrate**: Once verified, the coordinator merges or wires the finished deliverables into the wider project.
