//! Shared-fixture Rust + TypeScript parity and end-to-end CLI tests for
//! `workit-native hook prefilter` (#1254).
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

use std::io::Write;
use std::process::{Command, Output, Stdio};

use serde_json::{Value, json};
use wk_core::hook::prefilter::{
    CallKind, LATE_DENY_REASON, denied_unjudged, may_run_user_only, maybe_heavy_word,
    mentions_guarded_text, names_ytrack,
};

const FIXTURE: &str = include_str!("../../../test/fixtures/hook-prefilter.json");
const BIN: &str = env!("CARGO_BIN_EXE_workit-native");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).unwrap()
}

fn run_prefilter(args: &[&str], stdin_bytes: &[u8]) -> Output {
    let mut child = Command::new(BIN)
        .arg("hook")
        .arg("prefilter")
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if let Some(mut stdin) = child.stdin.take()
        && let Err(error) = stdin.write_all(stdin_bytes)
        && error.kind() != std::io::ErrorKind::BrokenPipe
    {
        panic!("write stdin failed: {error}");
    }
    child.wait_with_output().unwrap()
}

#[test]
fn given_shared_fixture_when_rust_evaluates_all_predicates_then_every_case_matches() {
    let data = fixture();

    let guarded_cases = data["namesGuarded"].as_array().unwrap();
    assert!(!guarded_cases.is_empty());
    for case in guarded_cases {
        let name = case["name"].as_str().unwrap();
        let text = case["text"].as_str().unwrap();
        let expected = case["expected"].as_bool().unwrap();
        assert_eq!(
            mentions_guarded_text(text),
            expected,
            "namesGuarded: {name}"
        );
        // The hook reads the tool input as JSON, with its escapes.
        let input = json!({ "command": text }).to_string();
        assert_eq!(mentions_guarded_text(&input), expected, "as JSON: {name}");
    }

    let ytrack_cases = data["namesYtrack"].as_array().unwrap();
    assert!(!ytrack_cases.is_empty());
    for case in ytrack_cases {
        let name = case["name"].as_str().unwrap();
        let text = case["text"].as_str().unwrap();
        let expected = case["expected"].as_bool().unwrap();
        assert_eq!(names_ytrack(text), expected, "namesYtrack: {name}");
    }

    let user_only_cases = data["mayRunUserOnly"].as_array().unwrap();
    assert!(!user_only_cases.is_empty());
    for case in user_only_cases {
        let name = case["name"].as_str().unwrap();
        let text = case["text"].as_str().unwrap();
        let expected = case["expected"].as_bool().unwrap();
        assert_eq!(may_run_user_only(text), expected, "mayRunUserOnly: {name}");
    }

    let heavy_cases = data["maybeHeavy"].as_array().unwrap();
    assert!(!heavy_cases.is_empty());
    for case in heavy_cases {
        let name = case["name"].as_str().unwrap();
        let command = case["command"].as_str().unwrap();
        let patterns: Vec<&str> = case["patterns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item.as_str().unwrap())
            .collect();
        let expected = case["expected"].as_bool().unwrap();
        assert_eq!(
            maybe_heavy_word(command, &patterns),
            expected,
            "maybeHeavy: {name}"
        );
    }

    let deadline_cases = data["deniedUnjudged"].as_array().unwrap();
    assert!(!deadline_cases.is_empty());
    for case in deadline_cases {
        let name = case["name"].as_str().unwrap();
        let kind = match case["kind"].as_str().unwrap() {
            "shell" => CallKind::Shell,
            "write" => CallKind::Write,
            "tool" => CallKind::Tool,
            other => panic!("unknown kind: {other}"),
        };
        let text = case["text"].as_str().unwrap();
        let agent_type = case["agentType"].as_str();
        let expected = case["expected"].as_bool().unwrap();
        assert_eq!(
            denied_unjudged(kind, text, agent_type),
            expected,
            "deniedUnjudged: {name}"
        );
    }
}

#[test]
fn given_shared_fixture_when_typescript_runs_under_node_then_it_matches_rust() {
    let script = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/hook-prefilter.mjs"
    );
    let output = Command::new("node")
        .arg(script)
        .output()
        .unwrap_or_else(|error| panic!("this test needs node on PATH: {error}"));
    assert!(
        output.status.success(),
        "node parity runner failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let ts: Value = serde_json::from_slice(&output.stdout).unwrap();
    let data = fixture();

    let ytrack_cases = data["namesYtrack"].as_array().unwrap();
    let ts_ytrack = ts["namesYtrack"].as_array().unwrap();
    assert_eq!(ytrack_cases.len(), ts_ytrack.len());
    for (case, ts_ans) in ytrack_cases.iter().zip(ts_ytrack) {
        let name = case["name"].as_str().unwrap();
        let rust_ans = names_ytrack(case["text"].as_str().unwrap());
        assert_eq!(rust_ans, ts_ans.as_bool().unwrap(), "namesYtrack: {name}");
    }

    let deadline_cases = data["deniedUnjudged"].as_array().unwrap();
    let ts_deadline = ts["deniedUnjudged"].as_array().unwrap();
    assert_eq!(deadline_cases.len(), ts_deadline.len());
    for (case, ts_ans) in deadline_cases.iter().zip(ts_deadline) {
        let name = case["name"].as_str().unwrap();
        let kind = match case["kind"].as_str().unwrap() {
            "shell" => CallKind::Shell,
            "write" => CallKind::Write,
            "tool" => CallKind::Tool,
            other => panic!("unknown kind: {other}"),
        };
        let rust_ans = denied_unjudged(
            kind,
            case["text"].as_str().unwrap(),
            case["agentType"].as_str(),
        );
        assert_eq!(
            rust_ans,
            ts_ans.as_bool().unwrap(),
            "deniedUnjudged: {name}"
        );
    }
}

#[test]
fn given_light_claude_code_shell_call_when_prefiltered_then_it_fast_allows_with_empty_json() {
    let payload = json!({
        "hook_event_name": "PreToolUse",
        "tool_name": "Bash",
        "tool_input": { "command": "ls -la" }
    })
    .to_string();
    let out = run_prefilter(&["--host", "claude-code"], payload.as_bytes());
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), "{}");
}

#[test]
fn given_light_codex_shell_call_when_prefiltered_then_it_emits_codex_quiet_envelope() {
    let payload = json!({
        "hook_event_name": "PreToolUse",
        "tool_name": "bash",
        "tool_input": { "command": ["rg", "-n", "foo", "src"] }
    })
    .to_string();
    let out = run_prefilter(&["--host", "codex"], payload.as_bytes());
    assert_eq!(out.status.code(), Some(0));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["hookSpecificOutput"]["hookEventName"], "PreToolUse");
}

#[test]
fn given_heavy_or_git_command_when_prefiltered_then_it_exits_4_for_runtime() {
    for (command, expected_reason) in [
        ("cargo test --locked", "heavy"),
        ("git push origin HEAD", "raw_tools"),
        ("ytrack issue comment X-1 --body hi", "ytrack"),
        ("workit setup", "user_only"),
    ] {
        let payload = json!({
            "hook_event_name": "PreToolUse",
            "tool_name": "Bash",
            "tool_input": { "command": command }
        })
        .to_string();
        let out = run_prefilter(&["--json"], payload.as_bytes());
        assert_eq!(out.status.code(), Some(4), "{command}");
        let body: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(body["decision"], "needs-runtime", "{command}");
        assert_eq!(body["reason"], expected_reason, "{command}");
    }
}

#[test]
fn given_late_sole_gate_call_when_prefiltered_with_late_flag_then_it_exits_5_with_deny_json() {
    let payload = json!({
        "hook_event_name": "PreToolUse",
        "tool_name": "Bash",
        "tool_input": { "command": "gh pr merge 12 --squash" }
    })
    .to_string();
    let out = run_prefilter(&["--late"], payload.as_bytes());
    assert_eq!(out.status.code(), Some(5));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["hookSpecificOutput"]["permissionDecision"], "deny");
    assert_eq!(
        body["hookSpecificOutput"]["permissionDecisionReason"],
        LATE_DENY_REASON
    );
}

#[test]
fn given_oversized_or_deeply_nested_stdin_when_prefiltered_then_limits_reject_before_parsing() {
    let big = vec![b' '; 256];
    let out = run_prefilter(&["--json", "--max-bytes", "128"], &big);
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "input_too_large");

    let mut deep = vec![b'['; 20];
    deep.extend(vec![b']'; 20]);
    let out = run_prefilter(&["--json", "--max-depth", "10"], &deep);
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "input_too_deep");
}

#[test]
fn given_invalid_json_or_unknown_flag_when_prefiltered_then_it_handles_each_cleanly() {
    let out = run_prefilter(&["--json"], b"{not-json");
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "invalid_json");

    let bad = run_prefilter(&["--unknown"], b"{}");
    assert_eq!(bad.status.code(), Some(2));
}

#[test]
fn given_glued_delimiters_and_quotes_on_workit_subcommands_when_prefiltered_then_they_route_to_runtime()
 {
    for (event, command, expected_reason) in [
        (
            "PreToolUse",
            "workit pr create; echo done",
            "workit_delivery",
        ),
        ("PreToolUse", "workit ci wait&&echo ok", "workit_delivery"),
        (
            "PreToolUse",
            "bash -c 'workit youtrack note X-1'",
            "workit_inline_ask",
        ),
        ("PostToolUse", "bash -c 'workit approve'", "workit_approve"),
        (
            "PreToolUse",
            "WORKIT_APPROVAL_X=1 echo hi",
            "guarded_mention",
        ),
        (
            "PreToolUse",
            "WORKIT_'APPROVAL'_X=1 echo hi",
            "guarded_mention",
        ),
    ] {
        let payload = json!({
            "hook_event_name": event,
            "tool_name": "Bash",
            "tool_input": { "command": command }
        })
        .to_string();
        let out = run_prefilter(&["--json"], payload.as_bytes());
        assert_eq!(out.status.code(), Some(4), "{event}: {command}");
        let body: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(body["reason"], expected_reason, "{event}: {command}");
    }
}

#[test]
fn given_codex_confined_non_shell_or_malformed_payloads_when_prefiltered_then_they_route_to_runtime()
 {
    let confined_mcp = json!({
        "hook_event_name": "PreToolUse",
        "tool_name": "mcp__fs__write_file",
        "agent_type": "workit-verifier",
        "tool_input": { "path": "src/a.ts", "content": "x" }
    })
    .to_string();
    let out = run_prefilter(&["--host", "codex", "--json"], confined_mcp.as_bytes());
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "confined");

    let missing_tool = json!({
        "hook_event_name": "PostToolUse",
        "tool_input": {}
    })
    .to_string();
    let out = run_prefilter(&["--host", "codex", "--json"], missing_tool.as_bytes());
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "no_tool_name");

    let mixed_argv = json!({
        "hook_event_name": "PreToolUse",
        "tool_name": "bash",
        "tool_input": { "command": ["ls", 42] }
    })
    .to_string();
    let out = run_prefilter(&["--host", "codex", "--json"], mixed_argv.as_bytes());
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "no_command");
}

#[test]
fn given_antigravity_payloads_when_prefiltered_then_protojson_events_and_tools_match_launcher() {
    let light_cmd = json!({
        "hookEventName": "PreToolUse",
        "toolCall": {
            "name": "run_command",
            "args": { "CommandLine": "rg -n foo src" }
        }
    })
    .to_string();
    let out = run_prefilter(&["--host", "antigravity"], light_cmd.as_bytes());
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), "{}");

    let read_tool = json!({
        "hookEventName": "PreToolUse",
        "toolCall": {
            "name": "read_file",
            "args": { "Path": "README.md" }
        }
    })
    .to_string();
    let out = run_prefilter(&["--host", "antigravity_t3"], read_tool.as_bytes());
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), "{}");

    let follow_up = json!({
        "hookEventName": "PreInvocation",
        "invocationNum": 2
    })
    .to_string();
    let out = run_prefilter(&["--host", "antigravity"], follow_up.as_bytes());
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), "{}");

    let initial_turn = json!({
        "hookEventName": "PreInvocation",
        "invocationNum": 0
    })
    .to_string();
    let out = run_prefilter(
        &["--host", "antigravity", "--json"],
        initial_turn.as_bytes(),
    );
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["host"], "antigravity");
    assert_eq!(body["reason"], "pre_invocation");

    for (tool_name, args, expected_reason) in [
        ("edit_file", json!({ "Path": "src/a.ts" }), "write_tool"),
        (
            "invoke_subagent",
            json!({ "Role": "workit-reviewer" }),
            "runtime_tool",
        ),
        (
            "mcp_t3-code_delegate_task",
            json!({ "role": "review" }),
            "runtime_tool",
        ),
        (
            "run_command",
            json!({ "CommandLine": "workit check lint" }),
            "workit_call",
        ),
    ] {
        let payload = json!({
            "hookEventName": "PreToolUse",
            "toolCall": { "name": tool_name, "args": args }
        })
        .to_string();
        let out = run_prefilter(&["--host", "antigravity", "--json"], payload.as_bytes());
        assert_eq!(out.status.code(), Some(4), "{tool_name}");
        let body: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(body["reason"], expected_reason, "{tool_name}");
    }

    let post_commit = json!({
        "hookEventName": "PostToolUse",
        "toolCall": {
            "name": "run_command",
            "args": { "CommandLine": "git commit -m fix" }
        }
    })
    .to_string();
    let out = run_prefilter(&["--host", "antigravity", "--json"], post_commit.as_bytes());
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "post_commit");

    let post_empty = json!({
        "hookEventName": "PostToolUse",
        "toolCall": { "name": "run_command", "args": { "CommandLine": "  " } }
    })
    .to_string();
    let out = run_prefilter(&["--host", "antigravity", "--json"], post_empty.as_bytes());
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "empty_command");

    let post_read = json!({
        "hookEventName": "PostToolUse",
        "toolCall": {
            "name": "run_command",
            "args": { "CommandLine": "ls -la" }
        }
    })
    .to_string();
    let out = run_prefilter(&["--host", "antigravity"], post_read.as_bytes());
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), "{}");
}

#[test]
fn given_late_antigravity_sole_gate_call_when_prefiltered_then_it_emits_antigravity_deny_json() {
    let payload = json!({
        "hookEventName": "PreToolUse",
        "toolCall": {
            "name": "run_command",
            "args": { "CommandLine": "gh pr merge 12 --squash" }
        }
    })
    .to_string();
    let out = run_prefilter(&["--host", "antigravity", "--late"], payload.as_bytes());
    assert_eq!(out.status.code(), Some(5));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["decision"], "deny");
    assert_eq!(body["reason"], LATE_DENY_REASON);
}

#[test]
fn given_late_python_exe_and_non_f_cluster_when_prefiltered_then_late_deny_matches_typescript() {
    let py_exe = json!({
        "hook_event_name": "PreToolUse",
        "tool_name": "Bash",
        "agent_type": "workit:verifier",
        "tool_input": { "command": "python.exe -c \"open('x','w')\"" }
    })
    .to_string();
    let out = run_prefilter(&["--late", "--json"], py_exe.as_bytes());
    assert_eq!(out.status.code(), Some(5));

    let non_f = json!({
        "hook_event_name": "PreToolUse",
        "tool_name": "Bash",
        "tool_input": { "command": "gh api repos/o/r -fn" }
    })
    .to_string();
    let out = run_prefilter(&["--late", "--json"], non_f.as_bytes());
    assert_eq!(out.status.code(), Some(4));
}
