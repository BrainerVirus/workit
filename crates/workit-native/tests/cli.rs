//! Runs the built binary as a user would.
// Helpers outside `#[test]` functions may panic too.
#![allow(clippy::panic)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

/// A directory of its own per test, removed at the end.
struct Temp(PathBuf);

impl Temp {
    fn new(name: &str) -> Self {
        let dir =
            Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap_or_else(|error| panic!("{}: {error}", dir.display()));
        Self(dir)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn native(args: &[&str], store: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_workit-native"))
        .args(args)
        .env("WORKIT_STORE_DIR", store)
        .output()
        .unwrap_or_else(|error| panic!("{error}"))
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

#[test]
fn an_unknown_command_exits_2_with_the_usage() {
    let temp = Temp::new("usage");
    for args in [
        &[][..],
        &["nope"],
        &["store-probe"],
        &["doctor", "extra"],
        &["store"],
        &["store", "doctor", "extra"],
    ] {
        let output = native(args, &temp.0);
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(String::from_utf8_lossy(&output.stderr).starts_with("usage: workit-native"));
    }
}

#[test]
fn doctor_reports_the_place_and_leaves_nothing_there() {
    let temp = Temp::new("doctor");
    let output = native(&["doctor"], &temp.0.join("a").join("store"));
    let text = stdout(&output);
    assert!(output.status.success(), "{text}");
    assert!(text.contains("(not created yet)"), "{text}");
    assert!(text.contains("writable     yes"), "{text}");
    assert!(!text.contains("file system  unknown"), "{text}");
    assert_eq!(fs::read_dir(&temp.0).unwrap().count(), 0);
}

#[test]
fn doctor_fails_when_the_store_has_a_file_for_a_parent() {
    let temp = Temp::new("doctor-file");
    let file = temp.0.join("file");
    fs::write(&file, "").unwrap();
    let output = native(&["doctor"], &file.join("store"));
    assert_eq!(output.status.code(), Some(1));
    assert!(stdout(&output).contains("writable     no"));
}

#[test]
fn store_probe_survives_a_killed_writer_and_cleans_up() {
    let temp = Temp::new("probe");
    let output = native(&["store-probe", temp.0.to_str().unwrap()], &temp.0);
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(output.status.success(), "{report:#}");
    assert_eq!(report["problems"], serde_json::json!([]));
    assert_eq!(report["rows"], 1000);
    assert!(report["killed_process"]["rows"].as_u64().unwrap() >= 1);
    assert_eq!(fs::read_dir(&temp.0).unwrap().count(), 0);
}

#[test]
fn store_probe_names_a_missing_directory() {
    let temp = Temp::new("probe-missing");
    let output = native(
        &["store-probe", temp.0.join("none").to_str().unwrap()],
        &temp.0,
    );
    assert_eq!(output.status.code(), Some(1));
    assert!(!output.stderr.is_empty());
}

/// SQLite takes no path this long on Unix, so the probe fails after it made
/// its directory.
#[cfg(unix)]
#[test]
fn store_probe_names_the_directory_it_leaves_after_an_error() {
    let temp = Temp::new("probe-left");
    let deep = temp.0.join("d".repeat(250)).join("d".repeat(250));
    fs::create_dir_all(&deep).unwrap();
    let output = native(&["store-probe", deep.to_str().unwrap()], &temp.0);
    assert_eq!(output.status.code(), Some(1));
    let left = fs::read_dir(&deep).unwrap().next().unwrap().unwrap().path();
    let text = String::from_utf8_lossy(&output.stderr).into_owned();
    assert!(text.contains(left.to_str().unwrap()), "{text}");
}

/// An empty HOME must not make the store a directory below the current one.
#[test]
fn an_empty_home_is_the_home_of_the_account() {
    let temp = Temp::new("empty-home");
    let path = |set: &str| {
        let output = Command::new(env!("CARGO_BIN_EXE_workit-native"))
            .args(["store", "doctor", "--json"])
            .current_dir(&temp.0)
            .env_remove("WORKIT_STORE_DIR")
            .env_remove("XDG_DATA_HOME")
            .env_remove("HOME")
            .env_remove("USERPROFILE")
            .env_remove("LOCALAPPDATA")
            .envs((set == "empty").then_some(("HOME", "")))
            .output()
            .unwrap();
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        report["path"].as_str().unwrap().to_owned()
    };
    let account = path("unset");
    assert_eq!(path("empty"), account);
    assert!(!Path::new(&account).starts_with(&temp.0), "{account}");
}
