//! What the hook answers to a shell command, asked of the binary itself (#1254).
//!
//! `test/fixtures/shell-judge.json` has the commands: the lead's in `repo` unless
//! it says otherwise, answered by the binary without `native`. The TypeScript judge
//! is held to the same list (`test/workit-core/hooks/shell-judge-fixture.test.ts`).
//! Every doubt of the reader has a command there that only it leaves to the judge.
#![cfg(unix)]
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

use std::ffi::OsStr;
use std::fs;
use std::io::Write;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{Value, json};
use wk_core::sha256;

const FIXTURE: &str = include_str!("../../../test/fixtures/shell-judge.json");
const GUARDED: &str = include_str!("../../../test/fixtures/guard-paths.json");
const SESSION: &str = "replay-lead";
const AGENT: &str = "replay-lead-agent";
const HOSTS: [&str; 3] = ["claude-code", "codex", "antigravity"];
const EDIT: &str = "echo ok > notes.txt";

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
    let text = String::from_utf8(done.unwrap().stdout).unwrap();
    text.trim().to_owned()
}

impl Home {
    /// Its name has capitals, which macOS ignores in a path but not in a marker's name.
    fn lay(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("Wk-Judge-{name}-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let home = Self(fs::canonicalize(&root).unwrap());
        for name in ["repo", "other", "fresh", "plain/nested"] {
            for kind in ["tasks", "ledger", "notes"] {
                fs::create_dir_all(home.at(name).join(".git/workit").join(kind)).unwrap();
            }
        }
        for dir in [
            "repo/src",
            "repo/.workit-scratch",
            // By these names a `cd` that reads its word as a text goes on.
            "repo/-",
            "repo/$X",
            "other/src",
            "plain/sub",
            "bare/objects",
            "bare/workit/ledger",
        ] {
            fs::create_dir_all(home.at(dir)).unwrap();
        }
        write(&home.at("bare/HEAD"), "ref: refs/heads/main\n");
        fs::create_dir_all(home.state("approvals")).unwrap();
        // The agent's worktree, as `git worktree add` and `workit fanout` leave it.
        let bound = home.at("bound");
        let admin = home.at("repo/.git/worktrees/fix");
        write(
            &bound.join(".git"),
            &format!("gitdir: {}\n", admin.display()),
        );
        write(&admin.join("commondir"), "../..\n");
        write(&admin.join("workit-fanout-token"), "x");
        write(&home.binding(), &json!({ "worktree": bound }).to_string());
        write(&home.stamp(""), "busy - - 1\n");
        write(&home.stamp("+place"), "ok");
        for (to, link) in [
            (home.at("plain"), home.at("repo/.workit-scratch/out")),
            (home.at("repo/.git/workit/notes"), home.at("repo/link")),
            (home.at("other/src"), bound.join("link")),
            (home.at("other/src"), home.at("linked")),
            (home.at("plain"), home.at("other/to-plain")),
            (home.at("bare/workit"), home.at("shelf")),
            (home.state(""), home.at("repo/up")),
            (home.at("other/a.txt"), home.at("plain/sub/a.txt")),
        ] {
            symlink(to, link).unwrap();
        }
        home.mark("repo", SESSION, &now());
        home.mark("bound", SESSION, &now());
        home.mark("other", "another-session", &now());
        home
    }

    fn at(&self, place: &str) -> PathBuf {
        match place {
            "bound" => self.state("worktrees/app/fix"),
            name => self.0.join(name),
        }
    }

    fn state(&self, name: &str) -> PathBuf {
        self.0.join(".local/state/workit").join(name)
    }

    fn stamp(&self, beside: &str) -> PathBuf {
        self.state(&format!("procs/idle/sessions/{SESSION}/a-{AGENT}{beside}"))
    }

    fn binding(&self) -> PathBuf {
        let name = key(&format!("{SESSION}\0{AGENT}"));
        self.state(&format!("worktree-bind/{name}.json"))
    }

    fn mark(&self, place: &str, session: &str, at: &str) {
        let checkout = self.at(place);
        let name = key(checkout.to_str().unwrap());
        let marker = json!({
            "version": 1, "session": session, "leads": [], "host": "claude_code",
            "pid": null, "checkout": checkout, "heartbeatAt": at,
        });
        write(
            &self.state(&format!("live-sessions/{name}.json")),
            &marker.to_string(),
        );
    }

    /// Why the binary leaves the call to the judge, or null when it answers with silence.
    fn send(&self, host: &str, payload: &Value, env: &[(&str, &OsStr)]) -> Value {
        let mut child = Command::new(env!("CARGO_BIN_EXE_workit-native"))
            .args(["hook", "run", "--host", host, "--check-only", "--json"])
            .env_clear()
            .env("HOME", &self.0)
            .env("WORKIT_STATE_DIR", self.state(""))
            .env("WORKIT_CONFIG_DIR", self.at(".config/workit"))
            .envs(env.iter().copied())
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

    fn ask(&self, host: &str, role: &str, place: &str, command: &str) -> Value {
        let payload = payload(host, role, &self.at(place), &json!(command));
        self.send(host, &payload, &[])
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
    let home = Home::lay("Calls");
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let mut wrong = Vec::new();
    for call in fixture["calls"].as_array().unwrap() {
        let or = |field: &str, usual| call[field].as_str().unwrap_or(usual);
        let (role, place) = (or("as", "lead"), or("at", "repo"));
        for host in HOSTS {
            if host == "antigravity" && role != "lead" {
                continue;
            }
            let found = home.ask(host, role, place, or("command", ""));
            if found != call["native"] {
                wrong.push(format!("{host}: {}: {found}", or("name", "")));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// Places the reader does not clear, whoever asks.
#[test]
fn given_a_write_near_what_workit_keeps_when_the_hook_runs_then_the_judge_answers() {
    let home = Home::lay("Near");
    fs::create_dir_all(home.at(".config/workit")).unwrap();
    for command in [
        "rm ~/.local/state",
        "rm ~/.local/state/workit/scratch",
        "echo x > ~/.local/state/workit/new.txt",
        "rm ~/.config",
        "cd ~/.config && echo x > workit/a.txt",
        "mkdir .git/a",
        "rm .git/workit/notes",
        "rm ~/plain/nested",
        "cd ~/shelf && rm ledger",
    ] {
        let found = home.ask("codex", "lead", "repo", command);
        assert_eq!(found, "write_reach", "{command}");
    }
    // A link in another checkout: the link itself, and the file behind it.
    for command in ["rm ~/other/to-plain", "cp ../a.txt ~/plain/sub"] {
        let found = home.ask("codex", "implementer", "bound", command);
        assert_eq!(found, "confined", "{command}");
    }
}

/// The list that every host's judge refuses (`test/workit-core/hooks/guard-paths.test.ts`).
#[test]
fn given_another_spelling_of_a_guarded_path_when_a_command_writes_it_then_the_judge_answers() {
    let home = Home::lay("Guarded");
    fs::create_dir_all(home.at(".config/workit")).unwrap();
    let list: Value = serde_json::from_str(GUARDED).unwrap();
    let texts = |list: &Value| -> Vec<String> { serde_json::from_value(list.clone()).unwrap() };
    let mut calls: Vec<String> = [&list["unset"], &list["defaults"]]
        .into_iter()
        .flat_map(texts)
        .map(|command| command.replace("<state>", ".local/state"))
        .collect();
    for variable in list["variables"].as_array().unwrap() {
        let [name, tail] = texts(variable).try_into().unwrap();
        for spelling in texts(&list["spellings"]) {
            let file = spelling.replace("NAME", &name).replace("TAIL", &tail);
            for write in ["rm", "echo x >", "mkdir", "cp a.txt", "sed -i p"] {
                calls.push(format!("{write} {file}"));
            }
        }
    }
    assert!(calls.len() > 120, "{}", calls.len());
    let above = home.at(".local/state");
    let env = [("XDG_STATE_HOME", above.as_os_str())];
    for command in &calls {
        for host in HOSTS {
            let asked = payload(host, "lead", &home.at("repo"), &json!(command));
            assert_ne!(
                home.send(host, &asked, &env),
                Value::Null,
                "{host}: {command}"
            );
        }
    }
}

#[test]
fn given_a_long_script_when_the_hook_runs_then_the_judge_answers() {
    let home = Home::lay("Long");
    // Each name holds twice the text of the one before.
    let doubled: String = ('b'..='n')
        .zip('a'..)
        .map(|(name, from)| format!("{name}=${from}${from}\n"))
        .collect();
    let folders: String = (0..9)
        .map(|at| {
            fs::create_dir(home.at("plain").join(at.to_string())).unwrap();
            format!("cd ~/plain/{at}\n")
        })
        .collect();
    for (script, reason) in [
        (format!("{folders}ls > a.txt"), "doubt_directory"),
        ("ls\n".repeat(1100), "doubt_long"),
        ("echo $(ls)\n".repeat(600), "doubt_long"),
        ("ls > a.txt\n".repeat(300), "doubt_long"),
        (format!("a=x\n{doubled}ls > $n"), "doubt_target"),
    ] {
        assert_eq!(home.ask("codex", "lead", "repo", &script), reason);
    }
}

#[test]
fn given_a_caller_the_payload_does_not_settle_when_the_hook_runs_then_the_judge_answers() {
    let home = Home::lay("Caller");
    let repo = home.at("repo");
    let read = json!("ls");
    let on = |host: &str| payload(host, "lead", &repo, &read);
    let with = |host: &str, field: &str, value: Value| {
        let mut payload = on(host);
        payload[field] = value;
        payload
    };
    // Words of a list are not a command line.
    for host in ["codex", "antigravity"] {
        let listed = payload(host, "lead", &repo, &json!(["bash", "-lc", "ls"]));
        assert_eq!(home.send(host, &listed, &[]), "caller_unsure", "{host}");
    }
    for host in ["claude-code", "codex"] {
        let mut unnamed = with(host, "agent_type", json!("workit:reviewer"));
        assert_eq!(home.send(host, &unnamed, &[]), "caller_unsure", "{host}");
        unnamed["agent_id"] = json!("");
        assert_eq!(home.send(host, &unnamed, &[]), "caller_unsure", "{host}");
        let no_session = with(host, "session_id", json!(""));
        assert_eq!(home.send(host, &no_session, &[]), "caller_unsure", "{host}");
        for cwd in [json!("."), json!(home.at("missing")), Value::Null] {
            let astray = with(host, "cwd", cwd);
            assert_ne!(home.send(host, &astray, &[]), Value::Null, "{astray}");
        }
    }
    let host = "antigravity";
    let agent = with(host, "agent_id", json!("a"));
    assert_ne!(home.send(host, &agent, &[]), Value::Null);
    let empty = with(host, "agentId", json!(""));
    assert_eq!(home.send(host, &empty, &[]), "caller_unsure");
    let unnamed = with(host, "conversationId", json!(""));
    assert_eq!(home.send(host, &unnamed, &[]), "caller_unsure");
    let other = OsStr::new("another");
    let child = [("ANTIGRAVITY_ROOT_CONVERSATION_ID", other)];
    assert_eq!(home.send(host, &on(host), &child), "subagent");
    let thread = [("T3CODE_THREAD_ID", other)];
    assert_eq!(home.send(host, &on(host), &thread), "caller_unsure");
    let astray = with(host, "cwd", Value::Null);
    assert_eq!(home.send(host, &astray, &[]), "no_cwd");
}

#[test]
fn given_an_agent_without_a_stamp_when_the_hook_runs_then_the_judge_writes_one() {
    let home = Home::lay("Stamp");
    fs::remove_file(home.stamp("")).unwrap();
    for host in ["claude-code", "codex"] {
        let found = home.ask(host, "implementer", "bound", "ls");
        assert_eq!(found, "agent_unstamped", "{host}");
    }
}

#[test]
fn given_an_environment_that_moves_a_command_when_the_hook_runs_then_the_judge_answers() {
    let home = Home::lay("Env");
    let ask = |command: &str, name: &str| {
        let payload = payload("codex", "lead", &home.at("repo"), &json!(command));
        home.send("codex", &payload, &[(name, home.at("other").as_os_str())])
    };
    let moved = "cd src; echo x > a.txt";
    assert_eq!(home.ask("codex", "lead", "repo", moved), Value::Null);
    assert_eq!(ask(moved, "CDPATH"), "doubt_directory");
    assert_eq!(ask(EDIT, "GIT_DIR"), "doubt_git_env");
}

#[test]
fn given_an_old_or_odd_marker_when_the_hook_runs_then_the_judge_answers() {
    let home = Home::lay("Marker");
    let ask = || home.ask("codex", "lead", "repo", EDIT);
    assert_eq!(ask(), Value::Null);
    for (session, at) in [
        (SESSION, "2024-01-01T00:00:00.000Z"),
        (SESSION, "2999-01-01T00:00:00.000Z"),
        (SESSION, "not a date"),
        ("another-session", now().as_str()),
    ] {
        home.mark("repo", session, at);
        assert_eq!(ask(), "live_claim", "{session} {at}");
    }
}

#[test]
fn given_an_agent_not_held_to_a_worktree_when_the_hook_runs_then_the_judge_answers() {
    let home = Home::lay("Bound");
    let ask = |place: &str| home.ask("codex", "implementer", place, EDIT);
    assert_eq!(ask("bound"), Value::Null);
    // The host's own isolation has a rule of its own, wherever the file is.
    let isolated = "plain/.claude/worktrees/a";
    fs::create_dir_all(home.at(isolated)).unwrap();
    assert_eq!(ask(isolated), "confined_host");
    // The worktree is no longer one that Workit made.
    let token = home.at("repo/.git/worktrees/fix/workit-fanout-token");
    fs::remove_file(&token).unwrap();
    assert_eq!(ask("bound"), "confined");
    write(&token, "x");
    fs::remove_file(home.binding()).unwrap();
    assert_eq!(ask("bound"), "confined");
}

#[test]
fn given_a_heavy_pattern_of_the_user_when_the_hook_runs_then_the_judge_answers() {
    let home = Home::lay("Heavy");
    let checks = home.at("repo/.workit/checks.json");
    write(
        &checks,
        r#"{ "resources": { "heavyCommands": ["cat big.txt"] } }"#,
    );
    assert_eq!(home.ask("codex", "lead", "repo", "ls"), Value::Null);
    for command in ["cat a.txt", "F=cat; $F a.txt"] {
        assert_eq!(home.ask("codex", "lead", "repo", command), "heavy");
    }
    write(
        &checks,
        r#"{ "resources": { "heavyCommands": ["c* big.txt"] } }"#,
    );
    assert_eq!(home.ask("codex", "lead", "repo", "ls"), "heavy");
}

/// macOS opens a file by its name in any case.
#[cfg(target_os = "macos")]
#[test]
fn given_a_guarded_name_in_another_case_when_the_hook_runs_then_the_judge_answers() {
    let home = Home::lay("Case");
    fs::create_dir_all(home.at(".config/workit")).unwrap();
    let write = "echo x > ~/.CONFIG/WORKIT/a.txt";
    assert_ne!(home.ask("codex", "lead", "repo", write), Value::Null);
}
