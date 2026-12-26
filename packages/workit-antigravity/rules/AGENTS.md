# Workit for Antigravity & T3 Code

Workit runs natively here via Antigravity lifecycle hooks (`hooks.json`), the bundled `workit` MCP server (`workit_*` read tools and context resources), and the `workit` CLI (`run_command`).

## Core Rules

- **Reads vs. Mutations:** Use the `workit` MCP tools for fast read-only context and queries; run mutating Workit verbs via `run_command` (`workit check`, `workit git branch|commit|push`, `workit pr`, `workit ci`, `workit stack`, `workit ledger`, `workit handoff`).
- **Session Provenance:** Every `workit` shell call automatically acts as this session via `ANTIGRAVITY_CONVERSATION_ID` (no manual `--session` or `--token` flags). Each Antigravity subagent and each T3 Code delegated child runs with its own distinct session ID so independent verdicts stay separate from the author.
- **Skills:** Load bundled `workit-*` skills (`workit-shape`, `workit-implement`, `workit-review`, `workit-debug`, `workit-ship`, `workit-continue`, `workit-fanout`, etc.) whenever a task matches their workflow.

## Best-of-Platform T3 Code Orchestration

When T3 Code's `t3-code` MCP tools are available (`T3CODE_THREAD_ID` is set):

1. **Cross-Provider Subagents (`delegate_task` + `orchestrator_capabilities`):**
   - Call `orchestrator_capabilities` once per thread before delegating.
   - Route Workit roles (`implementer`, `reviewer`, `verifier`, `decider`) to the best available provider/model (e.g., Antigravity Gemini for implementation, Claude Code or Codex for independent review) via `delegate_task`.
   - For Workit fanout slices created with `workit fanout worktree create <slice>`, pass `isolation: "shared"` and put the `WORKTREE: <path>` line first in `task` so linked `node_modules` and the Workit ledger stay intact; use `isolation: "worktree"` only for standalone T3 checkouts.
2. **Pull Requests & Reactive CI:**
   - Open and merge PRs through `workit pr create` / `workit pr merge` (respecting Workit grants and verdicts).
   - After creating or pushing to a PR, call `link_pull_request` (and `watch_pull_request` when waiting on CI or reviews) so T3 Code tracks the PR natively and wakes you reactively without polling.
3. **Interactive Decisions & Catch-up:**
   - Use `ask_question` for Workit product choices (placing the recommended option first).
   - When presenting a `/wk-catch-up` overview in T3 Code, render a crisp summary inline with `html_preview` + `html_render` (or concise Markdown when only one or two items exist).
