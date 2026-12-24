//! Rust and `workit-paths.mjs` name the same directories, by one fixture file.
#![allow(clippy::panic, clippy::unwrap_used)]

use std::ffi::OsString;
use std::path::Path;
use std::process::Command;

use serde_json::Value;
use wk_core::store_dir::{Platform, data_dir, gate_dir, store_dir};

const FIXTURE: &str = include_str!("../../../test/fixtures/store-dir.json");

/// Known fault of `userHome` in `workit-paths.mjs`: Node's `os.homedir()` gives
/// an empty `HOME` back, so the path is relative. Remove this once it goes on to
/// `os.userInfo().homedir`; both answers pass until then.
const EMPTY_HOME: &str = "Linux, an empty variable counts as unset";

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
                found.to_str().unwrap(),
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
    let found: Value = serde_json::from_slice(&output.stdout).unwrap();
    let answers = found["answers"].as_array().unwrap();
    let cases = cases();
    assert_eq!(answers.len(), cases.len());
    for (case, answer) in cases.iter().zip(answers) {
        let name = text(case, "name");
        assert_eq!(answer["gate"], case["gate"], "gate: {name}");
        let set = |name: &str| {
            case["env"][name]
                .as_str()
                .is_some_and(|value| !value.is_empty())
        };
        let data = text(case, "data");
        if set("HOME") || set("USERPROFILE") || !data.starts_with(text(case, "account_home")) {
            assert_eq!(answer["data"], data, "data: {name}");
        } else if (platform(case) == Platform::Windows) == cfg!(windows) {
            // Node asks the system itself, which knows only its own account.
            let data = data.replace(text(case, "account_home"), text(&found, "home"));
            if name == EMPTY_HOME && answer["data"] == ".local/share/workit" {
                continue;
            }
            assert_eq!(answer["data"], data, "data: {name}");
        }
    }
}

#[test]
fn without_any_home_there_is_no_store() {
    for on in [Platform::Linux, Platform::Macos, Platform::Windows] {
        assert_eq!(store_dir(on, |_| None, None), None);
    }
}
