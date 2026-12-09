# Workit v1 host capability matrix

Generated from adapter fixtures. Fixture revision: `workit-v1-2026-09-30`.

Unknown or untested cells fail the applicable baseline rather than reading as supported.

| Capability | opencode | codex_cli | codex_desktop | cli |
| --- | --- | --- | --- | --- |
| arbitrary_shell_write | agent_guided | unavailable | unavailable | — |
| compact_context | — | agent_guided | agent_guided | — |
| direct_child_workers | enforced | — | — | — |
| fresh-context-review | agent_guided | agent_guided | agent_guided | — |
| grant_raise_confirmation | — | — | — | enforced |
| known_product_writes | unavailable | unavailable | unavailable | — |
| native_subagent_start | — | agent_guided | agent_guided | — |
| native_subagents | — | agent_guided | agent_guided | — |

## Adapter notes

### opencode

- **direct_child_workers** (enforced): nested native task launches are denied and observed child sessions are parent-bound
- **fresh-context-review** (agent_guided): independent review runs as a native direct-child session; evidence evaluation enforces creator and duplicate-reviewer exclusion
- **known_product_writes** (unavailable): file writes are host-policy; OpenCode native permissions govern them, workit no longer gates write tools
- **arbitrary_shell_write** (agent_guided): OpenCode does not expose a reliable interception boundary for every shell mutation

### codex_cli

- **known_product_writes** (unavailable): file writes are host-policy; PreToolUse allows write tools
- **fresh-context-review** (agent_guided): independent review runs as a bounded subagent; evidence evaluation enforces reviewer exclusivity, and stops remain untrusted
- **native_subagents** (agent_guided): Codex reports stable child identities, but cannot block creation
- **native_subagent_start** (agent_guided): SubagentStart supplies identity and bounded read-only guidance; continue:false cannot stop creation
- **arbitrary_shell_write** (unavailable): Only covered known tool inputs are interceptable; specialized and write_stdin paths are not complete
- **compact_context** (agent_guided): SessionStart source=compact is the single restore path

### codex_desktop

- **known_product_writes** (unavailable): file writes are host-policy; PreToolUse allows write tools
- **fresh-context-review** (agent_guided): independent review runs as a bounded subagent; evidence evaluation enforces reviewer exclusivity, and stops remain untrusted
- **native_subagents** (agent_guided): Codex reports stable child identities, but cannot block creation
- **native_subagent_start** (agent_guided): SubagentStart supplies identity and bounded read-only guidance; continue:false cannot stop creation
- **arbitrary_shell_write** (unavailable): Only covered known tool inputs are interceptable; specialized and write_stdin paths are not complete
- **compact_context** (agent_guided): SessionStart source=compact is the single restore path
