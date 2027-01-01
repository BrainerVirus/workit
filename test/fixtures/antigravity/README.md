# Antigravity hook payloads

- `agy-1.6.7/`: what the real app (`agy` 1.6.7, Linux, 2026-12-31) sent to a hook command on
  stdin: `agy -p`, and its terminal for the question that a person answered (`…-answered`). In `…-nested` a helper starts another one.
  Conversation ids, call ids, the home folder, a worktree's path and the user's message are replaced;
  nothing else is.
  `pre-invocation-t3-code` is the first message of a thread in T3 Code 0.1.18 (2027-01-01), whole: what
  the app puts around a message, and behind it, is as it came.
  `pre-invocation-t3-code-later` is the same payload with the text that the next T3 Code sends: made by
  its own `t3AcpPromptWithInstructions` and `buildRuntimeInstructions` (commit b091998a), not captured.
  `transcript-answer` is the line of an answer in the transcript that the payload names.
  `transcript-typed-while-working` is the line there of a message that the person typed while a command ran;
  no hook names that message.
- `documented/`: not captured. The common fields are those of the real payload; the arguments are
  written from the vendor's list of tools, <https://antigravity.google/docs/hooks> (read
  2026-12-31): `invoke_subagent` takes `Subagents`, an array with `Prompt`, `Role`, `TypeName` and
  an optional `Workspace`. In `agy` 1.6.7 the tool took one helper a call, with these fields and
  `Model` at the top level.
