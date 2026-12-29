//! Parity and CLI tests for `wk_core::hook::raw_git` and
//! `workit-native hook judge` (#1254 Slice 8).
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

use std::io::{ErrorKind, Write};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};

use serde_json::{Value, json};
use wk_core::hook::raw_git::{
    DirState, ExpandedArgs, RawAction, RawInvocation, raw_action, raw_invocations,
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

fn invocation_to_json(inv: &RawInvocation) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("tool".to_owned(), json!(inv.tool.as_str()));
    match &inv.dir {
        DirState::Current => {
            map.insert("dir".to_owned(), Value::Null);
        }
        DirState::Known(path) => {
            map.insert("dir".to_owned(), json!(path));
        }
        DirState::Unknown => {}
    }
    map.insert("args".to_owned(), json!(inv.args));
    if !inv.config.is_empty() {
        map.insert("config".to_owned(), json!(inv.config));
    }
    if !inv.env.is_empty() {
        map.insert("env".to_owned(), json!(inv.env));
    }
    if let Some(stdin) = &inv.stdin {
        map.insert("stdin".to_owned(), json!(stdin));
    }
    match &inv.expanded {
        ExpandedArgs::None => {}
        ExpandedArgs::Indices(indices) if !indices.is_empty() => {
            map.insert("expanded".to_owned(), json!(indices));
        }
        ExpandedArgs::Indices(_) => {}
        ExpandedArgs::All => {
            map.insert("expanded".to_owned(), json!("all"));
        }
    }
    Value::Object(map)
}

fn action_to_json(action: &RawAction) -> Value {
    let mut map = serde_json::Map::new();
    match action {
        RawAction::Commit { amend } => {
            map.insert("kind".to_owned(), json!("commit"));
            map.insert("amend".to_owned(), json!(amend));
        }
        RawAction::History { verb } => {
            map.insert("kind".to_owned(), json!("history"));
            map.insert("verb".to_owned(), json!(verb));
        }
        RawAction::Push {
            targets,
            blind_force,
            remote,
            tags,
            all_tags,
            deletes,
            deleted,
            all_branches,
            mirror,
            implicit,
            globs,
            matching,
            follow_tags,
            transport,
        } => {
            map.insert("kind".to_owned(), json!("push"));
            map.insert("targets".to_owned(), json!(targets));
            map.insert("blindForce".to_owned(), json!(blind_force));
            map.insert("remote".to_owned(), json!(remote));
            if !tags.is_empty() {
                map.insert("tags".to_owned(), json!(tags));
            }
            if *all_tags {
                map.insert("allTags".to_owned(), json!(true));
            }
            if *deletes {
                map.insert("deletes".to_owned(), json!(true));
            }
            if !deleted.is_empty() {
                map.insert("deleted".to_owned(), json!(deleted));
            }
            if *all_branches {
                map.insert("allBranches".to_owned(), json!(true));
            }
            if *mirror {
                map.insert("mirror".to_owned(), json!(true));
            }
            if *implicit {
                map.insert("implicit".to_owned(), json!(true));
            }
            if !globs.is_empty() {
                let g: Vec<Value> = globs
                    .iter()
                    .map(|g| json!({ "source": g.source, "destination": g.destination }))
                    .collect();
                map.insert("globs".to_owned(), Value::Array(g));
            }
            if *matching {
                map.insert("matching".to_owned(), json!(true));
            }
            if *follow_tags {
                map.insert("followTags".to_owned(), json!(true));
            }
            if *transport {
                map.insert("transport".to_owned(), json!(true));
            }
        }
        RawAction::Merge {
            forge,
            via_api,
            repo,
        } => {
            map.insert("kind".to_owned(), json!("merge"));
            map.insert("forge".to_owned(), json!(forge.as_str()));
            if *via_api {
                map.insert("via".to_owned(), json!("api"));
            }
            if let Some(r) = repo {
                map.insert("repo".to_owned(), json!(r));
            }
        }
        RawAction::PrCreate { forge, repo } => {
            map.insert("kind".to_owned(), json!("pr-create"));
            map.insert("forge".to_owned(), json!(forge.as_str()));
            if let Some(r) = repo {
                map.insert("repo".to_owned(), json!(r));
            }
        }
        RawAction::Forge { forge, grant, repo } => {
            map.insert("kind".to_owned(), json!("forge"));
            map.insert("forge".to_owned(), json!(forge.as_str()));
            map.insert("grant".to_owned(), json!(grant.as_str()));
            if let Some(r) = repo {
                map.insert("repo".to_owned(), json!(r));
            }
        }
        RawAction::PrRead { forge } => {
            map.insert("kind".to_owned(), json!("pr-read"));
            map.insert("forge".to_owned(), json!(forge.as_str()));
        }
        RawAction::RefWrite {
            forge,
            tag,
            branch,
            ref_name,
            repo,
            setting,
            unread,
        } => {
            map.insert("kind".to_owned(), json!("ref-write"));
            map.insert("forge".to_owned(), json!(forge.as_str()));
            map.insert("tag".to_owned(), json!(tag));
            map.insert("branch".to_owned(), json!(branch));
            if let Some(r) = ref_name {
                map.insert("ref".to_owned(), json!(r));
            }
            if let Some(r) = repo {
                map.insert("repo".to_owned(), json!(r));
            }
            if *setting {
                map.insert("setting".to_owned(), json!(true));
            }
            if *unread {
                map.insert("unread".to_owned(), json!(true));
            }
        }
    }
    Value::Object(map)
}

#[test]
fn given_shared_raw_git_fixture_when_classified_in_rust_then_all_cases_match() {
    let root = repo_root();
    let text = std::fs::read_to_string(root.join("test/fixtures/raw-git.json")).unwrap();
    let fixture: Value = serde_json::from_str(&text).unwrap();

    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let command = case["command"].as_str().unwrap();
        let dialect = match case["dialect"].as_str().unwrap() {
            "posix" => ShellDialect::Posix,
            "powershell" => ShellDialect::PowerShell,
            other => panic!("unknown dialect {other}"),
        };
        let expects_error = case
            .get("analysisError")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let res = raw_invocations(command, dialect, Some("/home/tester"));
        if expects_error {
            assert!(res.is_err(), "{name}: expected analysisError, got {res:?}");
            continue;
        }
        let invs = res.unwrap_or_else(|e| panic!("{name}: unexpected error: {e:?}"));
        let actual_invs: Vec<Value> = invs.iter().map(invocation_to_json).collect();
        assert_eq!(
            Value::Array(actual_invs),
            case["invocations"],
            "{name}: invocations mismatch"
        );
        let actual_acts: Vec<Value> = invs
            .iter()
            .map(|inv| raw_action(inv).as_ref().map_or(Value::Null, action_to_json))
            .collect();
        assert_eq!(
            Value::Array(actual_acts),
            case["actions"],
            "{name}: actions mismatch"
        );
    }
}

#[test]
fn given_hook_judge_cli_when_given_raw_git_commands_then_invocations_and_actions_are_returned() {
    let out = run_judge(&[], b"git push -f origin main");
    assert_eq!(out.status.code(), Some(0));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["rawAnalysisError"], Value::Null);
    assert_eq!(body["rawInvocations"][0]["tool"], json!("git"));
    assert_eq!(body["rawActions"][0]["kind"], json!("push"));
    assert_eq!(body["rawActions"][0]["blindForce"], json!(true));
    assert_eq!(body["rawActions"][0]["remote"], json!("origin"));
    assert_eq!(body["rawActions"][0]["targets"], json!(["main"]));

    let gql = run_judge(
        &[],
        b"gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"1\"}) { clientMutationId } }'",
    );
    assert_eq!(gql.status.code(), Some(0));
    let gql_body: Value = serde_json::from_slice(&gql.stdout).unwrap();
    assert_eq!(
        gql_body["rawActions"][0],
        json!({ "kind": "merge", "forge": "gh", "via": "api" })
    );

    let nested = format!("{}echo x{}", "$(".repeat(70), ")".repeat(70));
    let err_out = run_judge(&[], nested.as_bytes());
    assert_eq!(err_out.status.code(), Some(0));
    let err_body: Value = serde_json::from_slice(&err_out.stdout).unwrap();
    assert!(
        err_body["rawAnalysisError"].is_string(),
        "expected rawAnalysisError string, got {err_body}"
    );
}
