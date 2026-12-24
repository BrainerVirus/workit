//! Rust and `workit-paths.mjs` name the same directories, by one fixture file.
#![allow(clippy::panic, clippy::unwrap_used)]

use std::ffi::OsString;
use std::path::Path;
use std::process::Command;

use serde_json::Value;
use wk_core::store_dir::{Platform, data_dir, gate_dir, store_dir};

const FIXTURE: &str = include_str!("../../../test/fixtures/store-dir.json");

fn cases() -> Vec<Value> {
    serde_json::from_str(FIXTURE).unwrap()
}

fn platform(case: &Value) -> Platform {
    match text(case, "platform") {
        "linux" => Platform::Linux,
        "macos" => Platform::Macos,
        "windows" => Platform::Windows,
        other => panic!("{other}"),
    }
}

fn text<'a>(case: &'a Value, key: &str) -> &'a str {
    case[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key}: {case}"))
}

/// Windows takes both separators; Node writes one, Rust keeps what it got.
fn spelled(platform: Platform, path: &str) -> String {
    match platform {
        Platform::Windows => path.replace('/', r"\"),
        Platform::Linux | Platform::Macos => path.to_owned(),
    }
}

#[test]
fn rust_names_the_directories_of_the_fixture() {
    for case in cases() {
        let on = platform(&case);
        let env = |name: &str| case["env"][name].as_str().map(OsString::from);
        let home = Path::new(text(&case, "account_home"));
        for (key, found) in [
            ("data", data_dir(on, env, Some(home))),
            ("store", store_dir(on, env, Some(home))),
            ("gate", gate_dir(on, home)),
        ] {
            let found = found.unwrap();
            assert_eq!(
                spelled(on, found.to_str().unwrap()),
                text(&case, key),
                "{key}: {}",
                text(&case, "name")
            );
        }
    }
}

#[test]
fn typescript_names_the_directories_of_the_fixture() {
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/data-dirs.mjs");
    let output = Command::new("node")
        .arg(script)
        .output()
        .unwrap_or_else(|error| panic!("this test needs node on PATH: {error}"));
    assert!(output.status.success(), "{output:?}");
    let answers: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
    let cases = cases();
    assert_eq!(answers.len(), cases.len());
    for (case, answer) in cases.iter().zip(&answers) {
        for key in ["data", "gate"] {
            assert_eq!(answer[key], case[key], "{key}: {}", text(case, "name"));
        }
    }
}

#[test]
fn without_any_home_there_is_no_store() {
    for on in [Platform::Linux, Platform::Macos, Platform::Windows] {
        assert_eq!(store_dir(on, |_| None, None), None);
    }
}
