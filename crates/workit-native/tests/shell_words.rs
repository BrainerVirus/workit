//! Parity and CLI tests for `wk_core::hook::shell_words`, `shell_wrappers`,
//! and `workit-native hook words` (#1254 Slice 3).
#![allow(clippy::indexing_slicing, clippy::panic, clippy::unwrap_used)]

use std::collections::BTreeMap;
use std::io::{ErrorKind, Write};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};

use serde_json::{Value, json};
use wk_core::hook::shell_words::{MAX_NESTING, Segment, SegmentOptions, ShellDialect, segments_of};
use wk_core::hook::shell_wrappers::unwrap;

const BIN: &str = env!("CARGO_BIN_EXE_workit-native");

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn run_words(args: &[&str], stdin_bytes: &[u8]) -> Output {
    let mut child = Command::new(BIN)
        .arg("hook")
        .arg("words")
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

fn segment_without_spans(seg: &Segment) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("words".to_owned(), json!(seg.words));
    map.insert("redirects".to_owned(), json!(seg.redirects));
    if let Some(group) = seg.group {
        map.insert("group".to_owned(), json!(group.as_str()));
    }
    if seg.pipe {
        map.insert("pipe".to_owned(), json!(true));
    }
    if seg.conditional {
        map.insert("conditional".to_owned(), json!(true));
    }
    if !seg.stdin.is_empty() {
        map.insert("stdin".to_owned(), json!(seg.stdin));
    }
    if !seg.inputs.is_empty() {
        map.insert("inputs".to_owned(), json!(seg.inputs));
    }
    if !seg.expands.is_empty() {
        map.insert("expands".to_owned(), json!(seg.expands));
    }
    if !seg.subs.is_empty() {
        map.insert("subs".to_owned(), json!(seg.subs));
    }
    if let Some(why) = &seg.unanalyzable {
        map.insert("unanalyzable".to_owned(), json!(why));
    }
    Value::Object(map)
}

fn strip_spans(mut val: Value) -> Value {
    if let Some(arr) = val.as_array_mut() {
        for seg in arr {
            if let Some(obj) = seg.as_object_mut() {
                obj.remove("spans");
                obj.remove("redirectSpans");
            }
        }
    }
    val
}

#[test]
fn given_shared_shell_words_fixture_when_compared_with_typescript_then_segments_and_span_slices_match()
 {
    let root = repo_root();
    let fixture_text =
        std::fs::read_to_string(root.join("test/fixtures/shell-words.json")).unwrap();
    let fixture: Value = serde_json::from_str(&fixture_text).unwrap();

    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/shell-words.mjs");
    let ts_out = Command::new("node").arg(&script).output().unwrap();
    assert!(
        ts_out.status.success(),
        "node shell-words.mjs failed: {}",
        String::from_utf8_lossy(&ts_out.stderr)
    );
    let ts_payload: Value = serde_json::from_slice(&ts_out.stdout).unwrap();
    let ts_results = ts_payload["fixture"].as_array().unwrap();
    let cases = fixture["segments"].as_array().unwrap();
    assert_eq!(cases.len(), ts_results.len());

    for (case, ts) in cases.iter().zip(ts_results.iter()) {
        let name = case["name"].as_str().unwrap();
        let command = case["command"].as_str().unwrap();
        let dialect = match case["dialect"].as_str().unwrap() {
            "posix" => ShellDialect::Posix,
            "powershell" => ShellDialect::PowerShell,
            other => panic!("unknown dialect {other}"),
        };
        let spans = case["spans"].as_bool().unwrap_or(false);
        let budget = case["budget"].as_u64().map(|n| usize::try_from(n).unwrap());

        let rust_segs = segments_of(command, dialect, SegmentOptions { spans, budget });
        let rust_json = Value::Array(rust_segs.iter().map(segment_without_spans).collect());
        let ts_json = strip_spans(ts["segments"].clone());
        assert_eq!(
            rust_json, ts_json,
            "segment mismatch on case '{name}' (command: {command:?})"
        );

        if spans {
            let rust_slices: Vec<Value> = rust_segs
                .iter()
                .map(|seg| {
                    let words: Vec<&str> = seg
                        .spans
                        .iter()
                        .map(|&(a, b)| command.get(a..b).unwrap())
                        .collect();
                    let redirects: Vec<&str> = seg
                        .redirect_spans
                        .iter()
                        .map(|&(a, b)| command.get(a..b).unwrap())
                        .collect();
                    json!({ "words": words, "redirects": redirects })
                })
                .collect();
            assert_eq!(
                Value::Array(rust_slices),
                ts["slices"],
                "span slice mismatch on case '{name}'"
            );
            if command.is_ascii() {
                for (r, t) in rust_segs
                    .iter()
                    .zip(ts["segments"].as_array().unwrap().iter())
                {
                    let r_spans = if r.spans.is_empty() {
                        Value::Null
                    } else {
                        json!(r.spans)
                    };
                    assert_eq!(r_spans, t["spans"], "ASCII spans mismatch on '{name}'");
                    let r_rspans = if r.redirect_spans.is_empty() {
                        Value::Null
                    } else {
                        json!(r.redirect_spans)
                    };
                    assert_eq!(
                        r_rspans, t["redirectSpans"],
                        "ASCII redirectSpans mismatch on '{name}'"
                    );
                }
            }
        }
    }

    let oracle_results = ts_payload["oracle"].as_array().unwrap();
    // Sanity floor on the shell-oracle allowlist (89 entries; shrinks as disagreements close).
    assert!(
        oracle_results.len() >= 80,
        "expected >= 80 oracle entries, got {}",
        oracle_results.len()
    );
    for ts in oracle_results {
        let name = ts["name"].as_str().unwrap();
        let command = ts["command"].as_str().unwrap();
        let dialect = match ts["dialect"].as_str().unwrap() {
            "posix" => ShellDialect::Posix,
            "powershell" => ShellDialect::PowerShell,
            other => panic!("unknown dialect {other}"),
        };
        let rust_segs = segments_of(
            command,
            dialect,
            SegmentOptions {
                spans: true,
                budget: None,
            },
        );
        let rust_json = Value::Array(rust_segs.iter().map(segment_without_spans).collect());
        let ts_json = strip_spans(ts["segments"].clone());
        assert_eq!(
            rust_json, ts_json,
            "oracle mismatch on '{name}' (command: {command:?})"
        );
    }
}

#[test]
fn given_shared_wrapper_fixture_when_unwrapped_then_rust_matches_expected() {
    let root = repo_root();
    let fixture_text =
        std::fs::read_to_string(root.join("test/fixtures/shell-words.json")).unwrap();
    let fixture: Value = serde_json::from_str(&fixture_text).unwrap();

    for case in fixture["wrappers"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let words: Vec<&str> = case["words"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        let res = unwrap(&words);
        let expected = &case["expected"];
        assert_eq!(
            res.at,
            usize::try_from(expected["at"].as_u64().unwrap()).unwrap(),
            "{name}: at"
        );
        let exp_env: BTreeMap<String, String> = expected["env"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
            .collect();
        assert_eq!(res.env, exp_env, "{name}: env");
        let exp_wrappers: Vec<String> = expected["wrappers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        assert_eq!(res.wrappers, exp_wrappers, "{name}: wrappers");
        assert_eq!(
            res.chdir.as_deref(),
            expected["chdir"].as_str(),
            "{name}: chdir"
        );
        assert_eq!(
            res.split.as_deref(),
            expected["split"].as_str(),
            "{name}: split"
        );
    }
}

#[test]
fn given_hook_words_cli_when_invoked_then_json_flags_and_caps_work() {
    let out = run_words(&["--spans"], b"git status | grep foo > out.txt");
    assert_eq!(out.status.code(), Some(0));
    let body: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body.as_array().unwrap().len(), 2);
    assert_eq!(body[0]["words"], json!(["git", "status"]));
    assert_eq!(body[0]["pipe"], json!(true));
    assert_eq!(body[1]["redirects"], json!(["out.txt"]));

    let ps = run_words(&["--dialect", "powershell"], b"Write-Host 'it''s'");
    assert_eq!(ps.status.code(), Some(0));
    let ps_body: Value = serde_json::from_slice(&ps.stdout).unwrap();
    assert_eq!(ps_body[0]["words"], json!(["Write-Host", "it's"]));

    let big = vec![b'a'; 256];
    let capped = run_words(&["--max-bytes", "64"], &big);
    assert_eq!(capped.status.code(), Some(4));
    let capped_body: Value = serde_json::from_slice(&capped.stdout).unwrap();
    assert_eq!(
        capped_body[0]["unanalyzable"],
        json!("input exceeds byte limit")
    );

    let bad = run_words(&["--unknown"], b"ls");
    assert_eq!(bad.status.code(), Some(2));

    let mut deep = String::new();
    for _ in 0..=MAX_NESTING + 1 {
        deep.push_str("$(");
    }
    deep.push_str("ls");
    for _ in 0..=MAX_NESTING + 1 {
        deep.push(')');
    }
    let deep_out = run_words(&[], deep.as_bytes());
    assert_eq!(deep_out.status.code(), Some(0));
    let deep_body: Value = serde_json::from_slice(&deep_out.stdout).unwrap();
    assert_eq!(
        deep_body[0]["unanalyzable"],
        json!("substitutions nest too deep")
    );
}
