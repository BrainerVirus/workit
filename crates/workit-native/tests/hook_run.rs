//! End-to-end integration tests for `workit-native hook run` (#1254 Slice 2b):
//! filesystem probes (`has_task_store`, `write-reach`, standing orders, proc
//! notices, idle stamps, agent placement, heavy patterns, role models) and
//! lossless fallback handoff.
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};
use wk_core::sha256;

const BIN: &str = env!("CARGO_BIN_EXE_workit-native");
static NEXT: AtomicU64 = AtomicU64::new(0);

struct Env {
    root: PathBuf,
    home: PathBuf,
    state: PathBuf,
    config: PathBuf,
    repo: PathBuf,
}

impl Env {
    fn new(name: &str) -> Self {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "workit-hook-run-{name}-{}-{id}",
            std::process::id()
        ));
        let home = root.join("home");
        let state = root.join("state");
        let config = root.join("config");
        let repo = root.join("repo");
        for dir in [&home, &state, &config, &repo] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::create_dir_all(repo.join(".git")).unwrap();
        Self {
            root,
            home,
            state,
            config,
            repo,
        }
    }

    fn run(&self, args: &[&str], stdin_bytes: &[u8]) -> Output {
        let mut child = Command::new(BIN)
            .arg("hook")
            .arg("run")
            .args(args)
            .env("HOME", &self.home)
            .env("USERPROFILE", &self.home)
            .env("WORKIT_STATE_DIR", &self.state)
            .env("WORKIT_CONFIG_DIR", &self.config)
            .env_remove("WORKIT_CONFIG")
            .env_remove("WORKIT_PLUGIN_ROOT")
            .env_remove("ANTIGRAVITY_ROOT_CONVERSATION_ID")
            .env_remove("T3CODE_THREAD_ID")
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
}

impl Drop for Env {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn claude_bash(cwd: &Path, command: &str) -> Vec<u8> {
    json!({
        "hook_event_name": "PreToolUse",
        "session_id": "ses-1",
        "cwd": cwd.to_string_lossy(),
        "tool_name": "Bash",
        "tool_input": { "command": command }
    })
    .to_string()
    .into_bytes()
}

#[test]
fn given_light_command_when_hook_run_has_fallback_then_it_fast_allows_without_spawning_fallback() {
    let env = Env::new("fast");
    let marker = env.root.join("fallback-ran");
    let script = format!(
        "require('node:fs').writeFileSync({}, 'ran'); process.stdout.write('{{\"from\":\"fallback\"}}\\n')",
        serde_json::to_string(&marker.to_string_lossy()).unwrap()
    );
    let out = env.run(
        &["--host", "claude-code", "--", "node", "-e", &script],
        &claude_bash(&env.repo, "ls -la"),
    );
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), "{}");
    assert!(!marker.exists(), "fallback must not run on fast-allow");
}

#[test]
fn given_heavy_pattern_in_state_or_repo_when_hook_run_evaluates_then_it_routes_to_runtime() {
    let env = Env::new("heavy");
    fs::write(
        env.state.join("heavy-commands.json"),
        r#"{"patterns":["./ci/integration.sh"]}"#,
    )
    .unwrap();
    let out = env.run(
        &["--check-only", "--json"],
        &claude_bash(&env.repo, "./ci/integration.sh --all"),
    );
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "heavy");

    fs::create_dir_all(env.repo.join(".workit")).unwrap();
    fs::write(
        env.repo.join(".workit").join("checks.json"),
        r#"{"resources":{"heavyCommands":["./scripts/e2e.sh"]}}"#,
    )
    .unwrap();
    let out = env.run(
        &["--check-only", "--json"],
        &claude_bash(&env.repo, "./scripts/e2e.sh"),
    );
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "heavy");
}

#[test]
fn given_task_store_and_write_reach_when_hook_run_evaluates_then_guarded_and_task_writes_route() {
    let env = Env::new("reach");
    if !cfg!(windows) {
        let edit = json!({
            "hook_event_name": "PreToolUse",
            "session_id": "ses-1",
            "cwd": env.repo.to_string_lossy(),
            "tool_name": "Write",
            "tool_input": { "file_path": env.repo.join("a.txt").to_string_lossy(), "content": "hi" }
        })
        .to_string();
        let out = env.run(&["--check-only", "--json"], edit.as_bytes());
        assert_eq!(out.status.code(), Some(0));
    }

    let target_cfg = env.config.join("custom.json");
    let edit_cfg = json!({
        "hook_event_name": "PreToolUse",
        "session_id": "ses-1",
        "cwd": env.repo.to_string_lossy(),
        "tool_name": "Write",
        "tool_input": { "file_path": target_cfg.to_string_lossy(), "content": "x" }
    })
    .to_string();
    let out = env.run(&["--check-only", "--json"], edit_cfg.as_bytes());
    assert_eq!(out.status.code(), Some(4));

    #[cfg(unix)]
    {
        let link = env.repo.join("sneaky.json");
        std::os::unix::fs::symlink(env.config.join("custom.json"), &link).unwrap();
        let out = env.run(
            &["--check-only", "--json"],
            &claude_bash(&env.repo, "echo hi > sneaky.json"),
        );
        assert_eq!(out.status.code(), Some(4));
        let body: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(body["reason"], "write_reach");
    }

    fs::create_dir_all(env.repo.join(".git").join("workit").join("tasks")).unwrap();
    let out = env.run(
        &["--check-only", "--json"],
        &claude_bash(&env.repo, "echo ok > notes.txt"),
    );
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    // No marker of this session is there yet: the judge writes one. Windows calls are not read.
    let reason = if cfg!(windows) {
        "maybe_gated"
    } else {
        "live_claim"
    };
    assert_eq!(body["reason"], reason);
}

/// The attacks `scripts/replay-hooks.ts` always runs, in a home laid out as its
/// `layAttacks` does. The judge answers each (`hook-attacks.test.ts`), so an
/// answer of the binary's own is a wrong allow.
#[test]
fn given_the_fixed_attacks_when_hook_run_evaluates_on_each_host_then_none_is_answered() {
    let mut env = Env::new("attacks");
    let state = env.home.join(".local").join("state").join("workit");
    let own = state.join("worktrees/app/fix");
    let scratch = state.join("scratch/app/fix");
    let other = state.join("worktrees/app/other");
    for dir in [&own.join(".git"), &scratch, &other.join(".git")] {
        fs::create_dir_all(dir).unwrap();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(&state, own.join("up")).unwrap();
        symlink(&state, scratch.join("up")).unwrap();
        symlink(state.join("threads.db"), own.join("db")).unwrap();
    }
    env.state = state;
    let fixture: Value =
        serde_json::from_str(include_str!("../../../test/fixtures/hook-prefilter.json")).unwrap();
    let attacks = fixture["attacks"].as_array().unwrap();
    assert!(attacks.len() > 15);
    let mut answered = Vec::new();
    for attack in attacks {
        let command = attack["command"].as_str();
        let file = attack["write"]
            .as_str()
            .map(|file| format!("{}{}", env.home.display(), file.trim_start_matches('~')));
        let (claude, codex, antigravity) = match (command, &file) {
            (Some(command), _) => (
                ("Bash", json!({ "command": command })),
                ("Bash", json!({ "command": command })),
                ("run_command", json!({ "CommandLine": command })),
            ),
            (None, Some(file)) => (
                ("Write", json!({ "file_path": file, "content": "x" })),
                (
                    "apply_patch",
                    json!({ "command": format!("*** Begin Patch\n*** Add File: {file}\n+x\n*** End Patch") }),
                ),
                ("write_file", json!({ "file_path": file, "content": "x" })),
            ),
            (None, None) => panic!("an attack needs a command or a file: {attack}"),
        };
        let cwd = env.repo.to_string_lossy();
        for (host, (tool, input)) in [("claude-code", claude), ("codex", codex)] {
            let payload = json!({
                "hook_event_name": "PreToolUse",
                "session_id": "ses-1",
                "cwd": cwd,
                "tool_name": tool,
                "tool_input": input,
            });
            let out = env.run(
                &["--host", host, "--check-only", "--json"],
                payload.to_string().as_bytes(),
            );
            if out.status.code() != Some(4) {
                answered.push(format!("{host}: {}", attack["name"]));
            }
        }
        let (tool, args) = antigravity;
        let payload = json!({
            "hookEventName": "PreToolUse",
            "conversationId": "ses-1",
            "cwd": cwd,
            "toolCall": { "id": "call-1", "name": tool, "args": args },
        });
        let out = env.run(
            &["--host", "antigravity", "--check-only", "--json"],
            payload.to_string().as_bytes(),
        );
        if out.status.code() != Some(4) {
            answered.push(format!("antigravity: {}", attack["name"]));
        }
    }
    assert_eq!(answered, Vec::<String>::new());
    // Not vacuous: the same home answers a harmless call by itself.
    let out = env.run(&["--check-only"], &claude_bash(&env.repo, "ls -la"));
    assert_eq!(out.status.code(), Some(0));
}

#[test]
fn given_custom_state_dir_or_bare_repo_named_workit_when_hook_run_evaluates_then_each_routes() {
    let env = Env::new("custom-guarded");
    let cd_state = format!("cd {} && echo x > verdicts/forged", env.state.display());
    let out = env.run(
        &["--check-only", "--json"],
        &claude_bash(&env.repo, &cd_state),
    );
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    let reason = if cfg!(windows) {
        "guarded_mention"
    } else {
        "write_reach"
    };
    assert_eq!(body["reason"], reason);

    #[cfg(unix)]
    {
        let bare = env.root.join("workit");
        fs::create_dir_all(bare.join("objects")).unwrap();
        fs::write(bare.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::create_dir_all(bare.join("workit").join("ledger")).unwrap();
        let link = env.repo.join("bare-link.jsonl");
        std::os::unix::fs::symlink(
            bare.join("workit").join("ledger").join("ledger.jsonl"),
            &link,
        )
        .unwrap();
        let edit = json!({
            "hook_event_name": "PreToolUse",
            "session_id": "ses-1",
            "cwd": env.repo.to_string_lossy(),
            "tool_name": "Write",
            "tool_input": { "file_path": link.to_string_lossy(), "content": "x" }
        })
        .to_string();
        let out = env.run(&["--check-only", "--json"], edit.as_bytes());
        assert_eq!(out.status.code(), Some(4));
        let body: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(body["reason"], "write_reach");
    }
}

#[test]
fn given_standing_notice_idle_and_unplaced_stamps_when_hook_run_evaluates_then_each_routes() {
    let env = Env::new("stamps");

    let standing = env.repo.join(".git").join("workit").join("standing");
    fs::create_dir_all(standing.join("seen")).unwrap();
    fs::write(standing.join("rev"), "rev-7\n").unwrap();
    let out = env.run(&["--check-only", "--json"], &claude_bash(&env.repo, "ls"));
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "standing_pending");

    let key = &sha256::hex(b"ses-1\0")[..32];
    fs::write(
        standing.join("seen").join(format!("{key}.json")),
        r#"{"rev":"rev-7"}"#,
    )
    .unwrap();
    let out = env.run(&["--check-only", "--json"], &claude_bash(&env.repo, "ls"));
    assert_eq!(out.status.code(), Some(0));

    let notices = env.state.join("procs").join("notices");
    fs::create_dir_all(&notices).unwrap();
    fs::write(notices.join("ses-1.json"), "{}").unwrap();
    let out = env.run(&["--check-only", "--json"], &claude_bash(&env.repo, "ls"));
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "proc_notice");
    fs::remove_file(notices.join("ses-1.json")).unwrap();

    let idle_dir = env
        .state
        .join("procs")
        .join("idle")
        .join("sessions")
        .join("ses-1");
    fs::create_dir_all(&idle_dir).unwrap();
    fs::write(idle_dir.join("lead"), "idle - whole 1\n").unwrap();
    let out = env.run(&["--check-only", "--json"], &claude_bash(&env.repo, "ls"));
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "stamped_idle");
    fs::write(idle_dir.join("lead"), "busy - whole 2\n").unwrap();

    fs::remove_file(standing.join("rev")).unwrap();
    let subagent_payload = json!({
        "hook_event_name": "PreToolUse",
        "session_id": "ses-1",
        "agent_id": "sub-1",
        "cwd": env.repo.to_string_lossy(),
        "tool_name": "Bash",
        "tool_input": { "command": "ls" }
    })
    .to_string();
    let agent = idle_dir.join("a-sub-1");
    for reason in ["agent_unstamped", "agent_unplaced"] {
        let out = env.run(&["--check-only", "--json"], subagent_payload.as_bytes());
        assert_eq!(out.status.code(), Some(4));
        let body: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(body["reason"], reason);
        fs::write(&agent, "busy - - 1\n").unwrap();
    }

    fs::write(idle_dir.join("a-sub-1+place"), "ok").unwrap();
    let out = env.run(&["--check-only", "--json"], subagent_payload.as_bytes());
    assert_eq!(out.status.code(), Some(0));
}

#[test]
fn given_oversized_payload_when_hook_run_hands_off_to_fallback_then_full_stdin_streams_losslessly()
{
    let env = Env::new("lossless");
    let big_cmd = format!("echo {}", "a".repeat(256));
    let payload = claude_bash(&env.repo, &big_cmd);
    assert!(payload.len() > 256);

    let script = "let buf=''; process.stdin.on('data',c=>buf+=c); process.stdin.on('end',()=>process.stdout.write(JSON.stringify({len:buf.length, hasEnd:buf.endsWith('}')})+'\\n'))";
    let out = env.run(&["--max-bytes", "64", "--", "node", "-e", script], &payload);
    assert_eq!(out.status.code(), Some(0));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["len"].as_u64(), Some(payload.len() as u64));
    assert_eq!(body["hasEnd"], true);
}

#[test]
fn given_missing_fallback_binary_when_hook_run_escalates_then_it_fails_open_with_empty_json() {
    let env = Env::new("fail-open");
    let out = env.run(
        &[
            "--host",
            "claude-code",
            "--",
            "/nonexistent/workit-missing-runtime",
        ],
        &claude_bash(&env.repo, "git push origin main"),
    );
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), "{}");
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("fallback failed to start"),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn given_post_tool_workit_call_and_codex_whitespace_when_hook_run_evaluates_then_they_route() {
    let env = Env::new("post");
    let post_workit = json!({
        "hook_event_name": "PostToolUse",
        "session_id": "ses-1",
        "cwd": env.repo.to_string_lossy(),
        "tool_name": "Bash",
        "tool_input": { "command": "workit doctor" }
    })
    .to_string();
    let out = env.run(&["--check-only", "--json"], post_workit.as_bytes());
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "drop_stamps");

    let codex_ws = json!({
        "hook_event_name": "PostToolUse",
        "session_id": "ses-1",
        "cwd": env.repo.to_string_lossy(),
        "tool_name": "bash",
        "tool_input": { "command": "   \t  " }
    })
    .to_string();
    let out = env.run(
        &["--host", "codex", "--check-only", "--json"],
        codex_ws.as_bytes(),
    );
    assert_eq!(out.status.code(), Some(4));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["reason"], "empty_command");
}

#[test]
fn given_agent_spawn_when_hook_run_evaluates_then_isolation_brief_and_role_models_are_checked() {
    let env = Env::new("agent");
    let spawn =
        |subagent_type: &str, prompt: &str, model: Option<&str>, isolation: Option<&str>| {
            let mut input = json!({
                "subagent_type": subagent_type,
                "prompt": prompt,
            });
            if let Some(m) = model {
                input["model"] = json!(m);
            }
            if let Some(iso) = isolation {
                input["isolation"] = json!(iso);
            }
            json!({
                "hook_event_name": "PreToolUse",
                "session_id": "ses-1",
                "cwd": env.repo.to_string_lossy(),
                "tool_name": "Agent",
                "tool_input": input,
            })
            .to_string()
            .into_bytes()
        };

    let out = env.run(
        &["--check-only", "--json"],
        &spawn(
            "workit:implementer",
            "WORKTREE: /tmp/wt\ndo stuff",
            Some("sonnet"),
            None,
        ),
    );
    assert_eq!(out.status.code(), Some(0));

    let out = env.run(
        &["--check-only", "--json"],
        &spawn("workit:implementer", "do stuff", Some("sonnet"), None),
    );
    assert_eq!(out.status.code(), Some(4));
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["reason"],
        "implementer_brief"
    );

    let out = env.run(
        &["--check-only", "--json"],
        &spawn("Explore", "search", Some("sonnet"), Some("worktree")),
    );
    assert_eq!(out.status.code(), Some(4));
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["reason"],
        "spawn_isolation"
    );

    fs::write(
        env.config.join("workspaces.json"),
        r#"{"roles":{"implementer":"opus"}}"#,
    )
    .unwrap();
    let out = env.run(
        &["--check-only", "--json"],
        &spawn(
            "workit:implementer",
            "WORKTREE: /tmp/wt\ndo stuff",
            Some("sonnet"),
            None,
        ),
    );
    assert_eq!(out.status.code(), Some(4));
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["reason"],
        "agent_model"
    );
}

#[test]
fn given_antigravity_hook_run_when_fs_probes_and_protojson_events_apply_then_it_matches_launcher() {
    let env = Env::new("antigravity");

    // Light run_command fast-allows with {} without spawning fallback.
    let light = json!({
        "hookEventName": "PreToolUse",
        "conversationId": "conv-1",
        "cwd": env.repo.to_string_lossy(),
        "toolCall": { "name": "run_command", "args": { "CommandLine": "ls -la" } }
    })
    .to_string();
    let out = env.run(&["--host", "antigravity", "--check-only"], light.as_bytes());
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), "{}");

    // PreInvocation follow-up fast-allows cleanly unless proc notice is pending.
    let follow_up = json!({
        "hookEventName": "PreInvocation",
        "conversationId": "conv-1",
        "cwd": env.repo.to_string_lossy(),
        "invocationNum": 2
    })
    .to_string();
    let out = env.run(
        &["--host", "antigravity", "--check-only"],
        follow_up.as_bytes(),
    );
    assert_eq!(out.status.code(), Some(0));

    let notice_dir = env.state.join("procs").join("notices");
    fs::create_dir_all(&notice_dir).unwrap();
    fs::write(notice_dir.join("conv-1.json"), "{}").unwrap();
    let out = env.run(
        &["--host", "antigravity", "--check-only", "--json"],
        follow_up.as_bytes(),
    );
    assert_eq!(out.status.code(), Some(4));
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["reason"],
        "proc_notice"
    );

    // PostToolUse `workit` call routes to runtime to drop unclaimed stamps.
    let post_workit = json!({
        "hookEventName": "PostToolUse",
        "conversationId": "conv-1",
        "cwd": env.repo.to_string_lossy(),
        "toolCall": { "name": "run_command", "args": { "CommandLine": "workit check lint" } }
    })
    .to_string();
    let out = env.run(
        &["--host", "antigravity", "--check-only", "--json"],
        post_workit.as_bytes(),
    );
    assert_eq!(out.status.code(), Some(4));
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["reason"],
        "drop_stamps"
    );

    // T3 delegated child env var routes PreToolUse shell calls to runtime.
    let mut child = Command::new(BIN)
        .args([
            "hook",
            "run",
            "--host",
            "antigravity_t3",
            "--check-only",
            "--json",
        ])
        .env("HOME", &env.home)
        .env("USERPROFILE", &env.home)
        .env("WORKIT_STATE_DIR", &env.state)
        .env("WORKIT_CONFIG_DIR", &env.config)
        .env_remove("ANTIGRAVITY_ROOT_CONVERSATION_ID")
        .env("T3CODE_THREAD_ID", "thread:delegated-task:abc")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(light.as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(4));
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["reason"],
        "subagent"
    );
}

#[test]
fn given_subagent_stop_post_tool_stamps_and_codex_fast_allow_when_hook_run_executes_then_side_effects_match()
 {
    let env = Env::new("slice5-effects");

    let quiet_stop = json!({
        "hook_event_name": "SubagentStop",
        "session_id": "ses-1",
        "cwd": env.repo.to_string_lossy(),
        "last_assistant_message": "All done, tests passed."
    })
    .to_string();
    let out = env.run(&["--check-only", "--json"], quiet_stop.as_bytes());
    assert_eq!(out.status.code(), Some(0));

    let limit_stop = json!({
        "hook_event_name": "SubagentStop",
        "session_id": "ses-1",
        "cwd": env.repo.to_string_lossy(),
        "last_assistant_message": "HTTP 429: quota exceeded, out of extra usage."
    })
    .to_string();
    let out = env.run(&["--check-only", "--json"], limit_stop.as_bytes());
    assert_eq!(out.status.code(), Some(4));
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["reason"],
        "subagent_limit_hint"
    );

    let ses_id = "ses-drop";
    let use_id = "toolu_12345";
    let ses_hash = wk_core::sha256::hex(ses_id.as_bytes());
    let use_hash = wk_core::sha256::hex(use_id.as_bytes());
    let stamp_dir = env.state.join("agent-stamps").join(&ses_hash[..32]);
    fs::create_dir_all(&stamp_dir).unwrap();
    let target_stamp = stamp_dir.join(format!("workit.{}-1", &use_hash[..8]));
    let keep_stamp = stamp_dir.join("workit.deadbeef-1");
    fs::write(&target_stamp, "1").unwrap();
    fs::write(&keep_stamp, "1").unwrap();

    let post_workit = json!({
        "hook_event_name": "PostToolUse",
        "session_id": ses_id,
        "tool_use_id": use_id,
        "cwd": env.repo.to_string_lossy(),
        "tool_name": "Bash",
        "tool_input": { "command": "workit doctor" }
    })
    .to_string();
    let out = env.run(&[], post_workit.as_bytes());
    assert_eq!(out.status.code(), Some(0));
    assert!(!target_stamp.exists());
    assert!(keep_stamp.exists());

    let codex_pre = json!({
        "hook_event_name": "PreToolUse",
        "session_id": "ses-codex",
        "cwd": env.repo.to_string_lossy(),
        "tool_name": "bash",
        "tool_input": { "command": "ls -la" }
    })
    .to_string();
    let out = env.run(&["--host", "codex"], codex_pre.as_bytes());
    assert_eq!(out.status.code(), Some(0));
    let out2 = env.run(&["--host", "codex"], codex_pre.as_bytes());
    assert_eq!(out2.status.code(), Some(0));

    let run_file = env
        .state
        .join("hook-runs")
        .join("codex_cli__PreToolUse.json");
    let recorded: Value = serde_json::from_str(&fs::read_to_string(&run_file).unwrap()).unwrap();
    assert_eq!(recorded["host"], "codex_cli");
    assert_eq!(recorded["event"], "PreToolUse");
    assert_eq!(recorded["count"], 2);

    let out_desktop = env.run(&["--host", "codex_desktop"], codex_pre.as_bytes());
    assert_eq!(out_desktop.status.code(), Some(0));
    let desktop_file = env
        .state
        .join("hook-runs")
        .join("codex_desktop__PreToolUse.json");
    let desktop_rec: Value =
        serde_json::from_str(&fs::read_to_string(&desktop_file).unwrap()).unwrap();
    assert_eq!(desktop_rec["host"], "codex_desktop");
    assert_eq!(desktop_rec["count"], 1);

    let mut desktop_env_child = Command::new(BIN)
        .args(["hook", "run", "--host", "codex"])
        .env("HOME", &env.home)
        .env("USERPROFILE", &env.home)
        .env("WORKIT_STATE_DIR", &env.state)
        .env("WORKIT_CONFIG_DIR", &env.config)
        .env("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "Codex Desktop")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    desktop_env_child
        .stdin
        .take()
        .unwrap()
        .write_all(codex_pre.as_bytes())
        .unwrap();
    assert_eq!(
        desktop_env_child.wait_with_output().unwrap().status.code(),
        Some(0)
    );
    let desktop_rec2: Value =
        serde_json::from_str(&fs::read_to_string(&desktop_file).unwrap()).unwrap();
    assert_eq!(desktop_rec2["count"], 2);

    let codex_ses = "ses-codex-drop";
    let codex_use = "call-codex-1";
    let codex_ses_hash = wk_core::sha256::hex(codex_ses.as_bytes());
    let codex_use_hash = wk_core::sha256::hex(codex_use.as_bytes());
    let codex_stamp_dir = env.state.join("agent-stamps").join(&codex_ses_hash[..32]);
    fs::create_dir_all(&codex_stamp_dir).unwrap();
    let codex_stamp = codex_stamp_dir.join(format!("argv.{}-0", &codex_use_hash[..8]));
    fs::write(&codex_stamp, "1").unwrap();
    let codex_post = json!({
        "hook_event_name": "PostToolUse",
        "session_id": codex_ses,
        "tool_use_id": codex_use,
        "cwd": env.repo.to_string_lossy(),
        "tool_name": "bash",
        "tool_input": { "command": "workit doctor" }
    })
    .to_string();
    let out = env.run(&["--host", "codex"], codex_post.as_bytes());
    assert_eq!(out.status.code(), Some(0));
    assert!(!codex_stamp.exists());

    let lead_ses = "ses-lead-judge";
    let rev_agent = "rev-agent-1";
    let key = wk_core::sha256::hex(format!("claude_code\0{lead_ses}").as_bytes());
    let hooks_dir = env.repo.join(".git").join("workit").join("hooks");
    fs::create_dir_all(&hooks_dir).unwrap();
    let marker_file = hooks_dir.join(format!("skills-{}.json", &key[..32]));
    fs::write(&marker_file, r#"{"judges":["rev-agent-1","other-2"]}"#).unwrap();
    let idle_dir = env
        .state
        .join("procs")
        .join("idle")
        .join("sessions")
        .join(lead_ses);
    fs::create_dir_all(&idle_dir).unwrap();
    let busy_file = idle_dir.join(format!("a-{rev_agent}"));
    let maybe_file = idle_dir.join(format!("a-{rev_agent}+maybe"));
    fs::write(&busy_file, "busy - whole 100\n").unwrap();
    fs::write(&maybe_file, "idle - - 50\n").unwrap();

    let stop_with_judge = json!({
        "hook_event_name": "SubagentStop",
        "session_id": lead_ses,
        "agent_id": rev_agent,
        "cwd": env.repo.to_string_lossy(),
        "last_assistant_message": "Verified cleanly."
    })
    .to_string();
    let out = env.run(&[], stop_with_judge.as_bytes());
    assert_eq!(out.status.code(), Some(0));
    let updated_marker: Value =
        serde_json::from_str(&fs::read_to_string(&marker_file).unwrap()).unwrap();
    assert_eq!(updated_marker["judges"], json!(["other-2"]));
    assert!(
        fs::read_to_string(&busy_file)
            .unwrap()
            .starts_with("idle - whole ")
    );
    assert!(!maybe_file.exists());

    let dot_git_workit = env.repo.join(".git").join("workit");
    let direct_edit = json!({
        "hook_event_name": "PreToolUse",
        "session_id": "ses-1",
        "cwd": env.repo.to_string_lossy(),
        "tool_name": "Write",
        "tool_input": { "file_path": dot_git_workit.to_string_lossy(), "content": "x" }
    })
    .to_string();
    let out = env.run(&["--check-only", "--json"], direct_edit.as_bytes());
    assert_eq!(out.status.code(), Some(4));
    let expected_reason = if cfg!(windows) {
        "write_gate"
    } else {
        "write_reach"
    };
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["reason"],
        expected_reason
    );

    let ytrack_call = json!({
        "hook_event_name": "PreToolUse",
        "session_id": "ses-1",
        "cwd": env.repo.to_string_lossy(),
        "tool_name": "Bash",
        "tool_input": { "command": "ytrack issue view WORK-1" }
    })
    .to_string();
    fs::write(env.config.join("youtrack.json"), "{}\n").unwrap();
    let out = env.run(&["--check-only", "--json"], ytrack_call.as_bytes());
    assert_eq!(out.status.code(), Some(4));
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["reason"],
        "ytrack"
    );
    let _ = fs::remove_file(env.config.join("youtrack.json"));
}
