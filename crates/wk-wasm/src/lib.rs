//! Isolated WebAssembly boundary over `wk-core`'s pure hook judges (#1254 Slice 9).
//!
//! Zero `wasm-bindgen`, zero WASI imports, zero I/O. Every rule runs in
//! `wk-core` (`#![forbid(unsafe_code)]`); `unsafe` is strictly limited to the
//! linear-memory FFI entry points in `mod ffi`.

use serde_json::{Value, json};
use wk_core::hook::delivery_verbs::{
    asked_workit_call, is_allowed_workit_command, user_only_workit_call, workit_bypass_flag,
};
use wk_core::hook::limits::check_json_limits;
use wk_core::hook::prefilter::{
    CallKind, HostKind, LATE_DENY_REASON, PreFilterDecision, ShellContext,
    classify_post_tool_shell, classify_pre_tool_shell, denied_unjudged, may_run_user_only,
    maybe_heavy_word, mentions_guarded_text, names_ytrack,
};
use wk_core::hook::raw_git::{
    DirState, ExpandedArgs, RawAction, RawInvocation, raw_action, raw_invocations,
};
use wk_core::hook::shell_words::{Segment, SegmentOptions, ShellDialect, segments_of};

pub const FLAG_LATE: u32 = 1 << 0;
pub const FLAG_HAS_TASK_STORE: u32 = 1 << 1;
pub const FLAG_IS_WINDOWS: u32 = 1 << 2;

pub const WORDS_FLAG_SPANS: u32 = 1 << 0;
pub const WORDS_FLAG_HAS_BUDGET: u32 = 1 << 1;

#[derive(Debug, Clone, Copy)]
pub struct PrefilterOptions {
    pub host: HostKind,
    pub late: bool,
    pub has_task_store: bool,
    pub is_windows: bool,
    pub max_bytes: usize,
    pub max_depth: usize,
}

#[must_use]
pub fn decode_host(host_id: u32) -> Option<HostKind> {
    match host_id {
        0 => Some(HostKind::ClaudeCode),
        1 => Some(HostKind::Codex),
        2 => Some(HostKind::Antigravity),
        _ => None,
    }
}

#[must_use]
pub fn decode_dialect(dialect_id: u32) -> Option<ShellDialect> {
    match dialect_id {
        0 => Some(ShellDialect::Posix),
        1 => Some(ShellDialect::PowerShell),
        _ => None,
    }
}

#[must_use]
pub fn eval_prefilter(raw: &[u8], opts: PrefilterOptions) -> Value {
    if let Err(rejection) = check_json_limits(raw, opts.max_bytes, opts.max_depth) {
        return json!({
            "decision": "needs-runtime",
            "host": host_name(opts.host),
            "event": Value::Null,
            "reason": rejection.reason(),
        });
    }

    let Ok(payload) = serde_json::from_slice::<Value>(raw) else {
        return json!({
            "decision": "needs-runtime",
            "host": host_name(opts.host),
            "event": Value::Null,
            "reason": "invalid_json",
        });
    };
    if !payload.is_object() {
        return json!({
            "decision": "needs-runtime",
            "host": host_name(opts.host),
            "event": Value::Null,
            "reason": "invalid_json",
        });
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
            return json!({
                "decision": "late-deny",
                "host": host_name(opts.host),
                "event": event,
                "output": late_deny_output(opts.host, event),
            });
        }
    }

    match evaluate_pure(
        opts,
        event,
        tool_name,
        tool_input,
        payload.get("tool_response"),
        agent_id_present,
        agent_type,
        invocation_num,
    ) {
        PreFilterDecision::FastAllow => json!({
            "decision": "fast-allow",
            "host": host_name(opts.host),
            "event": event,
            "output": fast_allow_output(opts.host, event),
        }),
        PreFilterDecision::NeedsRuntime(reason) => json!({
            "decision": "needs-runtime",
            "host": host_name(opts.host),
            "event": event,
            "reason": reason,
        }),
    }
}

#[must_use]
pub fn eval_words(
    raw: &[u8],
    dialect: ShellDialect,
    options: SegmentOptions,
    max_bytes: usize,
) -> Value {
    if raw.len() > max_bytes {
        return json!([{ "words": [], "redirects": [], "unanalyzable": "input exceeds byte limit" }]);
    }
    let Ok(command) = std::str::from_utf8(raw) else {
        return json!([{ "words": [], "redirects": [], "unanalyzable": "invalid UTF-8 input" }]);
    };
    let segments = segments_of(command, dialect, options);
    Value::Array(segments.iter().map(segment_to_json).collect())
}

#[must_use]
pub fn eval_judge(
    raw: &[u8],
    dialect: ShellDialect,
    max_bytes: usize,
    home: Option<&str>,
) -> Value {
    if raw.len() > max_bytes {
        return json!({ "error": "input exceeds byte limit", "allowedWorkit": false });
    }
    let Ok(command) = std::str::from_utf8(raw) else {
        return json!({ "error": "invalid UTF-8 input", "allowedWorkit": false });
    };

    let allowed_workit = dialect == ShellDialect::Posix && is_allowed_workit_command(command);
    let bypass_flag = workit_bypass_flag(command, dialect);
    let user_only = user_only_workit_call(command, dialect);
    let (asked, script_depth_exceeded) = match asked_workit_call(command, dialect) {
        Ok(Some(found)) => (
            Some(json!({ "verb": found.verb, "plain": found.plain })),
            false,
        ),
        Ok(None) => (None, false),
        Err(_) => (None, true),
    };
    let (raw_invs, raw_actions, raw_analysis_error) = match raw_invocations(command, dialect, home)
    {
        Ok(invs) => {
            let inv_json: Vec<Value> = invs.iter().map(raw_invocation_to_json).collect();
            let act_json: Vec<Value> = invs
                .iter()
                .map(|inv| {
                    raw_action(inv)
                        .as_ref()
                        .map_or(Value::Null, raw_action_to_json)
                })
                .collect();
            (inv_json, act_json, Value::Null)
        }
        Err(err) => (Vec::new(), Vec::new(), Value::String(err.reason)),
    };

    json!({
        "dialect": dialect.as_str(),
        "allowedWorkit": allowed_workit,
        "bypassFlag": bypass_flag,
        "userOnly": user_only,
        "asked": asked,
        "scriptDepthExceeded": script_depth_exceeded,
        "mayRunUserOnly": may_run_user_only(command),
        "namesYtrack": names_ytrack(command),
        "maybeHeavyWord": maybe_heavy_word(command, &[]),
        "rawInvocations": raw_invs,
        "rawActions": raw_actions,
        "rawAnalysisError": raw_analysis_error,
    })
}

#[allow(clippy::too_many_arguments)]
fn evaluate_pure(
    opts: PrefilterOptions,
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
            let Some(tool) = tool_name else {
                return PreFilterDecision::NeedsRuntime("no_tool_name");
            };
            if opts.host == HostKind::ClaudeCode && tool == "TaskStop" {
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
                if is_antigravity_always_runtime(tool) {
                    return PreFilterDecision::NeedsRuntime("runtime_tool");
                }
                if !is_antigravity_shell(Some(tool)) {
                    return PreFilterDecision::FastAllow;
                }
            }
            if opts.host == HostKind::Codex && !is_codex_shell(Some(tool)) {
                return PreFilterDecision::FastAllow;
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
                            has_youtrack_config: true,
                            is_windows: opts.is_windows,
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
                    if matches!(
                        agent_type,
                        Some("workit-implementer" | "workit-verifier" | "workit-reviewer")
                    ) {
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
                        has_youtrack_config: true,
                        is_windows: opts.is_windows,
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
                        has_youtrack_config: true,
                        is_windows: opts.is_windows,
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
        let joined: Vec<&str> = items.iter().map(Value::as_str).collect::<Option<_>>()?;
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

fn fast_allow_output(host: HostKind, event: Option<&str>) -> Value {
    match host {
        HostKind::ClaudeCode | HostKind::Antigravity => json!({}),
        HostKind::Codex => json!({
            "hookSpecificOutput": {
                "hookEventName": event.unwrap_or("PreToolUse"),
            }
        }),
    }
}

fn late_deny_output(host: HostKind, event: Option<&str>) -> Value {
    match host {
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
    }
}

fn segment_to_json(seg: &Segment) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("words".to_owned(), json!(seg.words));
    map.insert("redirects".to_owned(), json!(seg.redirects));
    if let Some(group) = seg.group {
        map.insert("group".to_owned(), json!(group.as_str()));
    }
    if seg.pipe {
        map.insert("pipe".to_owned(), json!(true));
    }
    if seg.conditional {
        map.insert("conditional".to_owned(), json!(true));
    }
    if !seg.stdin.is_empty() {
        map.insert("stdin".to_owned(), json!(seg.stdin));
    }
    if !seg.inputs.is_empty() {
        map.insert("inputs".to_owned(), json!(seg.inputs));
    }
    if !seg.expands.is_empty() {
        map.insert("expands".to_owned(), json!(seg.expands));
    }
    if !seg.subs.is_empty() {
        map.insert("subs".to_owned(), json!(seg.subs));
    }
    if let Some(why) = &seg.unanalyzable {
        map.insert("unanalyzable".to_owned(), json!(why));
    }
    if !seg.spans.is_empty() {
        map.insert("spans".to_owned(), json!(seg.spans));
    }
    if !seg.redirect_spans.is_empty() {
        map.insert("redirectSpans".to_owned(), json!(seg.redirect_spans));
    }
    Value::Object(map)
}

fn raw_invocation_to_json(inv: &RawInvocation) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("tool".to_owned(), json!(inv.tool.as_str()));
    match &inv.dir {
        DirState::Current => {
            map.insert("dir".to_owned(), Value::Null);
        }
        DirState::Known(path) => {
            map.insert("dir".to_owned(), json!(path));
        }
        DirState::Unknown => {}
    }
    map.insert("args".to_owned(), json!(inv.args));
    if !inv.config.is_empty() {
        map.insert("config".to_owned(), json!(inv.config));
    }
    if !inv.env.is_empty() {
        map.insert("env".to_owned(), json!(inv.env));
    }
    if let Some(stdin) = &inv.stdin {
        map.insert("stdin".to_owned(), json!(stdin));
    }
    match &inv.expanded {
        ExpandedArgs::None => {}
        ExpandedArgs::Indices(indices) if !indices.is_empty() => {
            map.insert("expanded".to_owned(), json!(indices));
        }
        ExpandedArgs::Indices(_) => {}
        ExpandedArgs::All => {
            map.insert("expanded".to_owned(), json!("all"));
        }
    }
    Value::Object(map)
}

fn raw_action_to_json(action: &RawAction) -> Value {
    let mut map = serde_json::Map::new();
    match action {
        RawAction::Commit { amend } => {
            map.insert("kind".to_owned(), json!("commit"));
            map.insert("amend".to_owned(), json!(amend));
        }
        RawAction::History { verb } => {
            map.insert("kind".to_owned(), json!("history"));
            map.insert("verb".to_owned(), json!(verb));
        }
        RawAction::Push {
            targets,
            blind_force,
            remote,
            tags,
            all_tags,
            deletes,
            deleted,
            all_branches,
            mirror,
            implicit,
            globs,
            matching,
            follow_tags,
            transport,
        } => {
            map.insert("kind".to_owned(), json!("push"));
            map.insert("targets".to_owned(), json!(targets));
            map.insert("blindForce".to_owned(), json!(blind_force));
            map.insert("remote".to_owned(), json!(remote));
            if !tags.is_empty() {
                map.insert("tags".to_owned(), json!(tags));
            }
            if *all_tags {
                map.insert("allTags".to_owned(), json!(true));
            }
            if *deletes {
                map.insert("deletes".to_owned(), json!(true));
            }
            if !deleted.is_empty() {
                map.insert("deleted".to_owned(), json!(deleted));
            }
            if *all_branches {
                map.insert("allBranches".to_owned(), json!(true));
            }
            if *mirror {
                map.insert("mirror".to_owned(), json!(true));
            }
            if *implicit {
                map.insert("implicit".to_owned(), json!(true));
            }
            if !globs.is_empty() {
                let g: Vec<Value> = globs
                    .iter()
                    .map(|g| json!({ "source": g.source, "destination": g.destination }))
                    .collect();
                map.insert("globs".to_owned(), Value::Array(g));
            }
            if *matching {
                map.insert("matching".to_owned(), json!(true));
            }
            if *follow_tags {
                map.insert("followTags".to_owned(), json!(true));
            }
            if *transport {
                map.insert("transport".to_owned(), json!(true));
            }
        }
        RawAction::Merge {
            forge,
            via_api,
            repo,
        } => {
            map.insert("kind".to_owned(), json!("merge"));
            map.insert("forge".to_owned(), json!(forge.as_str()));
            if *via_api {
                map.insert("via".to_owned(), json!("api"));
            }
            if let Some(r) = repo {
                map.insert("repo".to_owned(), json!(r));
            }
        }
        RawAction::PrCreate { forge, repo } => {
            map.insert("kind".to_owned(), json!("pr-create"));
            map.insert("forge".to_owned(), json!(forge.as_str()));
            if let Some(r) = repo {
                map.insert("repo".to_owned(), json!(r));
            }
        }
        RawAction::Forge {
            forge,
            grant,
            repo,
            makes,
        } => {
            map.insert("kind".to_owned(), json!("forge"));
            map.insert("forge".to_owned(), json!(forge.as_str()));
            map.insert("grant".to_owned(), json!(grant.as_str()));
            if let Some(r) = repo {
                map.insert("repo".to_owned(), json!(r));
            }
            if *makes {
                map.insert("makes".to_owned(), json!(true));
            }
        }
        RawAction::PrRead { forge } => {
            map.insert("kind".to_owned(), json!("pr-read"));
            map.insert("forge".to_owned(), json!(forge.as_str()));
        }
        RawAction::RefWrite {
            forge,
            tag,
            branch,
            ref_name,
            repo,
            setting,
            unread,
        } => {
            map.insert("kind".to_owned(), json!("ref-write"));
            map.insert("forge".to_owned(), json!(forge.as_str()));
            map.insert("tag".to_owned(), json!(tag));
            map.insert("branch".to_owned(), json!(branch));
            if let Some(r) = ref_name {
                map.insert("ref".to_owned(), json!(r));
            }
            if let Some(r) = repo {
                map.insert("repo".to_owned(), json!(r));
            }
            if *setting {
                map.insert("setting".to_owned(), json!(true));
            }
            if *unread {
                map.insert("unread".to_owned(), json!(true));
            }
        }
    }
    Value::Object(map)
}

fn default_if_zero(val: u32, fallback: usize) -> usize {
    if val == 0 {
        fallback
    } else {
        usize::try_from(val).unwrap_or(fallback)
    }
}

#[allow(unsafe_code)]
mod ffi {
    use std::alloc::{Layout, alloc, dealloc};
    use std::cell::RefCell;
    use std::ptr;
    use std::slice;

    use serde_json::{Value, json};
    use wk_core::hook::limits::{DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_JSON_DEPTH};
    use wk_core::hook::shell_words::SegmentOptions;

    use super::{
        FLAG_HAS_TASK_STORE, FLAG_IS_WINDOWS, FLAG_LATE, PrefilterOptions, WORDS_FLAG_HAS_BUDGET,
        WORDS_FLAG_SPANS, decode_dialect, decode_host, default_if_zero, eval_judge, eval_prefilter,
        eval_words,
    };

    const OUT_SHRINK_THRESHOLD: usize = 64 * 1024;

    thread_local! {
        static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    fn store_json(value: &Value) -> usize {
        OUT.with(|cell| {
            let mut buf = cell.borrow_mut();
            buf.clear();
            if serde_json::to_writer(&mut *buf, value).is_err() {
                buf.clear();
                buf.extend_from_slice(br#"{"error":"serialize_failed"}"#);
            }
            buf.len()
        })
    }

    unsafe fn input_bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
        if len == 0 || ptr.is_null() {
            return &[];
        }
        // SAFETY: `ptr..ptr+len` lies within a single live `wk_alloc` allocation in Wasm linear
        // memory populated by the caller before invoking this entry point.
        unsafe { slice::from_raw_parts(ptr, len) }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn wk_alloc(len: usize) -> *mut u8 {
        if len == 0 {
            return ptr::null_mut();
        }
        let Ok(layout) = Layout::from_size_align(len, 1) else {
            return ptr::null_mut();
        };
        // SAFETY: `layout` has non-zero size and alignment 1.
        unsafe { alloc(layout) }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn wk_dealloc(ptr: *mut u8, len: usize) {
        if ptr.is_null() || len == 0 {
            return;
        }
        if let Ok(layout) = Layout::from_size_align(len, 1) {
            // SAFETY: Caller passes the pointer and exact length previously returned by `wk_alloc`.
            unsafe { dealloc(ptr, layout) };
        }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn wk_out_ptr() -> *const u8 {
        OUT.with(|cell| cell.borrow().as_ptr())
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn wk_reset() {
        OUT.with(|cell| {
            let mut buf = cell.borrow_mut();
            buf.clear();
            if buf.capacity() > OUT_SHRINK_THRESHOLD {
                buf.shrink_to(OUT_SHRINK_THRESHOLD);
            }
        });
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn wk_prefilter(
        host_id: u32,
        flags: u32,
        max_bytes: u32,
        max_depth: u32,
        ptr: *const u8,
        len: usize,
    ) -> usize {
        let Some(host) = decode_host(host_id) else {
            return store_json(&json!({
                "decision": "needs-runtime",
                "host": Value::Null,
                "event": Value::Null,
                "reason": "invalid_host",
            }));
        };
        // SAFETY: Contract documented on `input_bytes`.
        let raw = unsafe { input_bytes(ptr, len) };
        let opts = PrefilterOptions {
            host,
            late: (flags & FLAG_LATE) != 0,
            has_task_store: (flags & FLAG_HAS_TASK_STORE) != 0,
            is_windows: (flags & FLAG_IS_WINDOWS) != 0,
            max_bytes: default_if_zero(max_bytes, DEFAULT_MAX_INPUT_BYTES),
            max_depth: default_if_zero(max_depth, DEFAULT_MAX_JSON_DEPTH),
        };
        store_json(&eval_prefilter(raw, opts))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn wk_words(
        dialect_id: u32,
        flags: u32,
        budget: u32,
        max_bytes: u32,
        ptr: *const u8,
        len: usize,
    ) -> usize {
        let Some(dialect) = decode_dialect(dialect_id) else {
            return store_json(
                &json!([{ "words": [], "redirects": [], "unanalyzable": "invalid dialect" }]),
            );
        };
        // SAFETY: Contract documented on `input_bytes`.
        let raw = unsafe { input_bytes(ptr, len) };
        let options = SegmentOptions {
            spans: (flags & WORDS_FLAG_SPANS) != 0,
            budget: if (flags & WORDS_FLAG_HAS_BUDGET) != 0 {
                Some(usize::try_from(budget).unwrap_or(usize::MAX))
            } else {
                None
            },
        };
        let limit = default_if_zero(max_bytes, DEFAULT_MAX_INPUT_BYTES);
        store_json(&eval_words(raw, dialect, options, limit))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn wk_judge(
        dialect_id: u32,
        max_bytes: u32,
        cmd_ptr: *const u8,
        cmd_len: usize,
        home_ptr: *const u8,
        home_len: usize,
    ) -> usize {
        let Some(dialect) = decode_dialect(dialect_id) else {
            return store_json(&json!({ "error": "invalid dialect", "allowedWorkit": false }));
        };
        // SAFETY: Contract documented on `input_bytes`.
        let raw = unsafe { input_bytes(cmd_ptr, cmd_len) };
        // SAFETY: Contract documented on `input_bytes`.
        let home_bytes = unsafe { input_bytes(home_ptr, home_len) };
        let home = if home_bytes.is_empty() {
            None
        } else {
            std::str::from_utf8(home_bytes).ok()
        };
        let limit = default_if_zero(max_bytes, DEFAULT_MAX_INPUT_BYTES);
        store_json(&eval_judge(raw, dialect, limit, home))
    }
}

#[cfg(test)]
#[allow(clippy::indexing_slicing, clippy::unwrap_used)]
mod tests {
    use super::*;
    use wk_core::hook::limits::{DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_JSON_DEPTH};

    #[test]
    fn given_benign_claude_shell_when_eval_prefilter_runs_then_fast_allows() {
        let payload = br#"{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"ls -la"}}"#;
        let out = eval_prefilter(
            payload,
            PrefilterOptions {
                host: HostKind::ClaudeCode,
                late: false,
                has_task_store: false,
                is_windows: false,
                max_bytes: DEFAULT_MAX_INPUT_BYTES,
                max_depth: DEFAULT_MAX_JSON_DEPTH,
            },
        );
        assert_eq!(out["decision"], json!("fast-allow"));
        assert_eq!(out["output"], json!({}));
    }

    #[test]
    fn given_raw_git_push_when_eval_judge_runs_then_classifies_push_action() {
        let out = eval_judge(
            b"git push -f origin main",
            ShellDialect::Posix,
            DEFAULT_MAX_INPUT_BYTES,
            None,
        );
        assert_eq!(out["rawAnalysisError"], Value::Null);
        assert_eq!(out["rawActions"][0]["kind"], json!("push"));
        assert_eq!(out["rawActions"][0]["blindForce"], json!(true));
    }

    #[test]
    fn given_shell_command_when_eval_words_runs_with_spans_then_returns_segments() {
        let out = eval_words(
            b"git status | grep modified",
            ShellDialect::Posix,
            SegmentOptions {
                spans: true,
                budget: None,
            },
            DEFAULT_MAX_INPUT_BYTES,
        );
        let arr = out.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["words"], json!(["git", "status"]));
        assert_eq!(arr[0]["pipe"], json!(true));
        assert_eq!(arr[1]["words"], json!(["grep", "modified"]));
    }

    #[test]
    fn given_oversized_input_when_eval_prefilter_and_judge_run_then_limits_hold() {
        let pre = eval_prefilter(
            b"{\"a\":1}",
            PrefilterOptions {
                host: HostKind::ClaudeCode,
                late: false,
                has_task_store: false,
                is_windows: false,
                max_bytes: 2,
                max_depth: DEFAULT_MAX_JSON_DEPTH,
            },
        );
        assert_eq!(pre["decision"], json!("needs-runtime"));

        let judge = eval_judge(b"git push origin main", ShellDialect::Posix, 4, None);
        assert_eq!(judge["error"], json!("input exceeds byte limit"));
    }
}
