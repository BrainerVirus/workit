//! What a shell command does and what the hook answers to it, held to the
//! TypeScript judge by `test/fixtures/shell-judge.json` (#1254).
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

use serde_json::Value;
use wk_core::hook::raw_git::DirState;
use wk_core::hook::shell_judge::judge_reading;
use wk_core::hook::shell_read::{joined, read_shell};

const FIXTURE: &str = include_str!("../../../test/fixtures/shell-judge.json");

fn cases(kind: &str) -> Vec<Value> {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let cases = fixture[kind].as_array().unwrap().clone();
    assert!(cases.len() > 5, "{kind}");
    cases
}

fn texts(value: &Value) -> Vec<String> {
    let items = value.as_array().unwrap().iter();
    items
        .map(|item| item.as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn given_the_shared_commands_when_read_then_lines_and_written_files_match() {
    for case in cases("reads") {
        let name = &case["name"];
        let read = read_shell(case["command"].as_str().unwrap(), "/home/u")
            .unwrap_or_else(|doubt| panic!("{name}: {doubt}"));
        let mut lines = read.lines.clone();
        let mut wanted: Vec<Vec<String>> = case["lines"]
            .as_array()
            .unwrap()
            .iter()
            .map(texts)
            .collect();
        lines.sort();
        wanted.sort();
        assert_eq!(lines, wanted, "{name}");
        let mut writes: Vec<String> = read
            .writes
            .iter()
            .filter(|write| !write.confined_only)
            .map(
                |write| match joined(&write.dir, write.file.as_deref().unwrap()) {
                    DirState::Known(file) => file,
                    other => panic!("{name}: {other:?}"),
                },
            )
            .collect();
        let mut expected = texts(&case["writes"]);
        writes.sort();
        expected.sort();
        assert_eq!(writes, expected, "{name}");
    }
}

#[test]
fn given_a_command_that_is_not_plain_when_read_then_it_is_doubted() {
    for case in cases("doubts") {
        let read = read_shell(case["command"].as_str().unwrap(), "/home/u")
            .and_then(|read| judge_reading(&read, &[]));
        assert!(read.is_err(), "{}: {read:?}", case["name"]);
    }
}

#[test]
fn given_the_shared_commands_when_judged_then_heavy_work_and_servers_are_found() {
    for case in cases("heavy") {
        let command = case["command"].as_str().unwrap();
        let read = read_shell(command, "/home/u").unwrap();
        let found = judge_reading(&read, &[]);
        assert_eq!(
            found.is_err(),
            case["expected"].as_bool().unwrap(),
            "{command}: {found:?}"
        );
    }
    let read = read_shell("./ci/integration.sh --all", "/home/u").unwrap();
    assert!(judge_reading(&read, &["./ci/*"]).is_err());
    assert!(judge_reading(&read, &["./ci/* --some"]).is_ok());
}

/// The binary on whole calls: the lead's, and those of agents held to their
/// worktree or scratch dir, in a home laid out as the TypeScript test's.
#[cfg(unix)]
mod calls {
    use super::cases;
    use std::fs;
    use std::io::Write;
    use std::os::unix::fs::symlink;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};

    use serde_json::{Value, json};
    use wk_core::sha256;

    const SESSION: &str = "replay-lead";
    const AGENT: &str = "replay-lead-agent";

    struct Home(PathBuf);

    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn key(text: &str) -> String {
        sha256::hex(text.as_bytes())[..32].to_owned()
    }

    fn write(file: &Path, text: &str) {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    fn now() -> String {
        let done = Command::new("date")
            .args(["-u", "+%Y-%m-%dT%H:%M:%S.000Z"])
            .output();
        String::from_utf8(done.unwrap().stdout)
            .unwrap()
            .trim()
            .to_owned()
    }

    fn lay(name: &str) -> (Home, PathBuf) {
        let root =
            std::env::temp_dir().join(format!("wk-shell-judge-{name}-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let home = fs::canonicalize(&root).unwrap();
        let state = home.join(".local/state/workit");
        for name in ["repo", "other", "fresh"] {
            fs::create_dir_all(home.join(name).join(".git/workit/tasks")).unwrap();
        }
        fs::create_dir_all(home.join("plain")).unwrap();
        fs::create_dir_all(home.join("repo/.workit-scratch")).unwrap();
        symlink(home.join("plain"), home.join("repo/.workit-scratch/out")).unwrap();
        // The agent's worktree, as `git worktree add` and `workit fanout` leave it.
        let bound = state.join("worktrees/app/fix");
        let admin = home.join("repo/.git/worktrees/fix");
        write(
            &bound.join(".git"),
            &format!("gitdir: {}\n", admin.display()),
        );
        write(&admin.join("commondir"), "../..\n");
        write(&admin.join("workit-fanout-token"), "x");
        write(
            &state.join(format!(
                "worktree-bind/{}.json",
                key(&format!("{SESSION}\0{AGENT}"))
            )),
            &json!({ "worktree": bound }).to_string(),
        );
        write(
            &state.join(format!("procs/idle/sessions/{SESSION}/a-{AGENT}+place")),
            "ok",
        );
        mark(&home, &home.join("repo"), SESSION, &now());
        mark(&home, &bound, SESSION, &now());
        mark(&home, &home.join("other"), "another-session", &now());
        (Home(root), home)
    }

    fn mark(home: &Path, checkout: &Path, session: &str, at: &str) {
        let file = format!(
            ".local/state/workit/live-sessions/{}.json",
            key(checkout.to_str().unwrap())
        );
        let marker = json!({
            "version": 1, "session": session, "leads": [], "host": "claude_code",
            "pid": null, "checkout": checkout, "heartbeatAt": at,
        });
        write(&home.join(file), &marker.to_string());
    }

    /// The reason the binary leaves the call to the judge, or null when it answers it.
    fn ask(home: &Path, host: &str, role: &str, cwd: &Path, command: &str) -> Value {
        let mut payload = json!({
            "hook_event_name": "PreToolUse", "session_id": SESSION, "cwd": cwd,
            "tool_name": "Bash", "tool_input": { "command": command },
        });
        if role != "lead" {
            let colon = if host == "codex" { "-" } else { ":" };
            payload["agent_id"] = json!(AGENT);
            payload["agent_type"] = json!(format!("workit{colon}{role}"));
        }
        let mut child = Command::new(env!("CARGO_BIN_EXE_workit-native"))
            .args(["hook", "run", "--host", host, "--check-only", "--json"])
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", home)
            .env("WORKIT_STATE_DIR", home.join(".local/state/workit"))
            .env("WORKIT_CONFIG_DIR", home.join(".config/workit"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(payload.to_string().as_bytes()).unwrap();
        drop(stdin);
        let done = child.wait_with_output().unwrap();
        match done.status.code() {
            Some(0) => Value::Null,
            Some(4) => serde_json::from_slice::<Value>(&done.stdout).unwrap()["reason"].clone(),
            other => panic!("{command}: exit {other:?}"),
        }
    }

    fn place(home: &Path, at: &Value) -> PathBuf {
        match at.as_str().unwrap() {
            "bound" => home.join(".local/state/workit/worktrees/app/fix"),
            name => home.join(name),
        }
    }

    #[test]
    fn given_the_shared_calls_when_the_hook_runs_then_it_answers_only_the_listed_ones() {
        let (_keep, home) = lay("calls");
        for call in cases("calls") {
            let cwd = place(&home, &call["at"]);
            let (role, command) = (
                call["as"].as_str().unwrap(),
                call["command"].as_str().unwrap(),
            );
            for host in ["claude-code", "codex"] {
                let found = ask(&home, host, role, &cwd, command);
                assert_eq!(found, call["native"], "{host}: {}", call["name"]);
            }
        }
    }

    #[test]
    fn given_an_old_or_odd_marker_or_binding_when_the_hook_runs_then_the_judge_answers() {
        let (_keep, home) = lay("odd");
        let repo = home.join("repo");
        let edit = "echo ok > notes.txt";
        assert_eq!(ask(&home, "codex", "lead", &repo, edit), Value::Null);
        mark(&home, &repo, SESSION, "2024-01-01T00:00:00.000Z");
        assert_eq!(ask(&home, "codex", "lead", &repo, edit), "live_claim");
        mark(&home, &repo, SESSION, "not a date");
        assert_eq!(ask(&home, "codex", "lead", &repo, edit), "live_claim");

        let bound = place(&home, &json!("bound"));
        assert_eq!(
            ask(&home, "codex", "implementer", &bound, edit),
            Value::Null
        );
        // The worktree is no longer one that Workit made.
        fs::remove_file(home.join("repo/.git/worktrees/fix/workit-fanout-token")).unwrap();
        assert_eq!(ask(&home, "codex", "implementer", &bound, edit), "confined");
    }
}
