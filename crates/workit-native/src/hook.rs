//! Input-capped hook pre-filter and native launcher CLI surface (#1254).
//!
//! `hook prefilter` runs pure zero-I/O rules on bounded stdin.
//! `hook run` adds the launchers' filesystem state probes (`hook_state.rs`) and
//! either answers fast-allow directly or hands off to `-- <fallback-cmd...>`.

use std::env;
use std::ffi::OsString;
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};

use serde_json::{Value, json};
use wk_core::hook::delivery_verbs::{
    asked_workit_call, is_allowed_workit_command, user_only_workit_call, workit_bypass_flag,
};
use wk_core::hook::limits::{DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_JSON_DEPTH, check_json_limits};
use wk_core::hook::prefilter::{
    CallKind, HostKind, LATE_DENY_REASON, PreFilterDecision, ShellContext,
    classify_post_tool_shell, classify_pre_tool_shell, denied_unjudged, is_workit_call,
    may_run_user_only, maybe_heavy_word, mentions_guarded_store, mentions_guarded_text,
    names_ytrack, only_runtime,
};
use wk_core::hook::raw_git::{
    DirState, ExpandedArgs, RawAction, RawInvocation, raw_action, raw_invocations,
};
use wk_core::hook::shell_words::{Segment, SegmentOptions, ShellDialect, segments_of};

use crate::Failure;
use crate::hook_state::{self, HookDirs};
use crate::shell_state::{Caller, Role, answer_shell};

/// Exit code when the payload requires the full runtime.
pub const NEEDS_RUNTIME: u8 = 4;
/// Exit code when `--late` triggers an unjudged sole-gate deny.
pub const LATE_DENY: u8 = 5;
const BAD_USAGE: u8 = 2;
const COMPACT_RECORD_HEAD: &str = "## For the record ";

const PREFILTER_USAGE: &str = "usage: workit-native hook prefilter [--host claude-code|codex|antigravity] [--json] [--late] [--has-task-store] [--max-bytes N] [--max-depth N]";
const RUN_USAGE: &str = "usage: workit-native hook run [--host claude-code|codex|antigravity] [--check-only] [--json] [--max-bytes N] [--max-depth N] [-- <fallback-cmd> [args...]]";
const WORDS_USAGE: &str = "usage: workit-native hook words [--dialect posix|powershell] [--spans] [--budget N] [--max-bytes N]";
const JUDGE_USAGE: &str =
    "usage: workit-native hook judge [--dialect posix|powershell] [--max-bytes N]";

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

#[derive(Debug, Clone)]
struct RunOptions {
    host: HostKind,
    host_label: Option<&'static str>,
    check_only: bool,
    as_json: bool,
    max_bytes: usize,
    max_depth: usize,
    fallback: Vec<OsString>,
}

impl Default for RunOptions {
    fn default() -> Self {
        Self {
            host: HostKind::ClaudeCode,
            host_label: None,
            check_only: false,
            as_json: false,
            max_bytes: DEFAULT_MAX_INPUT_BYTES,
            max_depth: DEFAULT_MAX_JSON_DEPTH,
            fallback: Vec::new(),
        }
    }
}

pub fn run_prefilter(args: &[&str]) -> Result<ExitCode, Failure> {
    let Some(opts) = parse_options(args) else {
        eprintln!("{PREFILTER_USAGE}");
        return Ok(ExitCode::from(BAD_USAGE));
    };

    let limit = u64::try_from(opts.max_bytes).unwrap_or(u64::MAX);
    let mut raw = Vec::new();
    io::stdin()
        .lock()
        .take(limit.saturating_add(1))
        .read_to_end(&mut raw)?;

    if let Err(rejection) = check_json_limits(&raw, opts.max_bytes, opts.max_depth) {
        return Ok(emit_needs_runtime(
            opts.host,
            opts.as_json,
            None,
            rejection.reason(),
        ));
    }

    let Ok(payload) = serde_json::from_slice::<Value>(&raw) else {
        return Ok(emit_needs_runtime(
            opts.host,
            opts.as_json,
            None,
            "invalid_json",
        ));
    };
    if !payload.is_object() {
        return Ok(emit_needs_runtime(
            opts.host,
            opts.as_json,
            None,
            "invalid_json",
        ));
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
            return Ok(emit_late_deny(opts.host, opts.as_json, event));
        }
    }

    let decision = evaluate_pure(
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
        PreFilterDecision::FastAllow => emit_fast_allow(opts.host, opts.as_json, event),
        PreFilterDecision::NeedsRuntime(reason) => {
            emit_needs_runtime(opts.host, opts.as_json, event, reason)
        }
    })
}

pub fn run_launcher(args: &[OsString]) -> Result<ExitCode, Failure> {
    let Some(opts) = parse_run_options(args) else {
        eprintln!("{RUN_USAGE}");
        return Ok(ExitCode::from(BAD_USAGE));
    };

    let limit = u64::try_from(opts.max_bytes).unwrap_or(u64::MAX);
    let mut raw = Vec::new();
    io::stdin()
        .lock()
        .take(limit.saturating_add(1))
        .read_to_end(&mut raw)?;
    let capped = raw.len() > opts.max_bytes;

    let (event, decision) = evaluate_launcher(&opts, &raw);
    match decision {
        PreFilterDecision::FastAllow => {
            if !opts.check_only
                && event.as_deref() == Some("PreToolUse")
                && matches!(opts.host, HostKind::Codex | HostKind::Antigravity)
                && let Some(dirs) = HookDirs::from_env()
            {
                let host_label = resolved_host_label(opts.host, opts.host_label);
                hook_state::record_hook_run(&dirs.state, host_label, "PreToolUse");
            }
            Ok(emit_fast_allow(opts.host, opts.as_json, event.as_deref()))
        }
        PreFilterDecision::NeedsRuntime(reason) => {
            if opts.check_only || opts.fallback.is_empty() {
                return Ok(emit_needs_runtime(
                    opts.host,
                    opts.as_json,
                    event.as_deref(),
                    reason,
                ));
            }
            Ok(handoff_to_fallback(&opts, &raw, capped, event.as_deref()))
        }
    }
}

fn evaluate_launcher(opts: &RunOptions, raw: &[u8]) -> (Option<String>, PreFilterDecision) {
    if let Err(rejection) = check_json_limits(raw, opts.max_bytes, opts.max_depth) {
        return (None, PreFilterDecision::NeedsRuntime(rejection.reason()));
    }
    let Ok(payload) = serde_json::from_slice::<Value>(raw) else {
        return (None, PreFilterDecision::NeedsRuntime("invalid_json"));
    };
    if !payload.is_object() {
        return (None, PreFilterDecision::NeedsRuntime("invalid_json"));
    }
    let event_key = if opts.host == HostKind::Antigravity {
        "hookEventName"
    } else {
        "hook_event_name"
    };
    let event = payload
        .get(event_key)
        .and_then(Value::as_str)
        .map(str::to_owned);
    let Some(dirs) = HookDirs::from_env() else {
        return (event, PreFilterDecision::NeedsRuntime("no_home"));
    };
    if !opts.check_only {
        apply_live_side_effects(opts.host, &payload, &dirs);
    }
    let decision = evaluate_with_fs(opts.host, opts.host_label, &payload, &dirs, opts.check_only);
    if !opts.check_only && decision == PreFilterDecision::FastAllow {
        apply_fast_allow_side_effects(opts.host, opts.host_label, &payload, &dirs);
    }
    (event, decision)
}

fn resolved_host_label(host: HostKind, explicit: Option<&'static str>) -> &'static str {
    explicit.unwrap_or_else(|| match host {
        HostKind::Codex => {
            if env::var("CODEX_INTERNAL_ORIGINATOR_OVERRIDE")
                .ok()
                .as_deref()
                == Some("Codex Desktop")
                || env::var_os("CODEX_ELECTRON_RESOURCES_PATH").is_some_and(|v| !v.is_empty())
            {
                "codex_desktop"
            } else {
                "codex_cli"
            }
        }
        HostKind::Antigravity => {
            if env::var("T3CODE_THREAD_ID")
                .ok()
                .is_some_and(|v| !v.trim().is_empty())
            {
                "antigravity_t3"
            } else {
                "antigravity_cli"
            }
        }
        HostKind::ClaudeCode => "claude_code",
    })
}

fn apply_fast_allow_side_effects(
    host: HostKind,
    host_label: Option<&'static str>,
    payload: &Value,
    dirs: &HookDirs,
) {
    let label = resolved_host_label(host, host_label);
    if host == HostKind::Antigravity {
        if payload.get("hookEventName").and_then(Value::as_str) == Some("Stop") {
            let (lead_id, agent_id) = antigravity_session_ids(payload);
            if let Some(target) = agent_id.as_deref().or(lead_id.as_deref()) {
                hook_state::end_live_session(&dirs.state, target);
            }
            if let Some(lead) = lead_id.as_deref() {
                if let Some(aid) = agent_id.as_deref() {
                    hook_state::stamp_subagent_idle(&dirs.state, lead, aid, None);
                } else {
                    hook_state::stamp_lead_idle(&dirs.state, lead);
                }
            }
        }
        return;
    }
    let event = payload.get("hook_event_name").and_then(Value::as_str);
    let session = payload
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let agent = payload
        .get("agent_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    match event {
        Some("SubagentStop") => {
            if let Some(aid) = agent {
                if let Some(ses) = session {
                    if host == HostKind::Codex {
                        let cwd =
                            Path::new(payload.get("cwd").and_then(Value::as_str).unwrap_or("."));
                        hook_state::settle_judge_for_host(cwd, label, ses, aid);
                        hook_state::stamp_subagent_idle(&dirs.state, ses, aid, None);
                    }
                    let sub_ses = hook_state::subagent_session_id(ses, aid);
                    hook_state::end_live_session(&dirs.state, &sub_ses);
                }
                hook_state::end_live_session(&dirs.state, aid);
            }
        }
        Some("SessionEnd" | "Stop") => {
            if let Some(target) = agent.or(session) {
                hook_state::end_live_session(&dirs.state, target);
            }
            if let Some(ses) = session {
                if let Some(aid) = agent {
                    hook_state::stamp_subagent_idle(&dirs.state, ses, aid, None);
                } else {
                    hook_state::stamp_lead_idle(&dirs.state, ses);
                }
            }
        }
        _ => {}
    }
}

fn apply_live_side_effects(host: HostKind, payload: &Value, dirs: &HookDirs) {
    if host == HostKind::ClaudeCode {
        let event = payload.get("hook_event_name").and_then(Value::as_str);
        let session = payload
            .get("session_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let agent = payload
            .get("agent_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        if event == Some("SubagentStop")
            && let (Some(ses), Some(aid)) = (session, agent)
        {
            let cwd = Path::new(payload.get("cwd").and_then(Value::as_str).unwrap_or("."));
            hook_state::settle_judge(cwd, ses, aid);
            let bg = payload.get("background_tasks").and_then(Value::as_array);
            hook_state::stamp_subagent_idle(&dirs.state, ses, aid, bg.map(Vec::as_slice));
        } else if event == Some("PreToolUse")
            && let (Some(ses), Some(aid)) = (session, agent)
            && matches!(
                payload.get("tool_name").and_then(Value::as_str),
                Some("Agent" | "Task")
            )
        {
            hook_state::stamp_subagent_maybe(&dirs.state, ses, aid);
        }
    }
    maybe_drop_post_tool_stamps(host, payload, dirs);
}

fn maybe_drop_post_tool_stamps(host: HostKind, payload: &Value, dirs: &HookDirs) {
    match host {
        HostKind::ClaudeCode => {
            if payload.get("hook_event_name").and_then(Value::as_str) != Some("PostToolUse") {
                return;
            }
            let Some(input) = payload.get("tool_input") else {
                return;
            };
            if input.get("run_in_background").and_then(Value::as_bool) == Some(true) {
                return;
            }
            let Some(command) = input.get("command").and_then(Value::as_str) else {
                return;
            };
            let (Some(ses), Some(use_id)) = (
                payload
                    .get("session_id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty()),
                payload
                    .get("tool_use_id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty()),
            ) else {
                return;
            };
            if is_workit_call(command) && !hook_state::has_background_ampersand(command) {
                hook_state::drop_post_tool_stamps(&dirs.state, ses, use_id);
            }
        }
        HostKind::Codex | HostKind::Antigravity => {
            let event = payload
                .get("hook_event_name")
                .or_else(|| payload.get("hookEventName"))
                .and_then(Value::as_str);
            if event != Some("PostToolUse") {
                return;
            }
            let command = if host == HostKind::Codex {
                extract_command(HostKind::Codex, payload.get("tool_input"))
            } else {
                extract_command(
                    HostKind::Antigravity,
                    payload.get("toolCall").and_then(|tc| tc.get("args")),
                )
            };
            let Some(command) = command else {
                return;
            };
            let thread = payload
                .get("agent_id")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    payload
                        .get("session_id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                })
                .or_else(|| {
                    payload
                        .get("conversationId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                });
            let use_id = payload
                .get("tool_use_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    payload
                        .get("toolCall")
                        .and_then(|tc| tc.get("id"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                });
            let (Some(thread), Some(use_id)) = (thread, use_id) else {
                return;
            };
            if is_workit_call(&command) && !hook_state::has_background_ampersand(&command) {
                hook_state::drop_post_tool_stamps(&dirs.state, thread, use_id);
            }
        }
    }
}

fn evaluate_with_fs(
    host: HostKind,
    host_label: Option<&'static str>,
    payload: &Value,
    dirs: &HookDirs,
    check_only: bool,
) -> PreFilterDecision {
    if host == HostKind::Antigravity {
        return evaluate_antigravity_with_fs(host_label, payload, dirs, check_only);
    }
    let event = payload.get("hook_event_name").and_then(Value::as_str);
    let tool_name = payload.get("tool_name").and_then(Value::as_str);
    let session_id = payload
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let agent_id = payload
        .get("agent_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let agent_type = payload.get("agent_type").and_then(Value::as_str);
    let tool_input = payload.get("tool_input");
    let tool_response = payload.get("tool_response");
    let cwd_raw = payload.get("cwd").and_then(Value::as_str);

    match event {
        Some("StopFailure") if host == HostKind::ClaudeCode => {
            if agent_id.is_none() {
                PreFilterDecision::FastAllow
            } else {
                PreFilterDecision::NeedsRuntime("subagent_stop_failure")
            }
        }
        Some("SubagentStop") if matches!(host, HostKind::ClaudeCode | HostKind::Codex) => {
            let last_msg = payload
                .get("last_assistant_message")
                .and_then(Value::as_str);
            if last_msg.is_some_and(hook_state::has_limit_hint) {
                PreFilterDecision::NeedsRuntime("subagent_limit_hint")
            } else {
                PreFilterDecision::FastAllow
            }
        }
        Some("PreCompact") if host == HostKind::ClaudeCode => {
            let cwd = PathBuf::from(cwd_raw.unwrap_or("."));
            let is_asked = payload
                .get("custom_instructions")
                .and_then(Value::as_str)
                .is_some_and(|s| s.contains(COMPACT_RECORD_HEAD));
            if is_asked
                || (hook_state::git_store_dir(&cwd).is_none()
                    && !hook_state::has_task_store(&cwd, &dirs.state))
            {
                PreFilterDecision::FastAllow
            } else {
                PreFilterDecision::NeedsRuntime("pre_compact")
            }
        }
        Some("PostCompact") if host == HostKind::ClaudeCode => {
            let cwd = PathBuf::from(cwd_raw.unwrap_or("."));
            if !hook_state::has_compact_mark(&cwd, "claude_code", session_id) {
                PreFilterDecision::FastAllow
            } else {
                PreFilterDecision::NeedsRuntime("post_compact")
            }
        }
        Some("SessionEnd") if host == HostKind::ClaudeCode => {
            let reason = payload.get("reason").and_then(Value::as_str);
            let is_host_end = matches!(reason, Some("logout" | "prompt_input_exit" | "other"));
            let is_lead = agent_id.is_none()
                && session_id.is_some_and(|s| !s.contains(':') && !s.contains("-w-"));
            if is_host_end && is_lead {
                return PreFilterDecision::NeedsRuntime("session_end_teardown");
            }
            if hook_state::has_helper_agents_at_work(&dirs.state, session_id) {
                return PreFilterDecision::NeedsRuntime("helper_agents");
            }
            if hook_state::auto_gc_due(&dirs.state) {
                return PreFilterDecision::NeedsRuntime("auto_gc_due");
            }
            PreFilterDecision::FastAllow
        }
        Some("Stop") if matches!(host, HostKind::ClaudeCode | HostKind::Codex) => {
            if host == HostKind::Codex && cwd_raw.is_none() {
                return PreFilterDecision::NeedsRuntime("no_cwd");
            }
            let cwd = PathBuf::from(cwd_raw.unwrap_or("."));
            let label = resolved_host_label(host, host_label);
            if hook_state::away_pending(&dirs.state, Some(&cwd), label, session_id, agent_id) {
                return PreFilterDecision::NeedsRuntime("away_pending");
            }
            if hook_state::auto_gc_due(&dirs.state) {
                return PreFilterDecision::NeedsRuntime("auto_gc_due");
            }
            let has_background = payload
                .get("background_tasks")
                .and_then(Value::as_array)
                .is_some_and(|tasks| !tasks.is_empty());
            if has_background {
                return PreFilterDecision::NeedsRuntime("background_tasks");
            }
            let no_transcript = payload
                .get("transcript_path")
                .and_then(Value::as_str)
                .is_none_or(|s| s.trim().is_empty());
            if host == HostKind::ClaudeCode {
                if hook_state::has_helper_agents_at_work(&dirs.state, session_id) {
                    return PreFilterDecision::NeedsRuntime("helper_agents");
                }
                if hook_state::has_pending_inline_asks(&dirs.state) {
                    return PreFilterDecision::NeedsRuntime("inline_asks");
                }
                if !no_transcript
                    && [
                        "model-limits.jsonl",
                        "model-limits.jsonl.old",
                        "model-limits.json",
                    ]
                    .iter()
                    .any(|f| dirs.state.join(f).exists())
                {
                    return PreFilterDecision::NeedsRuntime("model_limits");
                }
            }
            let stop_hook_active = payload
                .get("stop_hook_active")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let outside_workspace = hook_state::git_store_dir(&cwd).is_none()
                && !hook_state::has_task_store(&cwd, &dirs.state);
            let no_last_msg = payload
                .get("last_assistant_message")
                .and_then(Value::as_str)
                .is_none_or(|s| s.trim().is_empty());
            let answer_safe = outside_workspace
                || (no_last_msg && (host != HostKind::ClaudeCode || no_transcript));
            if answer_safe && (stop_hook_active || agent_id.is_some() || outside_workspace) {
                PreFilterDecision::FastAllow
            } else {
                PreFilterDecision::NeedsRuntime("stop_control")
            }
        }
        Some("PostToolUse") => {
            let Some(tool) = tool_name else {
                return PreFilterDecision::NeedsRuntime("no_tool_name");
            };
            if host == HostKind::Codex && cwd_raw.is_none() {
                return PreFilterDecision::NeedsRuntime("no_cwd");
            }
            if host == HostKind::ClaudeCode {
                if tool == "AskUserQuestion" {
                    return PreFilterDecision::NeedsRuntime("question_post");
                }
                if tool == "TaskStop" {
                    let task_type = tool_response
                        .and_then(|resp| resp.get("task_type"))
                        .and_then(Value::as_str);
                    return if task_type == Some("local_agent") {
                        PreFilterDecision::NeedsRuntime("local_agent_stop")
                    } else {
                        PreFilterDecision::FastAllow
                    };
                }
                if !matches!(tool, "Bash" | "PowerShell") {
                    return PreFilterDecision::FastAllow;
                }
            }
            if host == HostKind::Codex && !is_codex_shell(Some(tool)) {
                return PreFilterDecision::FastAllow;
            }
            let Some(command) = extract_command(host, tool_input) else {
                return PreFilterDecision::NeedsRuntime("no_command");
            };
            if check_only && is_workit_call(&command) {
                return PreFilterDecision::NeedsRuntime("drop_stamps");
            }
            classify_post_tool_shell(host, &command)
        }
        Some("PreToolUse") => {
            let Some(tool) = tool_name else {
                return PreFilterDecision::NeedsRuntime("no_tool_name");
            };
            if host == HostKind::Codex && cwd_raw.is_none() {
                return PreFilterDecision::NeedsRuntime("no_cwd");
            }
            let cwd = PathBuf::from(cwd_raw.unwrap_or("."));
            let plugin_root = env::var_os("WORKIT_PLUGIN_ROOT")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from);
            if host == HostKind::ClaudeCode
                && agent_id.is_none()
                && hook_state::stale_unannounced(&dirs.state, plugin_root.as_deref(), session_id)
            {
                return PreFilterDecision::NeedsRuntime("stale_plugin");
            }
            if let Some(input) = tool_input {
                let serialized = input.to_string();
                if names_guarded(
                    &serialized,
                    matches!(tool, "Bash") || is_codex_shell(Some(tool)),
                    dirs,
                ) {
                    return PreFilterDecision::NeedsRuntime("guarded_mention");
                }
            }
            if hook_state::standing_pending(&cwd, session_id, agent_id) {
                return PreFilterDecision::NeedsRuntime("standing_pending");
            }
            if hook_state::proc_notice_pending(&dirs.state, session_id) {
                return PreFilterDecision::NeedsRuntime("proc_notice");
            }
            if hook_state::auto_gc_notice_pending(&dirs.state) {
                return PreFilterDecision::NeedsRuntime("auto_gc_notice");
            }
            if hook_state::away_pending(
                &dirs.state,
                Some(&cwd),
                resolved_host_label(host, host_label),
                session_id,
                agent_id,
            ) {
                return PreFilterDecision::NeedsRuntime("away_pending");
            }
            if hook_state::stamped_idle(&dirs.state, session_id, agent_id) {
                return PreFilterDecision::NeedsRuntime("stamped_idle");
            }
            // The judge writes an agent's first stamp, which says that it is at work.
            if let (Some(session), Some(_)) = (session_id, agent_id)
                && !hook_state::activity_file(&dirs.state, session, agent_id).exists()
            {
                return PreFilterDecision::NeedsRuntime("agent_unstamped");
            }
            if host == HostKind::ClaudeCode
                && let Some(aid) = agent_id
                && !hook_state::agent_placed(&dirs.state, session_id, aid)
            {
                return PreFilterDecision::NeedsRuntime("agent_unplaced");
            }
            match host {
                HostKind::ClaudeCode => evaluate_claude_pre_tool(
                    tool, tool_input, &cwd, dirs, session_id, agent_id, agent_type,
                ),
                HostKind::Codex => evaluate_codex_pre_tool(
                    tool, tool_input, &cwd, dirs, session_id, agent_id, agent_type,
                ),
                HostKind::Antigravity => PreFilterDecision::NeedsRuntime("other_event"),
            }
        }
        _ => PreFilterDecision::NeedsRuntime("other_event"),
    }
}

fn antigravity_session_ids(payload: &Value) -> (Option<String>, Option<String>) {
    let conversation_id = payload
        .get("conversationId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let root_id = env::var("ANTIGRAVITY_ROOT_CONVERSATION_ID")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    match (root_id.as_deref(), conversation_id) {
        (Some(root), Some(conv)) if root != conv => (Some(root.to_owned()), Some(conv.to_owned())),
        _ => {
            let explicit_agent = payload
                .get("agent_id")
                .or_else(|| payload.get("agentId"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            (conversation_id.map(str::to_owned), explicit_agent)
        }
    }
}

fn evaluate_antigravity_with_fs(
    host_label: Option<&'static str>,
    payload: &Value,
    dirs: &HookDirs,
    check_only: bool,
) -> PreFilterDecision {
    let event = payload.get("hookEventName").and_then(Value::as_str);
    let cwd_raw = payload
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let t3_thread_id = env::var("T3CODE_THREAD_ID")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let is_t3_subagent = t3_thread_id
        .as_deref()
        .is_some_and(|s| s.starts_with("thread:delegated-task:"));
    let is_t3_lead = t3_thread_id.is_some() && !is_t3_subagent;
    let (lead_owned, agent_owned) = antigravity_session_ids(payload);
    let lead_id = lead_owned.as_deref();
    let agent_id = agent_owned.as_deref();
    let ag_label = resolved_host_label(HostKind::Antigravity, host_label);
    let agent_type = payload
        .get("agent_type")
        .or_else(|| payload.get("agentType"))
        .and_then(Value::as_str);
    let tool_call = payload.get("toolCall");
    let tool_name = tool_call
        .and_then(|tc| tc.get("name"))
        .and_then(Value::as_str);
    let tool_input = tool_call.and_then(|tc| tc.get("args"));

    match event {
        Some("PreInvocation") => {
            let invocation_num = payload.get("invocationNum").and_then(Value::as_f64);
            if !invocation_num.is_some_and(|n| n.is_finite() && n > 0.0) {
                return PreFilterDecision::NeedsRuntime("pre_invocation");
            }
            if is_t3_subagent {
                return PreFilterDecision::NeedsRuntime("t3_subagent");
            }
            if let Some(cwd) = cwd_raw
                && lead_id.is_some()
                && hook_state::standing_pending(Path::new(cwd), lead_id, agent_id)
            {
                return PreFilterDecision::NeedsRuntime("standing_pending");
            }
            if lead_id.is_some() && hook_state::proc_notice_pending(&dirs.state, lead_id) {
                return PreFilterDecision::NeedsRuntime("proc_notice");
            }
            if hook_state::auto_gc_notice_pending(&dirs.state) {
                return PreFilterDecision::NeedsRuntime("auto_gc_notice");
            }
            if hook_state::away_pending(
                &dirs.state,
                cwd_raw.map(Path::new),
                ag_label,
                lead_id,
                agent_id,
            ) {
                return PreFilterDecision::NeedsRuntime("away_pending");
            }
            PreFilterDecision::FastAllow
        }
        Some("PostInvocation") => {
            if is_t3_subagent {
                return PreFilterDecision::NeedsRuntime("t3_subagent");
            }
            let Some(cwd_str) = cwd_raw else {
                return PreFilterDecision::NeedsRuntime("no_cwd");
            };
            let cwd = Path::new(cwd_str);
            if lead_id.is_some() && hook_state::stamped_idle(&dirs.state, lead_id, agent_id) {
                return PreFilterDecision::NeedsRuntime("stamped_idle");
            }
            if lead_id.is_some() && hook_state::standing_pending(cwd, lead_id, agent_id) {
                return PreFilterDecision::NeedsRuntime("standing_pending");
            }
            if lead_id.is_some() && hook_state::proc_notice_pending(&dirs.state, lead_id) {
                return PreFilterDecision::NeedsRuntime("proc_notice");
            }
            if hook_state::auto_gc_notice_pending(&dirs.state) {
                return PreFilterDecision::NeedsRuntime("auto_gc_notice");
            }
            if hook_state::away_pending(&dirs.state, Some(cwd), ag_label, lead_id, agent_id) {
                return PreFilterDecision::NeedsRuntime("away_pending");
            }
            PreFilterDecision::FastAllow
        }
        Some("Stop") => {
            let Some(cwd_str) = cwd_raw else {
                return PreFilterDecision::NeedsRuntime("no_cwd");
            };
            if payload.get("fullyIdle").and_then(Value::as_bool) == Some(false) {
                return PreFilterDecision::NeedsRuntime("background_tasks");
            }
            if is_t3_subagent {
                return PreFilterDecision::NeedsRuntime("t3_subagent");
            }
            if is_t3_lead {
                return PreFilterDecision::NeedsRuntime("t3_lead_stop");
            }
            let cwd = Path::new(cwd_str);
            if hook_state::away_pending(&dirs.state, Some(cwd), ag_label, lead_id, agent_id) {
                return PreFilterDecision::NeedsRuntime("away_pending");
            }
            if hook_state::auto_gc_due(&dirs.state) {
                return PreFilterDecision::NeedsRuntime("auto_gc_due");
            }
            let continuation_active = payload
                .get("continuationActive")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let outside_workspace = hook_state::git_store_dir(cwd).is_none()
                && !hook_state::has_task_store(cwd, &dirs.state);
            let no_last_msg = payload
                .get("lastAssistantMessage")
                .or_else(|| payload.get("last_assistant_message"))
                .and_then(Value::as_str)
                .is_none_or(|s| s.trim().is_empty());
            if (outside_workspace || no_last_msg)
                && (continuation_active || agent_id.is_some() || outside_workspace)
            {
                PreFilterDecision::FastAllow
            } else {
                PreFilterDecision::NeedsRuntime("stop_control")
            }
        }
        Some("PostToolUse") => {
            if cwd_raw.is_none() {
                return PreFilterDecision::NeedsRuntime("no_cwd");
            }
            let Some(tool) = tool_name else {
                return PreFilterDecision::NeedsRuntime("no_tool_name");
            };
            if is_antigravity_always_runtime(tool) {
                return PreFilterDecision::NeedsRuntime("runtime_tool");
            }
            if !is_antigravity_shell(Some(tool)) {
                return PreFilterDecision::FastAllow;
            }
            let Some(command) = extract_command(HostKind::Antigravity, tool_input) else {
                return PreFilterDecision::NeedsRuntime("no_command");
            };
            if check_only && is_workit_call(&command) {
                return PreFilterDecision::NeedsRuntime("drop_stamps");
            }
            classify_post_tool_shell(HostKind::Antigravity, &command)
        }
        Some("PreToolUse") => {
            let Some(cwd_str) = cwd_raw else {
                return PreFilterDecision::NeedsRuntime("no_cwd");
            };
            let Some(tool) = tool_name else {
                return PreFilterDecision::NeedsRuntime("no_tool_name");
            };
            if lead_id.is_some() && hook_state::stamped_idle(&dirs.state, lead_id, agent_id) {
                return PreFilterDecision::NeedsRuntime("stamped_idle");
            }
            if let Some(input) = tool_input {
                let serialized = input.to_string();
                if names_guarded(&serialized, is_antigravity_shell(Some(tool)), dirs) {
                    return PreFilterDecision::NeedsRuntime("guarded_mention");
                }
            }
            if is_antigravity_always_runtime(tool) {
                return PreFilterDecision::NeedsRuntime("runtime_tool");
            }
            if is_antigravity_write(tool) {
                return PreFilterDecision::NeedsRuntime("write_tool");
            }
            if !is_antigravity_shell(Some(tool)) {
                return PreFilterDecision::FastAllow;
            }
            let Some(command) = extract_command(HostKind::Antigravity, tool_input) else {
                return PreFilterDecision::NeedsRuntime("no_command");
            };
            if agent_id.is_some() || is_t3_subagent {
                return PreFilterDecision::NeedsRuntime("subagent");
            }
            let cwd = Path::new(cwd_str);
            let Some(patterns) = hook_state::extra_heavy_patterns(cwd, &dirs.state) else {
                return PreFilterDecision::NeedsRuntime("heavy_config_error");
            };
            let pattern_refs: Vec<&str> = patterns.iter().map(String::as_str).collect();
            let ctx = ShellContext {
                host: HostKind::Antigravity,
                command: &command,
                agent_id_present: false,
                agent_type,
                has_task_store: hook_state::has_task_store(cwd, &dirs.state),
                has_youtrack_config: hook_state::has_youtrack_config(dirs),
                is_windows: cfg!(windows),
                is_powershell: false,
                extra_heavy_patterns: &pattern_refs,
            };
            // Any other sign of an agent is worked out by the TypeScript judge.
            let caller = lead_id
                .filter(|_| {
                    payload.get("agent_id").or(payload.get("agentId")).is_none()
                        && !is_t3_lead
                        && !is_argv(HostKind::Antigravity, tool_input)
                })
                .map(|session| Caller {
                    session,
                    agent: None,
                    role: Role::Free,
                });
            judge_shell(&ctx, cwd, dirs, caller.as_ref())
        }
        _ => PreFilterDecision::NeedsRuntime("other_event"),
    }
}

fn evaluate_claude_pre_tool(
    tool: &str,
    tool_input: Option<&Value>,
    cwd: &Path,
    dirs: &HookDirs,
    session_id: Option<&str>,
    agent_id: Option<&str>,
    agent_type: Option<&str>,
) -> PreFilterDecision {
    if matches!(tool, "Bash" | "PowerShell") {
        let Some(command) = extract_command(HostKind::ClaudeCode, tool_input) else {
            return PreFilterDecision::NeedsRuntime("no_command");
        };
        if is_workit_call(&command)
            && (agent_id.is_some() || hook_state::agent_stamp_pending(&dirs.state, session_id))
        {
            return PreFilterDecision::NeedsRuntime("workit_call");
        }
        let Some(patterns) = hook_state::extra_heavy_patterns(cwd, &dirs.state) else {
            return PreFilterDecision::NeedsRuntime("heavy_config_error");
        };
        let pattern_refs: Vec<&str> = patterns.iter().map(String::as_str).collect();
        let ctx = ShellContext {
            host: HostKind::ClaudeCode,
            command: &command,
            agent_id_present: agent_id.is_some(),
            agent_type,
            has_task_store: hook_state::has_task_store(cwd, &dirs.state),
            has_youtrack_config: hook_state::has_youtrack_config(dirs),
            is_windows: cfg!(windows),
            is_powershell: tool == "PowerShell",
            extra_heavy_patterns: &pattern_refs,
        };
        let caller = caller_of(session_id, agent_id, agent_type, "workit:");
        return judge_shell(&ctx, cwd, dirs, caller.as_ref());
    }

    if matches!(tool, "Agent" | "Task") {
        if agent_id.is_some() {
            return PreFilterDecision::NeedsRuntime("subagent_spawn_stamp");
        }
        let Some(spawn) = tool_input.and_then(Value::as_object) else {
            return PreFilterDecision::NeedsRuntime("agent_model");
        };
        if spawn.get("isolation").is_some_and(|v| !v.is_null()) {
            return PreFilterDecision::NeedsRuntime("spawn_isolation");
        }
        if hook_state::helper_waits(cwd) {
            return PreFilterDecision::NeedsRuntime("helper_waits");
        }
        if spawn.get("subagent_type").and_then(Value::as_str) == Some("workit:implementer") {
            let has_worktree = spawn
                .get("prompt")
                .and_then(Value::as_str)
                .is_some_and(has_valid_worktree_line);
            if !has_worktree {
                return PreFilterDecision::NeedsRuntime("implementer_brief");
            }
        }
        let has_model = spawn
            .get("model")
            .and_then(Value::as_str)
            .is_some_and(|m| !m.trim().is_empty());
        if has_model && !hook_state::role_models_configured(&dirs.config) {
            return PreFilterDecision::FastAllow;
        }
        return PreFilterDecision::NeedsRuntime("agent_model");
    }

    if matches!(tool, "Edit" | "Write" | "MultiEdit" | "NotebookEdit") {
        let confined = matches!(
            agent_type,
            Some("workit:implementer" | "workit:verifier" | "workit:reviewer")
        );
        if confined || cfg!(windows) || hook_state::has_task_store(cwd, &dirs.state) {
            return PreFilterDecision::NeedsRuntime("write_gate");
        }
        let files = tool_input.into_iter().flat_map(|input| {
            ["file_path", "notebook_path"]
                .into_iter()
                .filter_map(|key| input.get(key).and_then(Value::as_str))
                .filter(|path| !path.is_empty())
        });
        for file in files {
            if hook_state::file_reaches(file, cwd, dirs)
                || hook_state::may_reach_shell(file, cwd, dirs)
            {
                return PreFilterDecision::NeedsRuntime("write_reach");
            }
        }
        return PreFilterDecision::FastAllow;
    }

    if is_antigravity_write(tool) {
        return PreFilterDecision::NeedsRuntime("write_gate");
    }
    if tool == "Skill" {
        return PreFilterDecision::NeedsRuntime("skill_tool");
    }
    if tool == "AskUserQuestion" {
        return PreFilterDecision::NeedsRuntime("question_tool");
    }

    PreFilterDecision::FastAllow
}

fn evaluate_codex_pre_tool(
    tool: &str,
    tool_input: Option<&Value>,
    cwd: &Path,
    dirs: &HookDirs,
    session_id: Option<&str>,
    agent_id: Option<&str>,
    agent_type: Option<&str>,
) -> PreFilterDecision {
    let normalized: String = tool
        .to_ascii_lowercase()
        .chars()
        .filter(|c| !matches!(c, '_' | '-'))
        .collect();
    if matches!(normalized.as_str(), "applypatch" | "edit" | "write") {
        return PreFilterDecision::NeedsRuntime("write_tool");
    }
    let role = role_of(agent_type, "workit-");
    if !is_codex_shell(Some(tool)) {
        return if role == Role::Free {
            PreFilterDecision::FastAllow
        } else {
            PreFilterDecision::NeedsRuntime("confined")
        };
    }
    let Some(command) = extract_command(HostKind::Codex, tool_input) else {
        return PreFilterDecision::NeedsRuntime("no_command");
    };
    let Some(patterns) = hook_state::extra_heavy_patterns(cwd, &dirs.state) else {
        return PreFilterDecision::NeedsRuntime("heavy_config_error");
    };
    let pattern_refs: Vec<&str> = patterns.iter().map(String::as_str).collect();
    let ctx = ShellContext {
        host: HostKind::Codex,
        command: &command,
        agent_id_present: agent_id.is_some(),
        agent_type,
        has_task_store: hook_state::has_task_store(cwd, &dirs.state),
        has_youtrack_config: hook_state::has_youtrack_config(dirs),
        is_windows: cfg!(windows),
        is_powershell: false,
        extra_heavy_patterns: &pattern_refs,
    };
    let caller = caller_of(session_id, agent_id, agent_type, "workit-")
        .filter(|_| !is_argv(HostKind::Codex, tool_input));
    judge_shell(&ctx, cwd, dirs, caller.as_ref())
}

/// Who runs a command, when the payload says it in full: an agent type without an agent's
/// id is somebody the TypeScript judge has to tell.
fn caller_of<'a>(
    session: Option<&'a str>,
    agent: Option<&'a str>,
    agent_type: Option<&str>,
    prefix: &str,
) -> Option<Caller<'a>> {
    let known = agent.is_some() || agent_type.is_none();
    session.filter(|_| known).map(|session| Caller {
        session,
        agent,
        role: role_of(agent_type, prefix),
    })
}

fn role_of(agent_type: Option<&str>, prefix: &str) -> Role {
    match agent_type.and_then(|name| name.strip_prefix(prefix)) {
        Some("implementer") => Role::Implementer,
        Some("verifier" | "reviewer") => Role::Judge,
        _ => Role::Free,
    }
}

/// Whether a tool call names what only the TypeScript judge may answer for. A shell command
/// that names the state dir alone is read (`judge_shell`): worktrees are kept there.
fn names_guarded(input: &str, is_shell: bool, dirs: &HookDirs) -> bool {
    mentions_guarded_store(input)
        || hook_state::mentions_config_dirs(input, dirs)
        || (!is_shell
            && (mentions_guarded_text(input) || hook_state::mentions_guarded_dirs(input, dirs)))
}

/// The answer to one shell command: silence for what is known in full (`shell_state.rs`),
/// and the TypeScript judge for the rest. Windows and PowerShell have no reader yet, only
/// a look at the words.
fn judge_shell(
    ctx: &ShellContext<'_>,
    cwd: &Path,
    dirs: &HookDirs,
    caller: Option<&Caller<'_>>,
) -> PreFilterDecision {
    if ctx.is_windows || ctx.is_powershell {
        let looked = classify_pre_tool_shell(ctx);
        let reaches = hook_state::mentions_guarded_dirs(ctx.command, dirs)
            || hook_state::may_reach_shell(ctx.command, cwd, dirs);
        return if looked == PreFilterDecision::FastAllow && reaches {
            PreFilterDecision::NeedsRuntime("write_reach")
        } else {
            looked
        };
    }
    let Some(caller) = caller else {
        return PreFilterDecision::NeedsRuntime("caller_unsure");
    };
    // The reader follows a `cd` from here.
    if !cwd.is_absolute() || !cwd.is_dir() {
        return PreFilterDecision::NeedsRuntime("no_cwd");
    }
    if let Some(reason) = only_runtime(ctx) {
        return PreFilterDecision::NeedsRuntime(reason);
    }
    match answer_shell(ctx.command, cwd, dirs, caller, ctx.extra_heavy_patterns) {
        Ok(()) => PreFilterDecision::FastAllow,
        Err(doubt) => PreFilterDecision::NeedsRuntime(doubt),
    }
}

fn has_valid_worktree_line(prompt: &str) -> bool {
    for line in prompt.lines() {
        let Some(rest) = line.strip_prefix("WORKTREE:") else {
            continue;
        };
        let value = rest.trim_start_matches([' ', '\t']);
        if !value.is_empty() && !value.contains("not made yet") {
            return true;
        }
    }
    false
}

fn handoff_to_fallback(
    opts: &RunOptions,
    raw: &[u8],
    capped: bool,
    event: Option<&str>,
) -> ExitCode {
    let Some((program, args)) = opts.fallback.split_first() else {
        return ExitCode::from(NEEDS_RUNTIME);
    };
    let mut child = match Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            eprintln!("[workit] native hook fallback failed to start: {error}");
            return emit_fast_allow(opts.host, false, event);
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        let wrote = stdin.write_all(raw);
        if wrote.is_ok() && capped {
            if let Err(err) = io::copy(&mut io::stdin().lock(), &mut stdin)
                && err.kind() != ErrorKind::BrokenPipe
            {
                eprintln!("[workit] native hook fallback stdin copy error: {err}");
            }
        } else if let Err(err) = wrote
            && err.kind() != ErrorKind::BrokenPipe
        {
            eprintln!("[workit] native hook fallback stdin error: {err}");
        }
    }
    match child.wait() {
        Ok(status) => status
            .code()
            .and_then(|c| u8::try_from(c).ok())
            .map_or(ExitCode::FAILURE, ExitCode::from),
        Err(error) => {
            eprintln!("[workit] native hook fallback wait failed: {error}");
            emit_fast_allow(opts.host, false, event)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn evaluate_pure(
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
                        has_youtrack_config: true,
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

fn command_of(host: HostKind, tool_input: Option<&Value>) -> Option<&Value> {
    let input = tool_input?;
    match host {
        HostKind::Antigravity => input
            .get("CommandLine")
            .or_else(|| input.get("commandLine"))
            .or_else(|| input.get("command")),
        HostKind::ClaudeCode | HostKind::Codex => input.get("command"),
    }
}

/// Whether the command is a list of words, whose quoting `extract_command` loses.
fn is_argv(host: HostKind, tool_input: Option<&Value>) -> bool {
    command_of(host, tool_input).is_some_and(Value::is_array)
}

fn extract_command(host: HostKind, tool_input: Option<&Value>) -> Option<String> {
    let command = command_of(host, tool_input)?;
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

fn emit_fast_allow(host: HostKind, as_json: bool, event: Option<&str>) -> ExitCode {
    let silent_compact =
        host == HostKind::ClaudeCode && matches!(event, Some("PreCompact" | "PostCompact"));
    let output = match host {
        HostKind::ClaudeCode | HostKind::Antigravity => json!({}),
        HostKind::Codex => {
            if matches!(event, Some("Stop" | "SubagentStop") | None) {
                json!({})
            } else {
                json!({
                    "hookSpecificOutput": {
                        "hookEventName": event.unwrap_or("PreToolUse"),
                    }
                })
            }
        }
    };
    if as_json {
        let report = json!({
            "decision": "fast-allow",
            "host": host_name(host),
            "event": event,
            "output": output,
        });
        println!("{report}");
    } else if !silent_compact {
        println!("{output}");
    }
    ExitCode::SUCCESS
}

fn emit_needs_runtime(
    host: HostKind,
    as_json: bool,
    event: Option<&str>,
    reason: &str,
) -> ExitCode {
    if as_json {
        let report = json!({
            "decision": "needs-runtime",
            "host": host_name(host),
            "event": event,
            "reason": reason,
        });
        println!("{report}");
    }
    ExitCode::from(NEEDS_RUNTIME)
}

fn emit_late_deny(host: HostKind, as_json: bool, event: Option<&str>) -> ExitCode {
    let output = match host {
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
    if as_json {
        let report = json!({
            "decision": "late-deny",
            "host": host_name(host),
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

fn parse_run_options(args: &[OsString]) -> Option<RunOptions> {
    let mut opts = RunOptions::default();
    let mut i = 0;
    while let Some(raw) = args.get(i) {
        if raw == "--" {
            let rest = args.get(i + 1..)?;
            if rest.is_empty() {
                return None;
            }
            opts.fallback = rest.to_vec();
            break;
        }
        let arg = raw.to_str()?;
        match arg {
            "--check-only" => opts.check_only = true,
            "--json" => opts.as_json = true,
            "--host" => {
                i += 1;
                let (kind, label) = parse_host_with_label(args.get(i)?.to_str()?)?;
                opts.host = kind;
                opts.host_label = label;
            }
            "--max-bytes" => {
                i += 1;
                opts.max_bytes = args.get(i)?.to_str()?.parse().ok()?;
            }
            "--max-depth" => {
                i += 1;
                opts.max_depth = args.get(i)?.to_str()?.parse().ok()?;
            }
            _ if arg.starts_with("--host=") => {
                let (kind, label) = parse_host_with_label(arg.strip_prefix("--host=")?)?;
                opts.host = kind;
                opts.host_label = label;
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
    if opts.check_only && !opts.fallback.is_empty() {
        return None;
    }
    Some(opts)
}

fn parse_host(name: &str) -> Option<HostKind> {
    parse_host_with_label(name).map(|(kind, _)| kind)
}

fn parse_host_with_label(name: &str) -> Option<(HostKind, Option<&'static str>)> {
    match name {
        "claude-code" | "claude_code" => Some((HostKind::ClaudeCode, Some("claude_code"))),
        "codex" => Some((HostKind::Codex, None)),
        "codex_cli" => Some((HostKind::Codex, Some("codex_cli"))),
        "codex_desktop" => Some((HostKind::Codex, Some("codex_desktop"))),
        "antigravity" => Some((HostKind::Antigravity, None)),
        "antigravity-cli" | "antigravity_cli" => {
            Some((HostKind::Antigravity, Some("antigravity_cli")))
        }
        "antigravity-t3" | "antigravity_t3" => {
            Some((HostKind::Antigravity, Some("antigravity_t3")))
        }
        _ => None,
    }
}

#[derive(Debug, Clone, Copy)]
struct WordsOptions {
    dialect: ShellDialect,
    spans: bool,
    budget: Option<usize>,
    max_bytes: usize,
}

impl Default for WordsOptions {
    fn default() -> Self {
        Self {
            dialect: ShellDialect::Posix,
            spans: false,
            budget: None,
            max_bytes: DEFAULT_MAX_INPUT_BYTES,
        }
    }
}

pub fn run_words(args: &[&str]) -> Result<ExitCode, Failure> {
    let Some(opts) = parse_words_options(args) else {
        eprintln!("{WORDS_USAGE}");
        return Ok(ExitCode::from(BAD_USAGE));
    };
    let limit = u64::try_from(opts.max_bytes).unwrap_or(u64::MAX);
    let mut raw = Vec::new();
    io::stdin()
        .lock()
        .take(limit.saturating_add(1))
        .read_to_end(&mut raw)?;
    if raw.len() > opts.max_bytes {
        println!(
            "{}",
            json!([{ "words": [], "redirects": [], "unanalyzable": "input exceeds byte limit" }])
        );
        return Ok(ExitCode::from(NEEDS_RUNTIME));
    }
    let Ok(command) = String::from_utf8(raw) else {
        println!(
            "{}",
            json!([{ "words": [], "redirects": [], "unanalyzable": "invalid UTF-8 input" }])
        );
        return Ok(ExitCode::from(NEEDS_RUNTIME));
    };
    let segments = segments_of(
        &command,
        opts.dialect,
        SegmentOptions {
            spans: opts.spans,
            budget: opts.budget,
        },
    );
    let out: Vec<Value> = segments.iter().map(segment_to_json).collect();
    println!("{}", Value::Array(out));
    Ok(ExitCode::SUCCESS)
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

fn parse_words_options(args: &[&str]) -> Option<WordsOptions> {
    let mut opts = WordsOptions::default();
    let mut i = 0;
    while let Some(&arg) = args.get(i) {
        match arg {
            "--spans" => opts.spans = true,
            "--dialect" => {
                i += 1;
                opts.dialect = parse_dialect(args.get(i)?)?;
            }
            "--budget" => {
                i += 1;
                opts.budget = Some(args.get(i)?.parse().ok()?);
            }
            "--max-bytes" => {
                i += 1;
                opts.max_bytes = args.get(i)?.parse().ok()?;
            }
            _ if arg.starts_with("--dialect=") => {
                opts.dialect = parse_dialect(arg.strip_prefix("--dialect=")?)?;
            }
            _ if arg.starts_with("--budget=") => {
                opts.budget = Some(arg.strip_prefix("--budget=")?.parse().ok()?);
            }
            _ if arg.starts_with("--max-bytes=") => {
                opts.max_bytes = arg.strip_prefix("--max-bytes=")?.parse().ok()?;
            }
            _ => return None,
        }
        i += 1;
    }
    Some(opts)
}

fn parse_dialect(name: &str) -> Option<ShellDialect> {
    match name {
        "posix" => Some(ShellDialect::Posix),
        "powershell" => Some(ShellDialect::PowerShell),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy)]
struct JudgeOptions {
    dialect: ShellDialect,
    max_bytes: usize,
}

impl Default for JudgeOptions {
    fn default() -> Self {
        Self {
            dialect: ShellDialect::Posix,
            max_bytes: DEFAULT_MAX_INPUT_BYTES,
        }
    }
}

pub fn run_judge(args: &[&str]) -> Result<ExitCode, Failure> {
    let Some(opts) = parse_judge_options(args) else {
        eprintln!("{JUDGE_USAGE}");
        return Ok(ExitCode::from(BAD_USAGE));
    };
    let limit = u64::try_from(opts.max_bytes).unwrap_or(u64::MAX);
    let mut raw = Vec::new();
    io::stdin()
        .lock()
        .take(limit.saturating_add(1))
        .read_to_end(&mut raw)?;
    if raw.len() > opts.max_bytes {
        println!(
            "{}",
            json!({ "error": "input exceeds byte limit", "allowedWorkit": false })
        );
        return Ok(ExitCode::from(NEEDS_RUNTIME));
    }
    let Ok(command) = String::from_utf8(raw) else {
        println!(
            "{}",
            json!({ "error": "invalid UTF-8 input", "allowedWorkit": false })
        );
        return Ok(ExitCode::from(NEEDS_RUNTIME));
    };

    let allowed_workit = opts.dialect == ShellDialect::Posix && is_allowed_workit_command(&command);
    let bypass_flag = workit_bypass_flag(&command, opts.dialect);
    let user_only = user_only_workit_call(&command, opts.dialect);
    let (asked, script_depth_exceeded) = match asked_workit_call(&command, opts.dialect) {
        Ok(Some(found)) => (
            Some(json!({ "verb": found.verb, "plain": found.plain })),
            false,
        ),
        Ok(None) => (None, false),
        Err(_) => (None, true),
    };
    let home = os_home_dir();
    let (raw_invs, raw_actions, raw_analysis_error) =
        match raw_invocations(&command, opts.dialect, home.as_deref()) {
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
    println!(
        "{}",
        json!({
            "dialect": opts.dialect.as_str(),
            "allowedWorkit": allowed_workit,
            "bypassFlag": bypass_flag,
            "userOnly": user_only,
            "asked": asked,
            "scriptDepthExceeded": script_depth_exceeded,
            "mayRunUserOnly": may_run_user_only(&command),
            "namesYtrack": names_ytrack(&command),
            "maybeHeavyWord": maybe_heavy_word(&command, &[]),
            "rawInvocations": raw_invs,
            "rawActions": raw_actions,
            "rawAnalysisError": raw_analysis_error,
        })
    );
    Ok(ExitCode::SUCCESS)
}

fn os_home_dir() -> Option<String> {
    #[cfg(windows)]
    {
        if let Ok(profile) = env::var("USERPROFILE")
            && !profile.is_empty()
        {
            return Some(profile);
        }
        if let (Ok(drive), Ok(path)) = (env::var("HOMEDRIVE"), env::var("HOMEPATH"))
            && (!drive.is_empty() || !path.is_empty())
        {
            return Some(format!("{drive}{path}"));
        }
        env::var("HOME").ok().filter(|v| !v.is_empty())
    }
    #[cfg(not(windows))]
    {
        env::var("HOME").ok().filter(|v| !v.is_empty())
    }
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
        RawAction::Forge { forge, grant, repo } => {
            map.insert("kind".to_owned(), json!("forge"));
            map.insert("forge".to_owned(), json!(forge.as_str()));
            map.insert("grant".to_owned(), json!(grant.as_str()));
            if let Some(r) = repo {
                map.insert("repo".to_owned(), json!(r));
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

fn parse_judge_options(args: &[&str]) -> Option<JudgeOptions> {
    let mut opts = JudgeOptions::default();
    let mut i = 0;
    while let Some(&arg) = args.get(i) {
        match arg {
            "--dialect" => {
                i += 1;
                opts.dialect = parse_dialect(args.get(i)?)?;
            }
            "--max-bytes" => {
                i += 1;
                opts.max_bytes = args.get(i)?.parse().ok()?;
            }
            _ if arg.starts_with("--dialect=") => {
                opts.dialect = parse_dialect(arg.strip_prefix("--dialect=")?)?;
            }
            _ if arg.starts_with("--max-bytes=") => {
                opts.max_bytes = arg.strip_prefix("--max-bytes=")?.parse().ok()?;
            }
            _ => return None,
        }
        i += 1;
    }
    Some(opts)
}
