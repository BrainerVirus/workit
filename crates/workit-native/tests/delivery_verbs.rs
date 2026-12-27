//! Parity and CLI tests for `wk_core::hook::delivery_verbs` and
//! `workit-native hook judge` (#1254 Slice 5).
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

use std::io::{ErrorKind, Write};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};

use serde_json::{Value, json};
use wk_core::hook::delivery_verbs::{
    AskedCall, ScriptDepthError, asked_workit_call, is_allowed_workit_command,
    user_only_workit_call, workit_bypass_flag,
};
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
fn given_shared_delivery_verbs_fixture_when_evaluated_in_rust_then_all_cases_match() {
    let root = repo_root();
    let text = std::fs::read_to_string(root.join("test/fixtures/delivery-verbs.json")).unwrap();
    let fixture: Value = serde_json::from_str(&text).unwrap();

    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let command = case["command"].as_str().unwrap();
        let dialect = match case["dialect"].as_str().unwrap() {
            "posix" => ShellDialect::Posix,
            "powershell" => ShellDialect::PowerShell,
            other => panic!("unknown dialect {other}"),
        };

        let expected_allowed = case["allowed"].as_bool().unwrap();
        if dialect == ShellDialect::Posix {
            assert_eq!(
                is_allowed_workit_command(command),
                expected_allowed,
                "{name}: allowed"
            );
        }

        let expected_bypass = case["bypass"].as_bool().unwrap();
        assert_eq!(
            workit_bypass_flag(command, dialect).is_some(),
            expected_bypass,
            "{name}: bypass"
        );

        let expected_user_only: Option<Vec<&str>> = case["userOnly"]
            .as_array()
            .map(|arr| arr.iter().map(|v| v.as_str().unwrap()).collect());
        assert_eq!(
            user_only_workit_call(command, dialect).map(<[&str]>::to_vec),
            expected_user_only,
            "{name}: userOnly"
        );

        let depth_error = case["depthError"].as_bool().unwrap();
        let asked_res = asked_workit_call(command, dialect);
        if depth_error {
            assert_eq!(
                asked_res,
                Err(ScriptDepthError),
                "{name}: expected depthError"
            );
        } else {
            let expected_asked = case["asked"].as_object().map(|obj| AskedCall {
                verb: match obj["verb"].as_str().unwrap() {
                    "feedback" => "feedback",
                    other => panic!("unexpected asked verb {other}"),
                },
                plain: obj["plain"].as_bool().unwrap(),
            });
            assert_eq!(asked_res, Ok(expected_asked), "{name}: asked");
        }
    }
}

#[test]
fn given_hook_judge_cli_when_invoked_then_json_judgments_caps_and_errors_work() {
    let out = run_judge(&[], b"workit git status && workit pr status");
    assert_eq!(out.status.code(), Some(0));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["allowedWorkit"], json!(true));
    assert_eq!(body["bypassFlag"], Value::Null);
    assert_eq!(body["userOnly"], Value::Null);
    assert_eq!(body["scriptDepthExceeded"], json!(false));

    let depth = run_judge(&[], b"eval eval eval eval eval workit feedback x");
    assert_eq!(depth.status.code(), Some(0));
    let depth_body: Value = serde_json::from_slice(&depth.stdout).unwrap();
    assert_eq!(depth_body["scriptDepthExceeded"], json!(true));

    let capped = run_judge(&["--max-bytes", "8"], b"workit git status");
    assert_eq!(capped.status.code(), Some(4));

    let bad = run_judge(&["--bogus"], b"ls");
    assert_eq!(bad.status.code(), Some(2));
}
