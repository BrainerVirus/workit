//! Rust and `workit-paths.mjs` name the same directories, by one fixture file.
#![allow(clippy::panic, clippy::unwrap_used)]

use std::ffi::OsString;
use std::path::Path;
use std::process::Command;

use serde_json::Value;
use wk_core::store_dir::{
    Platform, config_dir, data_dir, folder_slug, gate_dir, state_dir, store_dir,
};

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
            assert_eq!(answer["data"], data, "data: {name}");
        }
        if set("HOME") || set("USERPROFILE") {
            let env = |var: &str| case["env"][var].as_str().map(OsString::from);
            let home = Path::new(text(case, "account_home"));
            assert_eq!(
                state_dir(platform(case), env, Some(home))
                    .unwrap()
                    .to_str()
                    .unwrap(),
                text(answer, "state"),
                "state: {name}"
            );
            assert_eq!(
                config_dir(platform(case), env, Some(home))
                    .unwrap()
                    .to_str()
                    .unwrap(),
                text(answer, "config"),
                "config: {name}"
            );
        }
    }
    for entry in found["slugs"].as_array().unwrap() {
        let plat = platform(entry);
        let dir = text(entry, "dir");
        let expected = text(entry, "slug");
        assert_eq!(folder_slug(plat, dir), expected, "slug: {dir}");
    }
}

#[test]
fn without_any_home_there_is_no_store() {
    for on in [Platform::Linux, Platform::Macos, Platform::Windows] {
        assert_eq!(store_dir(on, |_| None, None), None);
    }
}
