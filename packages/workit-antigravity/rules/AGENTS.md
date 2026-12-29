# Workit for Antigravity & T3 Code

Workit runs here via native hooks (`hooks.json`), the read-only `workit` MCP server, and the `workit` CLI (`run_command`).

## T3 Code Orchestration

When `t3-code` MCP tools are available (`T3CODE_THREAD_ID` is set):

1. **Cross-Provider Subagents (`orchestrator_capabilities` + `delegate_task`):**
   - Call `orchestrator_capabilities` once per thread before delegating.
   - Follow Workit's configured role models (`workit models show --role <role>`) when spawning Workit roles (`implementer`, `reviewer`, `verifier`, `decider`) via `delegate_task` (`target.model` + `target.options`); never override a strict configured model unasked.
   - For Workit fanout slices (`workit fanout worktree create <slice>`), pass `isolation: "shared"` and put `WORKTREE: <path>` first in `task` so linked `node_modules` and the ledger stay intact; use `isolation: "worktree"` only for standalone checkouts.
2. **Pull Requests & Reactive CI:**
   - Open and merge PRs via `workit pr create` / `workit pr merge` (respecting grants and verdicts).
   - After creating or pushing to a PR, call `link_pull_request` (and `watch_pull_request` when waiting on CI or reviews) instead of polling.
3. **Interactive Decisions & Catch-up:**
   - Use `ask_question` for product choices (recommended option first).
   - Render `/wk-catch-up` summaries inline with `html_preview` + `html_render` (or concise Markdown for 1–2 items).
