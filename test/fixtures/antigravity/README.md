# Antigravity hook payloads

- `agy-1.6.7/`: what the real app (`agy` 1.6.7, Linux, 2026-12-31) sent to a hook command on
  stdin: `agy -p`, and its terminal for the question that a person answered (`…-answered`). In `…-nested` a helper starts another one.
  Conversation ids, call ids, the home folder, a worktree's path and the user's message are replaced;
  nothing else is.
  `pre-invocation-t3-code` is from `agy acp`, the command with which T3 Code starts it (2027-01-01): the
  message went in as T3 Code's source wraps it, and the texts inside are replaced.
- `documented/`: not captured. The common fields are those of the real payload; the arguments are
  written from the vendor's list of tools, <https://antigravity.google/docs/hooks> (read
  2026-12-31): `invoke_subagent` takes `Subagents`, an array with `Prompt`, `Role`, `TypeName` and
  an optional `Workspace`. In `agy` 1.6.7 the tool took one helper a call, with these fields and
  `Model` at the top level.
