//! Integration tests for #1254 Slice 14: remaining hook events fast-pathed in
//! `workit-native hook run` across Claude Code, Codex, and Antigravity.
#![allow(clippy::expect_used, clippy::indexing_slicing)]

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use wk_core::sha256;

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct Sandbox {
    root: PathBuf,
    state: PathBuf,
    config: PathBuf,
    home: PathBuf,
    repo: PathBuf,
    outside: PathBuf,
}

impl Sandbox {
    fn new(tag: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("wk-hook-events-{tag}-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let state = root.join("state");
        let config = root.join("config");
        let home = root.join("home");
        let repo = root.join("repo");
        let outside = root.join("outside");
        for dir in [&state, &config, &home, &repo, &outside] {
            fs::create_dir_all(dir).expect("create sandbox dir");
        }
        fs::create_dir_all(repo.join(".git").join("workit").join("hooks"))
            .expect("create git workit hooks dir");
        Self {
            root,
            state,
            config,
            home,
            repo,
            outside,
        }
    }

    fn run_hook_with_env(
        &self,
        host: &str,
        payload: &Value,
        extra_args: &[&str],
        extra_env: &[(&str, &str)],
    ) -> (i32, String, String) {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_workit-native"));
        cmd.arg("hook").arg("run").arg("--host").arg(host);
        for arg in extra_args {
            cmd.arg(arg);
        }
        cmd.env("HOME", &self.home)
            .env("USERPROFILE", &self.home)
            .env("WORKIT_STATE_DIR", &self.state)
            .env("WORKIT_CONFIG_DIR", &self.config)
            .env("WORKIT_AUTO_GC", "0")
            .env_remove("WORKIT_PLUGIN_ROOT")
            .env_remove("WORKIT_YOUTRACK_CONFIG")
            .env_remove("T3CODE_THREAD_ID")
            .env_remove("ANTIGRAVITY_ROOT_CONVERSATION_ID");
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().expect("spawn workit-native");
        child
            .stdin
            .take()
            .expect("stdin")
            .write_all(payload.to_string().as_bytes())
            .expect("write stdin");
        let out = child.wait_with_output().expect("wait output");
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    }

    fn run_hook(&self, host: &str, payload: &Value, extra_args: &[&str]) -> (i32, String, String) {
        self.run_hook_with_env(host, payload, extra_args, &[])
    }

    fn write_live_marker(&self, name: &str, session: &str) -> PathBuf {
        let dir = self.state.join("live-sessions");
        fs::create_dir_all(&dir).expect("create live-sessions");
        let file = dir.join(format!("{name}.json"));
        fs::write(
            &file,
            json!({
                "version": 1,
                "session": session,
                "leads": [session],
                "host": "claude_code",
                "pid": 12345,
                "pidStart": null,
                "machine": "test",
                "checkout": self.repo.display().to_string(),
                "heartbeatAt": "2026-12-29T00:00:00.000Z",
            })
            .to_string(),
        )
        .expect("write live marker");
        file
    }

    fn write_fresh_auto_gc_stamp(&self) {
        let dir = self.state.join("gc");
        fs::create_dir_all(&dir).expect("create gc dir");
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_millis();
        fs::write(dir.join("auto.stamp"), now_ms.to_string()).expect("write auto.stamp");
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn read_json_file(path: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(path).expect("read json")).expect("parse json")
}

#[test]
fn given_claude_read_only_pre_and_post_tools_when_run_then_fast_allows_while_routing_skill_and_question()
 {
    let sb = Sandbox::new("claude-tools");
    for tool in ["Read", "Glob", "Grep", "WebFetch"] {
        let pre = json!({
            "hook_event_name": "PreToolUse",
            "session_id": "s-1",
            "cwd": sb.repo,
            "tool_name": tool,
            "tool_input": { "path": "README.md" }
        });
        let (code, stdout, _) = sb.run_hook("claude-code", &pre, &[]);
        assert_eq!(code, 0, "PreToolUse {tool} should fast-allow");
        assert_eq!(stdout.trim(), "{}");

        let post = json!({
            "hook_event_name": "PostToolUse",
            "session_id": "s-1",
            "cwd": sb.repo,
            "tool_name": tool,
            "tool_input": { "path": "README.md" },
            "tool_response": {}
        });
        let (pcode, pstdout, _) = sb.run_hook("claude-code", &post, &[]);
        assert_eq!(pcode, 0, "PostToolUse {tool} should fast-allow");
        assert_eq!(pstdout.trim(), "{}");
    }

    for (tool, expected_reason) in [
        ("Skill", "skill_tool"),
        ("AskUserQuestion", "question_tool"),
        ("write_file", "write_gate"),
    ] {
        let pre = json!({
            "hook_event_name": "PreToolUse",
            "session_id": "s-1",
            "cwd": sb.repo,
            "tool_name": tool,
            "tool_input": {}
        });
        let (code, stdout, _) = sb.run_hook("claude-code", &pre, &["--check-only", "--json"]);
        assert_eq!(code, 4, "PreToolUse {tool} must route to runtime");
        let parsed: Value = serde_json::from_str(&stdout).expect("json");
        assert_eq!(parsed["reason"], expected_reason);
    }

    let post_q = json!({
        "hook_event_name": "PostToolUse",
        "session_id": "s-1",
        "cwd": sb.repo,
        "tool_name": "AskUserQuestion",
        "tool_input": {},
        "tool_response": { "answers": {} }
    });
    let (code, stdout, _) = sb.run_hook("claude-code", &post_q, &["--check-only", "--json"]);
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "question_post"
    );
}

#[test]
fn given_away_or_auto_gc_notice_when_pre_tool_runs_then_routes_to_runtime() {
    let sb = Sandbox::new("away-gc-notice");
    let pre = json!({
        "hook_event_name": "PreToolUse",
        "session_id": "s-2",
        "cwd": sb.repo,
        "tool_name": "Read",
        "tool_input": { "file_path": "a.ts" }
    });
    assert_eq!(sb.run_hook("claude-code", &pre, &[]).0, 0);

    let gc_dir = sb.state.join("gc");
    fs::create_dir_all(&gc_dir).expect("gc dir");
    fs::write(gc_dir.join("pending-notice.json"), r#"{"line":"cleaned"}"#).expect("notice");
    let (code, stdout, _) = sb.run_hook("claude-code", &pre, &["--check-only", "--json"]);
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "auto_gc_notice"
    );
    fs::remove_file(gc_dir.join("pending-notice.json")).expect("rm notice");

    fs::write(
        sb.state.join("away.json"),
        r#"{"since":"2026-12-29T10:00:00.000Z","until":null}"#,
    )
    .expect("away");
    let (code, stdout, _) = sb.run_hook("claude-code", &pre, &["--check-only", "--json"]);
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "away_pending"
    );
}

#[test]
fn given_claude_pre_and_post_compact_when_no_work_needed_then_fast_allows_with_empty_stdout() {
    let sb = Sandbox::new("compact");

    let pre_asked = json!({
        "hook_event_name": "PreCompact",
        "session_id": "s-c",
        "cwd": sb.repo,
        "trigger": "auto",
        "custom_instructions": "keep context\n## For the record k1234"
    });
    let (code, stdout, _) = sb.run_hook("claude-code", &pre_asked, &[]);
    assert_eq!(code, 0);
    assert_eq!(stdout, "", "PreCompact fast-allow must print nothing");

    let pre_needed = json!({
        "hook_event_name": "PreCompact",
        "session_id": "s-c",
        "cwd": sb.repo,
        "trigger": "auto"
    });
    let (code, stdout, _) = sb.run_hook("claude-code", &pre_needed, &["--check-only", "--json"]);
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "pre_compact"
    );

    let pre_outside = json!({
        "hook_event_name": "PreCompact",
        "session_id": "s-c",
        "cwd": sb.outside,
        "trigger": "manual"
    });
    let (code, stdout, _) = sb.run_hook("claude-code", &pre_outside, &[]);
    assert_eq!(code, 0);
    assert_eq!(stdout, "");

    let post = json!({
        "hook_event_name": "PostCompact",
        "session_id": "s-c",
        "cwd": sb.repo,
        "compact_summary": "summary text"
    });
    let (code, stdout, _) = sb.run_hook("claude-code", &post, &[]);
    assert_eq!(code, 0);
    assert_eq!(stdout, "", "PostCompact fast-allow must print nothing");

    let key = &sha256::hex(b"claude_code\0s-c")[..32];
    fs::write(
        sb.repo
            .join(".git")
            .join("workit")
            .join("hooks")
            .join(format!("skills-{key}.json.compact")),
        r#"{"at":"2026-12-29T00:00:00.000Z","mark":"k9999"}"#,
    )
    .expect("write compact mark");
    let (code, stdout, _) = sb.run_hook("claude-code", &post, &["--check-only", "--json"]);
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "post_compact"
    );

    let post_empty_with_mark = json!({
        "hook_event_name": "PostCompact",
        "session_id": "s-c",
        "cwd": sb.repo,
        "compact_summary": ""
    });
    let (code, stdout, _) = sb.run_hook(
        "claude-code",
        &post_empty_with_mark,
        &["--check-only", "--json"],
    );
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "post_compact"
    );
}

#[test]
fn given_codex_and_claude_subagent_stop_when_no_limit_hint_then_fast_allows_and_ends_live_session()
{
    let sb = Sandbox::new("subagent-stop");
    let sub_marker = sb.write_live_marker("sub", "lead-1:agent-9");
    let direct_marker = sb.write_live_marker("agent", "agent-9");
    let other_marker = sb.write_live_marker("other", "lead-2");

    let key = &sha256::hex(b"codex_cli\0lead-1")[..32];
    let judge_file = sb
        .repo
        .join(".git")
        .join("workit")
        .join("hooks")
        .join(format!("skills-{key}.json"));
    fs::write(&judge_file, r#"{"judges":["agent-9","agent-10"]}"#).expect("judge file");

    let payload = json!({
        "hook_event_name": "SubagentStop",
        "session_id": "lead-1",
        "agent_id": "agent-9",
        "cwd": sb.repo,
        "last_assistant_message": "All tests passed."
    });
    let (code, stdout, _) = sb.run_hook("codex_cli", &payload, &[]);
    assert_eq!(code, 0);
    assert_eq!(stdout.trim(), "{}");

    assert!(read_json_file(&sub_marker)["endedAt"].is_string());
    assert!(read_json_file(&direct_marker)["endedAt"].is_string());
    assert!(read_json_file(&other_marker).get("endedAt").is_none());
    assert_eq!(read_json_file(&judge_file)["judges"], json!(["agent-10"]));

    let limited = json!({
        "hook_event_name": "SubagentStop",
        "session_id": "lead-1",
        "agent_id": "agent-10",
        "cwd": sb.repo,
        "last_assistant_message": "HTTP 429 rate limit exceeded"
    });
    let (code, stdout, _) = sb.run_hook("codex_cli", &limited, &["--check-only", "--json"]);
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "subagent_limit_hint"
    );
}

#[test]
fn given_claude_session_end_when_clear_vs_logout_then_clear_fast_allows_and_ends_live_session() {
    let sb = Sandbox::new("session-end");
    let marker = sb.write_live_marker("lead", "ses-clear");

    let clear = json!({
        "hook_event_name": "SessionEnd",
        "session_id": "ses-clear",
        "cwd": sb.repo,
        "reason": "clear"
    });
    let (code, stdout, _) = sb.run_hook("claude-code", &clear, &[]);
    assert_eq!(code, 0);
    assert_eq!(stdout.trim(), "{}");
    assert!(read_json_file(&marker)["endedAt"].is_string());

    let logout = json!({
        "hook_event_name": "SessionEnd",
        "session_id": "ses-clear",
        "cwd": sb.repo,
        "reason": "logout"
    });
    let (code, stdout, _) = sb.run_hook("claude-code", &logout, &["--check-only", "--json"]);
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "session_end_teardown"
    );
}

#[test]
fn given_stop_and_antigravity_post_invocation_when_safe_then_fast_allows_else_routes_to_runtime() {
    let sb = Sandbox::new("stop-and-post-inv");
    sb.write_fresh_auto_gc_stamp();

    let marker = sb.write_live_marker("stop", "ses-stop");
    let outside_stop = json!({
        "hook_event_name": "Stop",
        "session_id": "ses-stop",
        "cwd": sb.outside,
        "last_assistant_message": "Done."
    });
    let (code, stdout, _) = sb.run_hook("claude-code", &outside_stop, &[]);
    assert_eq!(code, 0);
    assert_eq!(stdout.trim(), "{}");
    assert!(read_json_file(&marker)["endedAt"].is_string());

    let inside_stop = json!({
        "hook_event_name": "Stop",
        "session_id": "ses-stop",
        "cwd": sb.repo,
        "last_assistant_message": "Finished changes."
    });
    let (code, stdout, _) = sb.run_hook("claude-code", &inside_stop, &["--check-only", "--json"]);
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "stop_control"
    );

    let post_inv = json!({
        "hookEventName": "PostInvocation",
        "conversationId": "conv-1",
        "cwd": sb.repo
    });
    let (code, stdout, _) = sb.run_hook("antigravity", &post_inv, &[]);
    assert_eq!(code, 0);
    assert_eq!(stdout.trim(), "{}");

    let ag_stop = json!({
        "hookEventName": "Stop",
        "conversationId": "conv-1",
        "cwd": sb.outside,
        "continuationActive": false
    });
    let (code, stdout, _) = sb.run_hook("antigravity", &ag_stop, &[]);
    assert_eq!(code, 0);
    assert_eq!(stdout.trim(), "{}");

    let ag_busy_stop = json!({
        "hookEventName": "Stop",
        "conversationId": "conv-1",
        "cwd": sb.outside,
        "fullyIdle": false
    });
    let (code, stdout, _) = sb.run_hook("antigravity", &ag_busy_stop, &["--check-only", "--json"]);
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "background_tasks"
    );

    let (code, stdout, _) = sb.run_hook_with_env(
        "antigravity",
        &ag_stop,
        &["--check-only", "--json"],
        &[("T3CODE_THREAD_ID", "thread:lead-123")],
    );
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "t3_lead_stop"
    );

    let (code, stdout, _) = sb.run_hook_with_env(
        "antigravity",
        &ag_stop,
        &["--check-only", "--json"],
        &[("T3CODE_THREAD_ID", "thread:delegated-task:child-9")],
    );
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "t3_subagent"
    );

    fs::write(sb.state.join("model-limits.jsonl"), "{}\n").expect("write model-limits.jsonl");
    let stop_with_transcript = json!({
        "hook_event_name": "Stop",
        "session_id": "ses-stop",
        "cwd": sb.outside,
        "transcript_path": "/tmp/transcript.jsonl"
    });
    let (code, stdout, _) = sb.run_hook(
        "claude-code",
        &stop_with_transcript,
        &["--check-only", "--json"],
    );
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "model_limits"
    );
    fs::remove_file(sb.state.join("model-limits.jsonl")).expect("rm model-limits.jsonl");

    let codex_stop = json!({
        "hook_event_name": "Stop",
        "session_id": "codex-s1",
        "cwd": sb.outside
    });
    let (code, stdout, _) = sb.run_hook("codex_cli", &codex_stop, &[]);
    assert_eq!(code, 0);
    assert_eq!(stdout.trim(), "{}");

    let subagent_stop = json!({
        "hook_event_name": "Stop",
        "session_id": "lead-busy",
        "agent_id": "worker-7",
        "cwd": sb.outside
    });
    let lead_stamp = sb
        .state
        .join("procs")
        .join("idle")
        .join("sessions")
        .join("lead-busy")
        .join("lead");
    fs::create_dir_all(lead_stamp.parent().expect("parent")).expect("mkdir");
    fs::write(&lead_stamp, "busy 123\n").expect("write lead busy");
    let (code, _, _) = sb.run_hook("claude-code", &subagent_stop, &[]);
    assert_eq!(code, 0);
    assert_eq!(
        fs::read_to_string(&lead_stamp).expect("read lead"),
        "busy 123\n"
    );
    let worker_stamp = lead_stamp.parent().expect("parent").join("a-worker-7");
    assert!(
        fs::read_to_string(&worker_stamp)
            .expect("read worker")
            .starts_with("idle ")
    );

    let inline_dir = sb.state.join("approvals").join("inline");
    fs::create_dir_all(&inline_dir).expect("mkdir inline");
    fs::write(inline_dir.join("ticket.json"), "{}").expect("write ticket");
    let (code, stdout, _) = sb.run_hook("claude-code", &outside_stop, &["--check-only", "--json"]);
    assert_eq!(code, 4);
    assert_eq!(
        serde_json::from_str::<Value>(&stdout).expect("json")["reason"],
        "inline_asks"
    );
}
