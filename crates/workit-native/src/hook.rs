//! Input-capped hook pre-filter CLI surface (#1254).
//!
//! Reads a hook payload from stdin bounded by byte length and JSON nesting
//! depth before parsing, then evaluates the pure `wk-core::hook::prefilter`
//! rules. Nothing in live hosts calls this yet.

use std::io::{self, Read};
use std::process::ExitCode;

use serde_json::{Value, json};
use wk_core::hook::limits::{DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_JSON_DEPTH, check_json_limits};
use wk_core::hook::prefilter::{
    CallKind, HostKind, LATE_DENY_REASON, PreFilterDecision, ShellContext,
    classify_post_tool_shell, classify_pre_tool_shell, denied_unjudged, mentions_guarded_text,
};

use crate::Failure;

/// Exit code when the payload requires the full runtime.
pub const NEEDS_RUNTIME: u8 = 4;
/// Exit code when `--late` triggers an unjudged sole-gate deny.
pub const LATE_DENY: u8 = 5;
const BAD_USAGE: u8 = 2;

const USAGE: &str = "usage: workit-native hook prefilter [--host claude-code|codex|antigravity] [--json] [--late] [--has-task-store] [--max-bytes N] [--max-depth N]";

#[derive(Debug, Clone, Copy)]
struct Options {
    host: HostKind,
    as_json: bool,
    late: bool,
    has_task_store: bool,
    max_bytes: usize,
    max_depth: usize,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            host: HostKind::ClaudeCode,
            as_json: false,
            late: false,
            has_task_store: false,
            max_bytes: DEFAULT_MAX_INPUT_BYTES,
            max_depth: DEFAULT_MAX_JSON_DEPTH,
        }
    }
}

pub fn run(args: &[&str]) -> Result<ExitCode, Failure> {
    let Some(opts) = parse_options(args) else {
        eprintln!("{USAGE}");
        return Ok(ExitCode::from(BAD_USAGE));
    };

    let limit = u64::try_from(opts.max_bytes).unwrap_or(u64::MAX);
    let mut raw = Vec::new();
    io::stdin()
        .lock()
        .take(limit.saturating_add(1))
        .read_to_end(&mut raw)?;

    if let Err(rejection) = check_json_limits(&raw, opts.max_bytes, opts.max_depth) {
        return Ok(emit_needs_runtime(opts, None, rejection.reason()));
    }

    let Ok(payload) = serde_json::from_slice::<Value>(&raw) else {
        return Ok(emit_needs_runtime(opts, None, "invalid_json"));
    };
    if !payload.is_object() {
        return Ok(emit_needs_runtime(opts, None, "invalid_json"));
    }

    let (event, tool_name, tool_input, agent_type, agent_id_present, invocation_num) =
        match opts.host {
            HostKind::Antigravity => {
                let tool_call = payload.get("toolCall");
                let event = payload.get("hookEventName").and_then(Value::as_str);
                let tool_name = tool_call
                    .and_then(|tc| tc.get("name"))
                    .and_then(Value::as_str);
                let tool_input = tool_call.and_then(|tc| tc.get("args"));
                let agent_type = payload
                    .get("agent_type")
                    .or_else(|| payload.get("agentType"))
                    .and_then(Value::as_str);
                let agent_id_present = payload
                    .get("agent_id")
                    .or_else(|| payload.get("agentId"))
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty());
                let invocation_num = payload.get("invocationNum").and_then(Value::as_f64);
                (
                    event,
                    tool_name,
                    tool_input,
                    agent_type,
                    agent_id_present,
                    invocation_num,
                )
            }
            HostKind::ClaudeCode | HostKind::Codex => {
                let event = payload.get("hook_event_name").and_then(Value::as_str);
                let tool_name = payload.get("tool_name").and_then(Value::as_str);
                let tool_input = payload.get("tool_input");
                let agent_type = payload.get("agent_type").and_then(Value::as_str);
                let agent_id_present = payload
                    .get("agent_id")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty());
                (
                    event,
                    tool_name,
                    tool_input,
                    agent_type,
                    agent_id_present,
                    None,
                )
            }
        };

    if opts.late
        && event == Some("PreToolUse")
        && let Some(tool) = tool_name
    {
        let (kind, text) = late_subject(opts.host, tool, tool_input);
        if denied_unjudged(kind, &text, agent_type) {
            return Ok(emit_late_deny(opts, event));
        }
    }

    let decision = evaluate(
        opts,
        event,
        tool_name,
        tool_input,
        payload.get("tool_response"),
        agent_id_present,
        agent_type,
        invocation_num,
    );

    Ok(match decision {
        PreFilterDecision::FastAllow => emit_fast_allow(opts, event),
        PreFilterDecision::NeedsRuntime(reason) => emit_needs_runtime(opts, event, reason),
    })
}

#[allow(clippy::too_many_arguments)]
fn evaluate(
    opts: Options,
    event: Option<&str>,
    tool_name: Option<&str>,
    tool_input: Option<&Value>,
    tool_response: Option<&Value>,
    agent_id_present: bool,
    agent_type: Option<&str>,
    invocation_num: Option<f64>,
) -> PreFilterDecision {
    match event {
        Some("PreInvocation") if opts.host == HostKind::Antigravity => {
            if !agent_id_present && invocation_num.is_some_and(|n| n.is_finite() && n > 0.0) {
                PreFilterDecision::FastAllow
            } else {
                PreFilterDecision::NeedsRuntime("pre_invocation")
            }
        }
        Some("PostToolUse") => {
            if opts.host == HostKind::ClaudeCode && tool_name == Some("TaskStop") {
                let task_type = tool_response
                    .and_then(|resp| resp.get("task_type"))
                    .and_then(Value::as_str);
                return if task_type == Some("local_agent") {
                    PreFilterDecision::NeedsRuntime("local_agent_stop")
                } else {
                    PreFilterDecision::FastAllow
                };
            }
            if opts.host == HostKind::Antigravity {
                let Some(tool) = tool_name else {
                    return PreFilterDecision::NeedsRuntime("no_tool_name");
                };
                if is_antigravity_always_runtime(tool) {
                    return PreFilterDecision::NeedsRuntime("runtime_tool");
                }
                if !is_antigravity_shell(Some(tool)) {
                    return PreFilterDecision::FastAllow;
                }
                let Some(command) = extract_command(opts.host, tool_input) else {
                    return PreFilterDecision::NeedsRuntime("no_command");
                };
                return classify_post_tool_shell(opts.host, &command);
            }
            if opts.host == HostKind::Codex {
                let Some(tool) = tool_name else {
                    return PreFilterDecision::NeedsRuntime("no_tool_name");
                };
                if !is_codex_shell(Some(tool)) {
                    return PreFilterDecision::FastAllow;
                }
                let Some(command) = extract_command(opts.host, tool_input) else {
                    return PreFilterDecision::NeedsRuntime("no_command");
                };
                return classify_post_tool_shell(opts.host, &command);
            }
            let Some(command) = extract_command(opts.host, tool_input) else {
                return PreFilterDecision::NeedsRuntime("no_command");
            };
            classify_post_tool_shell(opts.host, &command)
        }
        Some("PreToolUse") => {
            let Some(tool) = tool_name else {
                return PreFilterDecision::NeedsRuntime("no_tool_name");
            };
            if let Some(input) = tool_input
                && mentions_guarded_text(&input.to_string())
            {
                return PreFilterDecision::NeedsRuntime("guarded_mention");
            }
            match opts.host {
                HostKind::ClaudeCode => {
                    if matches!(tool, "Bash" | "PowerShell") {
                        let Some(command) = extract_command(opts.host, tool_input) else {
                            return PreFilterDecision::NeedsRuntime("no_command");
                        };
                        classify_pre_tool_shell(&ShellContext {
                            host: opts.host,
                            command: &command,
                            agent_id_present,
                            agent_type,
                            has_task_store: opts.has_task_store,
                            is_windows: cfg!(windows),
                            is_powershell: tool == "PowerShell",
                            extra_heavy_patterns: &[],
                        })
                    } else {
                        PreFilterDecision::NeedsRuntime("non_shell_tool")
                    }
                }
                HostKind::Codex => {
                    let normalized: String = tool
                        .to_ascii_lowercase()
                        .chars()
                        .filter(|c| !matches!(c, '_' | '-'))
                        .collect();
                    if matches!(normalized.as_str(), "applypatch" | "edit" | "write") {
                        return PreFilterDecision::NeedsRuntime("write_tool");
                    }
                    if agent_type.is_some_and(|t| {
                        matches!(
                            t,
                            "workit-implementer" | "workit-verifier" | "workit-reviewer"
                        )
                    }) {
                        return PreFilterDecision::NeedsRuntime("confined");
                    }
                    if !is_codex_shell(Some(tool)) {
                        return PreFilterDecision::FastAllow;
                    }
                    let Some(command) = extract_command(opts.host, tool_input) else {
                        return PreFilterDecision::NeedsRuntime("no_command");
                    };
                    classify_pre_tool_shell(&ShellContext {
                        host: opts.host,
                        command: &command,
                        agent_id_present,
                        agent_type,
                        has_task_store: opts.has_task_store,
                        is_windows: cfg!(windows),
                        is_powershell: false,
                        extra_heavy_patterns: &[],
                    })
                }
                HostKind::Antigravity => {
                    if is_antigravity_always_runtime(tool) {
                        return PreFilterDecision::NeedsRuntime("runtime_tool");
                    }
                    if is_antigravity_write(tool) {
                        return PreFilterDecision::NeedsRuntime("write_tool");
                    }
                    if !is_antigravity_shell(Some(tool)) {
                        return PreFilterDecision::FastAllow;
                    }
                    let Some(command) = extract_command(opts.host, tool_input) else {
                        return PreFilterDecision::NeedsRuntime("no_command");
                    };
                    classify_pre_tool_shell(&ShellContext {
                        host: opts.host,
                        command: &command,
                        agent_id_present,
                        agent_type,
                        has_task_store: opts.has_task_store,
                        is_windows: cfg!(windows),
                        is_powershell: false,
                        extra_heavy_patterns: &[],
                    })
                }
            }
        }
        _ => PreFilterDecision::NeedsRuntime("other_event"),
    }
}

fn is_codex_shell(tool_name: Option<&str>) -> bool {
    tool_name.is_some_and(|name| {
        let lower = name.to_ascii_lowercase();
        matches!(lower.as_str(), "bash" | "unified-exec")
    })
}

fn is_antigravity_shell(tool_name: Option<&str>) -> bool {
    tool_name.is_some_and(|name| {
        let lower = name.to_ascii_lowercase();
        matches!(lower.as_str(), "run_command" | "bash" | "shell")
    })
}

fn is_antigravity_always_runtime(tool_name: &str) -> bool {
    let lower = tool_name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "ask_question" | "invoke_subagent" | "mcp_t3-code_delegate_task" | "delegate_task"
    )
}

fn is_antigravity_write(tool_name: &str) -> bool {
    let normalized: String = tool_name
        .to_ascii_lowercase()
        .chars()
        .filter(|c| !matches!(c, '_' | '-'))
        .collect();
    matches!(
        normalized.as_str(),
        "write"
            | "edit"
            | "multiedit"
            | "notebookedit"
            | "applypatch"
            | "patch"
            | "delete"
            | "remove"
            | "rename"
            | "mkdir"
            | "mv"
            | "cp"
            | "touch"
            | "strreplace"
            | "searchreplace"
            | "editfile"
            | "writefile"
    )
}

fn extract_command(host: HostKind, tool_input: Option<&Value>) -> Option<String> {
    let input = tool_input?;
    let command = match host {
        HostKind::Antigravity => input
            .get("CommandLine")
            .or_else(|| input.get("commandLine"))
            .or_else(|| input.get("command"))?,
        HostKind::ClaudeCode | HostKind::Codex => input.get("command")?,
    };
    if let Some(text) = command.as_str() {
        return Some(text.to_owned());
    }
    if matches!(host, HostKind::Codex | HostKind::Antigravity)
        && let Some(items) = command.as_array()
    {
        let joined: Vec<&str> = items.iter().filter_map(Value::as_str).collect();
        return Some(joined.join(" "));
    }
    None
}

fn late_subject(host: HostKind, tool: &str, tool_input: Option<&Value>) -> (CallKind, String) {
    let is_shell = match host {
        HostKind::ClaudeCode => matches!(tool, "Bash" | "PowerShell"),
        HostKind::Codex => is_codex_shell(Some(tool)),
        HostKind::Antigravity => is_antigravity_shell(Some(tool)),
    };
    if is_shell && let Some(command) = extract_command(host, tool_input) {
        return (CallKind::Shell, command);
    }
    let is_write = match host {
        HostKind::ClaudeCode => matches!(tool, "Edit" | "Write" | "MultiEdit" | "NotebookEdit"),
        HostKind::Codex => {
            let normalized: String = tool
                .to_ascii_lowercase()
                .chars()
                .filter(|c| !matches!(c, '_' | '-'))
                .collect();
            matches!(normalized.as_str(), "applypatch" | "edit" | "write")
        }
        HostKind::Antigravity => is_antigravity_write(tool),
    };
    if is_write {
        let serialized = tool_input.map_or_else(|| "{}".to_owned(), Value::to_string);
        return (CallKind::Write, serialized);
    }
    (CallKind::Tool, tool.to_owned())
}

fn host_name(host: HostKind) -> &'static str {
    match host {
        HostKind::ClaudeCode => "claude-code",
        HostKind::Codex => "codex",
        HostKind::Antigravity => "antigravity",
    }
}

fn emit_fast_allow(opts: Options, event: Option<&str>) -> ExitCode {
    let output = match opts.host {
        HostKind::ClaudeCode | HostKind::Antigravity => json!({}),
        HostKind::Codex => json!({
            "hookSpecificOutput": {
                "hookEventName": event.unwrap_or("PreToolUse"),
            }
        }),
    };
    if opts.as_json {
        let report = json!({
            "decision": "fast-allow",
            "host": host_name(opts.host),
            "event": event,
            "output": output,
        });
        println!("{report}");
    } else {
        println!("{output}");
    }
    ExitCode::SUCCESS
}

fn emit_needs_runtime(opts: Options, event: Option<&str>, reason: &str) -> ExitCode {
    if opts.as_json {
        let report = json!({
            "decision": "needs-runtime",
            "host": host_name(opts.host),
            "event": event,
            "reason": reason,
        });
        println!("{report}");
    }
    ExitCode::from(NEEDS_RUNTIME)
}

fn emit_late_deny(opts: Options, event: Option<&str>) -> ExitCode {
    let output = match opts.host {
        HostKind::Antigravity => json!({
            "decision": "deny",
            "reason": LATE_DENY_REASON,
        }),
        HostKind::ClaudeCode | HostKind::Codex => json!({
            "hookSpecificOutput": {
                "hookEventName": event.unwrap_or("PreToolUse"),
                "permissionDecision": "deny",
                "permissionDecisionReason": LATE_DENY_REASON,
            }
        }),
    };
    if opts.as_json {
        let report = json!({
            "decision": "late-deny",
            "host": host_name(opts.host),
            "event": event,
            "output": output,
        });
        println!("{report}");
    } else {
        println!("{output}");
    }
    ExitCode::from(LATE_DENY)
}

fn parse_options(args: &[&str]) -> Option<Options> {
    let mut opts = Options::default();
    let mut i = 0;
    while let Some(&arg) = args.get(i) {
        match arg {
            "--json" => opts.as_json = true,
            "--late" => opts.late = true,
            "--has-task-store" => opts.has_task_store = true,
            "--host" => {
                i += 1;
                opts.host = parse_host(args.get(i)?)?;
            }
            "--max-bytes" => {
                i += 1;
                opts.max_bytes = args.get(i)?.parse().ok()?;
            }
            "--max-depth" => {
                i += 1;
                opts.max_depth = args.get(i)?.parse().ok()?;
            }
            _ if arg.starts_with("--host=") => {
                opts.host = parse_host(arg.strip_prefix("--host=")?)?;
            }
            _ if arg.starts_with("--max-bytes=") => {
                opts.max_bytes = arg.strip_prefix("--max-bytes=")?.parse().ok()?;
            }
            _ if arg.starts_with("--max-depth=") => {
                opts.max_depth = arg.strip_prefix("--max-depth=")?.parse().ok()?;
            }
            _ => return None,
        }
        i += 1;
    }
    Some(opts)
}

fn parse_host(name: &str) -> Option<HostKind> {
    match name {
        "claude-code" | "claude_code" => Some(HostKind::ClaudeCode),
        "codex" | "codex_cli" | "codex_desktop" => Some(HostKind::Codex),
        "antigravity" | "antigravity-cli" | "antigravity_cli" | "antigravity-t3"
        | "antigravity_t3" => Some(HostKind::Antigravity),
        _ => None,
    }
}
