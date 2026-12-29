//! Parity and CLI tests for `wk_core::hook::raw_git` and
//! `workit-native hook judge` (#1254 Slice 8).
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

use std::io::{ErrorKind, Write};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};

use serde_json::{Value, json};
use wk_core::hook::raw_git::raw_invocations;
use wk_core::hook::shell_words::ShellDialect;

const BIN: &str = env!("CARGO_BIN_EXE_workit-native");

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn run_judge(args: &[&str], stdin_bytes: &[u8]) -> Output {
    let mut child = Command::new(BIN)
        .arg("hook")
        .arg("judge")
        .args(args)
        .env("HOME", "/home/tester")
        .env("USERPROFILE", "/home/tester")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    if let Err(err) = stdin.write_all(stdin_bytes) {
        assert_eq!(
            err.kind(),
            ErrorKind::BrokenPipe,
            "stdin write failed: {err}"
        );
    }
    drop(stdin);
    child.wait_with_output().unwrap()
}

#[test]
fn given_shared_raw_git_fixture_when_evaluated_via_hook_judge_then_all_cases_match() {
    let root = repo_root();
    let text = std::fs::read_to_string(root.join("test/fixtures/raw-git.json")).unwrap();
    let fixture: Value = serde_json::from_str(&text).unwrap();

    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let command = case["command"].as_str().unwrap();
        let dialect_str = case["dialect"].as_str().unwrap();
        let dialect = match dialect_str {
            "posix" => ShellDialect::Posix,
            "powershell" => ShellDialect::PowerShell,
            other => panic!("unknown dialect {other}"),
        };
        let expects_error = case
            .get("analysisError")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let out = run_judge(&["--dialect", dialect_str], command.as_bytes());
        assert_eq!(out.status.code(), Some(0), "{name}: exit code");
        let body: Value = serde_json::from_slice(&out.stdout).unwrap();

        if expects_error {
            assert!(
                raw_invocations(command, dialect, Some("/home/tester")).is_err(),
                "{name}: expected wk_core analysisError"
            );
            assert!(
                body["rawAnalysisError"].is_string(),
                "{name}: expected CLI rawAnalysisError string, got {body}"
            );
            continue;
        }

        assert_eq!(
            body["rawAnalysisError"],
            Value::Null,
            "{name}: unexpected rawAnalysisError"
        );
        assert_eq!(
            body["rawInvocations"], case["invocations"],
            "{name}: invocations mismatch"
        );
        assert_eq!(
            body["rawActions"], case["actions"],
            "{name}: actions mismatch"
        );
    }
}

#[test]
fn given_hook_judge_cli_when_given_caps_and_bad_args_then_exit_codes_hold() {
    let out = run_judge(&[], b"git push -f origin main");
    assert_eq!(out.status.code(), Some(0));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["rawActions"][0]["blindForce"], json!(true));

    let capped = run_judge(&["--max-bytes", "4"], b"git push origin main");
    assert_eq!(capped.status.code(), Some(4));

    let bad = run_judge(&["--dialect", "cmd"], b"git status");
    assert_eq!(bad.status.code(), Some(2));
}
