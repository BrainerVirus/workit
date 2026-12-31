//! What the hook answers to a shell command, asked of the binary itself (#1254).
//!
//! `test/fixtures/shell-judge.json` has the commands: the lead's unless it says
//! otherwise, answered by the binary without `native`. The TypeScript judge is
//! held to the same list (`test/workit-core/hooks/shell-judge-fixture.test.ts`).
//! Every doubt of the reader has a command there that only it leaves to the judge.
#![cfg(unix)]
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{Value, json};

const FIXTURE: &str = include_str!("../../../test/fixtures/shell-judge.json");
const SESSION: &str = "replay-lead";
const AGENT: &str = "replay-lead-agent";
const HOSTS: [&str; 3] = ["claude-code", "codex", "antigravity"];

struct Home(PathBuf);

impl Drop for Home {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write(file: &Path, text: &str) {
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, text).unwrap();
}

impl Home {
    fn lay(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("wk-judge-{name}-{}", std::process::id()));
        fs::create_dir_all(root.join("repo/.git/workit/tasks")).unwrap();
        let home = Self(fs::canonicalize(&root).unwrap());
        write(&home.stamp(""), "busy - - 1\n");
        write(&home.stamp("+place"), "ok");
        home
    }

    fn stamp(&self, beside: &str) -> PathBuf {
        let name = format!("a-{AGENT}{beside}");
        self.0
            .join(".local/state/workit/procs/idle/sessions")
            .join(SESSION)
            .join(name)
    }

    /// Why the binary leaves the call to the judge, or null when it answers with silence.
    fn ask(&self, host: &str, role: &str, command: &Value) -> Value {
        let payload = payload(host, role, &self.0.join("repo"), command);
        let mut child = Command::new(env!("CARGO_BIN_EXE_workit-native"))
            .args(["hook", "run", "--host", host, "--check-only", "--json"])
            .env_clear()
            .env("HOME", &self.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(payload.to_string().as_bytes()).unwrap();
        drop(stdin);
        let done = child.wait_with_output().unwrap();
        let said: Value = serde_json::from_slice(&done.stdout).unwrap();
        match done.status.code() {
            Some(0) => {
                let silent = json!({ "hookSpecificOutput": { "hookEventName": "PreToolUse" } });
                let output = &said["output"];
                assert!(*output == json!({}) || *output == silent, "{payload}");
                Value::Null
            }
            Some(4) => said["reason"].clone(),
            other => panic!("{payload}: exit {other:?}"),
        }
    }
}

fn payload(host: &str, role: &str, cwd: &Path, command: &Value) -> Value {
    if host == "antigravity" {
        return json!({
            "hookEventName": "PreToolUse", "conversationId": SESSION, "cwd": cwd,
            "toolCall": { "name": "run_command", "args": { "CommandLine": command } },
        });
    }
    let mut payload = json!({
        "hook_event_name": "PreToolUse", "session_id": SESSION, "cwd": cwd,
        "tool_name": "Bash", "tool_input": { "command": command },
    });
    if role != "lead" {
        let colon = if host == "codex" { "-" } else { ":" };
        payload["agent_id"] = json!(AGENT);
        payload["agent_type"] = json!(format!("workit{colon}{role}"));
    }
    payload
}

#[test]
fn given_the_shared_calls_when_the_hook_runs_then_it_answers_only_the_ones_it_knows() {
    let home = Home::lay("calls");
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let mut wrong = Vec::new();
    for call in fixture["calls"].as_array().unwrap() {
        let role = call["as"].as_str().unwrap_or("lead");
        for host in HOSTS {
            if host == "antigravity" && role != "lead" {
                continue;
            }
            let found = home.ask(host, role, &call["command"]);
            if found != call["native"] {
                wrong.push(format!("{host}: {}: {found}", call["name"]));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn given_a_long_script_when_the_hook_runs_then_the_judge_answers() {
    let home = Home::lay("long");
    // Each name holds twice the text of the one before.
    let doubled: String = ('b'..='n')
        .zip('a'..)
        .map(|(name, from)| format!("{name}=${from}${from}\n"))
        .collect();
    for (script, reason) in [
        ("ls\n".repeat(1100), "doubt_long"),
        ("echo $(ls)\n".repeat(600), "doubt_long"),
        (format!("a=x\n{doubled}sort $n"), "doubt_expansion"),
    ] {
        assert_eq!(home.ask("codex", "lead", &json!(script)), reason);
    }
}

#[test]
fn given_a_list_of_words_when_the_hook_runs_then_the_judge_answers() {
    let home = Home::lay("list");
    for host in ["codex", "antigravity"] {
        assert_eq!(home.ask(host, "lead", &json!(["ls", "-la"])), "argv");
    }
}

#[test]
fn given_an_agent_without_a_stamp_when_the_hook_runs_then_the_judge_writes_one() {
    let home = Home::lay("stamp");
    fs::remove_file(home.stamp("")).unwrap();
    for host in ["claude-code", "codex"] {
        let found = home.ask(host, "implementer", &json!("ls"));
        assert_eq!(found, "agent_unstamped", "{host}");
    }
}

#[test]
fn given_a_heavy_pattern_of_the_user_when_the_hook_runs_then_the_judge_answers() {
    let home = Home::lay("heavy");
    let ask = |pattern: &str, command: &str| {
        let checks = json!({ "resources": { "heavyCommands": [pattern] } });
        write(
            &home.0.join("repo/.workit/checks.json"),
            &checks.to_string(),
        );
        home.ask("codex", "lead", &json!(command))
    };
    assert_eq!(ask("cat big.txt", "ls"), Value::Null);
    assert_eq!(ask("cat big.txt", "cat a.txt"), "heavy");
    assert_eq!(ask("cat big.txt", "F=cat; $F a.txt"), "heavy");
    assert_eq!(ask("c* big.txt", "ls"), "heavy");
}
