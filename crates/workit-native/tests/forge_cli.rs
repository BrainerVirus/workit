#![recursion_limit = "256"]
#![allow(clippy::expect_used, clippy::indexing_slicing)]

use std::fs;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::{Command, Output};
#[cfg(unix)]
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;
use wk_core::forge::{
    ForgeKind, Mergeable, NextInput, PrState, Readiness, ReadinessInput, ReportedChecks,
    UnreportedPolicy, babysit_action, blockers_of, next_action, poll_delay, readiness,
};

#[cfg(unix)]
fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_workit-native")
}

fn fixture_path() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("test/fixtures/forge-readiness.json")
}

#[cfg(unix)]
fn temp_dir(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "workit-forge-cli-{name}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).expect("mkdir");
    dir
}

#[test]
fn forge_readiness_fixture_matches_wk_core_rules() {
    let raw = fs::read_to_string(fixture_path()).expect("read fixture");
    let doc: Value = serde_json::from_str(&raw).expect("parse fixture");

    for case in doc["readiness"].as_array().expect("readiness array") {
        let name = case["name"].as_str().expect("name");
        let inp = &case["input"];
        let actual = readiness(&ReadinessInput {
            reported: ReportedChecks {
                failing: inp["reported"]["failing"].as_bool().expect("failing"),
                pending: inp["reported"]["pending"].as_bool().expect("pending"),
                passing: inp["reported"]["passing"].as_bool().expect("passing"),
            },
            missing_required: inp["missingRequired"].as_bool().expect("missingRequired"),
            ci: inp["ci"].as_bool(),
            head_polled: inp["headPolled"].as_str(),
            head_now: inp["headNow"].as_str(),
            grace: inp["grace"].as_bool().expect("grace"),
            unreported_policy: match inp["policy"]["unreported"].as_str().expect("policy") {
                "allow" => UnreportedPolicy::Allow,
                _ => UnreportedPolicy::Wait,
            },
            forge_settling: inp["forgeSettling"].as_bool().expect("forgeSettling"),
        });
        assert_eq!(
            actual.state_str(),
            case["expected"]["state"].as_str().expect("state"),
            "{name}"
        );
        assert_eq!(
            actual.reason(),
            case["expected"]["reason"].as_str().expect("reason"),
            "{name}"
        );
    }

    for case in doc["next"].as_array().expect("next array") {
        let name = case["name"].as_str().expect("name");
        let inp = &case["input"];
        let ci_reason: &'static str = match inp["ci"]["reason"].as_str().expect("ci reason") {
            "passing" => "passing",
            "checks_failing" => "checks_failing",
            "checks_pending" => "checks_pending",
            "no_ci" => "no_ci",
            _ => "checks_not_registered",
        };
        let ci = match inp["ci"]["state"].as_str().expect("ci state") {
            "ready" => Readiness::Ready {
                head: None,
                reason: ci_reason,
            },
            "failed" => Readiness::Failed { reason: ci_reason },
            _ => Readiness::Waiting { reason: ci_reason },
        };
        let next_input = NextInput {
            forge: match inp["forge"].as_str().expect("forge") {
                "gitlab" => ForgeKind::Gitlab,
                _ => ForgeKind::Github,
            },
            state: match inp["state"].as_str().expect("state") {
                "merged" => PrState::Merged,
                "closed" => PrState::Closed,
                _ => PrState::Open,
            },
            draft: inp["draft"].as_bool().expect("draft"),
            conflicts: inp["conflicts"].as_bool().expect("conflicts"),
            rebase_required: inp["rebaseRequired"].as_bool().expect("rebaseRequired"),
            mergeable: match inp["mergeable"].as_str().expect("mergeable") {
                "yes" => Mergeable::Yes,
                "no" => Mergeable::No,
                _ => Mergeable::Unknown,
            },
            merge_state: inp["mergeState"].as_str(),
            in_merge_queue: inp["inMergeQueue"].as_bool().expect("inMergeQueue"),
            review_decision: inp["reviewDecision"].as_str(),
            threads: inp["threads"].as_u64().expect("threads") as usize,
            ci,
            checks_required: inp["checksRequired"].as_bool().expect("checksRequired"),
        };
        let blockers = blockers_of(&next_input);
        let reasons: Vec<&str> = blockers.iter().map(|b| b.reason.as_str()).collect();
        let expected_reasons: Vec<&str> = case["expectedReasons"]
            .as_array()
            .expect("expectedReasons")
            .iter()
            .map(|v| v.as_str().expect("reason str"))
            .collect();
        assert_eq!(reasons, expected_reasons, "{name}");

        let next = next_action(&next_input);
        assert_eq!(
            next.as_str(),
            case["expectedNext"].as_str().expect("expectedNext"),
            "{name}"
        );
        let babysit = babysit_action(
            next,
            blockers.first().map(|b| b.reason.as_str()),
            next_input.draft,
        );
        assert_eq!(
            babysit.map(|b| b.as_str()),
            case["expectedBabysit"].as_str(),
            "{name}"
        );
    }

    for case in doc["pollDelay"].as_array().expect("pollDelay array") {
        let interval = case["intervalMs"].as_u64().expect("intervalMs");
        let poll = case["poll"].as_u64().expect("poll") as u32;
        let expected = case["expected"].as_u64().expect("expected");
        assert_eq!(poll_delay(interval, poll), expected);
    }
}

#[cfg(unix)]
fn install_fake_gh(bin_dir: &Path, script_body: &str) {
    use std::os::unix::fs::PermissionsExt;
    let gh = bin_dir.join("gh");
    fs::write(&gh, format!("#!/bin/sh\n{script_body}\n")).expect("write fake gh");
    fs::set_permissions(&gh, fs::Permissions::from_mode(0o755)).expect("chmod fake gh");
}

#[cfg(unix)]
fn run_with_fake_gh(cwd: &Path, bin_dir: &Path, args: &[&str]) -> Output {
    let existing_path = std::env::var("PATH").unwrap_or_default();
    let new_path = format!("{}:{existing_path}", bin_dir.display());
    Command::new(bin())
        .args(args)
        .current_dir(cwd)
        .env("PATH", new_path)
        .env_remove("GH_HOST")
        .output()
        .expect("spawn workit-native")
}

#[cfg(unix)]
fn init_repo_with_remote(dir: &Path, remote_url: &str) {
    let git = |args: &[&str]| {
        let st = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .status()
            .expect("git");
        assert!(st.success(), "git {args:?}");
    };
    git(&["init", "-q", "-b", "feature/test"]);
    fs::write(dir.join("a.txt"), "hello\n").expect("write file");
    git(&["add", "a.txt"]);
    git(&["commit", "-q", "-m", "init"]);
    git(&["remote", "add", "origin", remote_url]);
}

#[cfg(unix)]
#[test]
fn pr_status_handles_outdated_threads_missing_required_stale_rollup_local_sha_and_unknown_hosts() {
    let root = temp_dir("pr-status");
    let repo = root.join("repo");
    let bin_dir = root.join("bin");
    fs::create_dir_all(&repo).expect("mkdir repo");
    fs::create_dir_all(&bin_dir).expect("mkdir bin");
    init_repo_with_remote(&repo, "git@github.com:acme/demo.git");

    let head = String::from_utf8(
        Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(&repo)
            .output()
            .expect("rev-parse")
            .stdout,
    )
    .expect("utf8")
    .trim()
    .to_owned();

    let payload = serde_json::json!({
        "data": {
            "repository": {
                "pullRequest": {
                    "number": 42,
                    "title": "feat: native pr status",
                    "url": "https://github.com/acme/demo/pull/42",
                    "state": "OPEN",
                    "isDraft": false,
                    "isInMergeQueue": false,
                    "mergeable": "MERGEABLE",
                    "mergeStateStatus": "CLEAN",
                    "baseRefName": "main",
                    "baseRefOid": head,
                    "baseRef": { "target": { "oid": head } },
                    "headRefName": "feature/other",
                    "headRefOid": head,
                    "reviewDecision": "APPROVED",
                    "reviewThreads": {
                        "pageInfo": { "hasNextPage": false, "endCursor": null },
                        "nodes": [
                            {
                                "id": "t1",
                                "isResolved": false,
                                "isOutdated": true,
                                "path": "src/lib.rs",
                                "line": 10,
                                "comments": {
                                    "nodes": [{
                                        "author": { "login": "rev", "__typename": "User" },
                                        "body": "leak token=ghp_1234567890abcdef123456",
                                        "url": "https://github.com/acme/demo/pull/42#discussion_r1"
                                    }]
                                }
                            },
                            {
                                "id": "t2",
                                "isResolved": true,
                                "isOutdated": false,
                                "path": "src/lib.rs",
                                "line": 12,
                                "comments": { "nodes": [] }
                            }
                        ]
                    },
                    "commits": {
                        "nodes": [{
                            "commit": {
                                "oid": head,
                                "statusCheckRollup": {
                                    "state": "SUCCESS",
                                    "contexts": {
                                        "pageInfo": { "hasNextPage": false, "endCursor": null },
                                        "nodes": [
                                            {
                                                "__typename": "CheckRun",
                                                "name": "test",
                                                "status": "COMPLETED",
                                                "conclusion": "FAILURE",
                                                "detailsUrl": "https://github.com/acme/demo/runs/1",
                                                "databaseId": 10,
                                                "isRequired": true,
                                                "checkSuite": { "workflowRun": { "databaseId": 100, "workflow": { "databaseId": 1, "name": "CI" } } }
                                            },
                                            {
                                                "__typename": "CheckRun",
                                                "name": "test",
                                                "status": "COMPLETED",
                                                "conclusion": "SUCCESS",
                                                "detailsUrl": "https://github.com/acme/demo/runs/2",
                                                "databaseId": 20,
                                                "isRequired": true,
                                                "checkSuite": { "workflowRun": { "databaseId": 101, "workflow": { "databaseId": 1, "name": "CI" } } }
                                            }
                                        ]
                                    }
                                }
                            }
                        }]
                    }
                }
            }
        }
    });
    let resp_file = root.join("resp.json");
    let prot_file = root.join("prot.json");
    fs::write(&resp_file, payload.to_string()).expect("write resp");
    fs::write(
        &prot_file,
        r#"{"protection":{"required_status_checks":{"contexts":["test","lint"]}}}"#,
    )
    .expect("write prot");
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$2\" in graphql) cat \"{resp}\" ;; repos/*/rules/*) echo '[]' ;; repos/*/branches/*) cat \"{prot}\" ;; *) exit 1 ;; esac",
            resp = resp_file.display(),
            prot = prot_file.display(),
        ),
    );

    let out = run_with_fake_gh(&repo, &bin_dir, &["pr", "status", "--pr", "42", "--json"]);
    assert_eq!(
        out.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let doc: Value = serde_json::from_slice(&out.stdout).expect("json");
    assert_eq!(doc["repo"], "acme/demo");
    assert_eq!(doc["number"], 42);
    assert_eq!(doc["head"]["localSha"], Value::Null);
    assert_eq!(doc["head"]["pushed"], Value::Null);
    assert_eq!(doc["checks"]["state"], "pending");
    assert_eq!(doc["checks"]["missingRequired"][0], "lint");
    assert_eq!(doc["checks"]["passing"], 1);
    assert_eq!(doc["next"], "RESOLVE_THREADS");
    assert_eq!(doc["babysit"], "address-threads");
    assert_eq!(
        doc["reviews"]["unresolvedThreads"]
            .as_array()
            .expect("arr")
            .len(),
        1
    );
    assert_eq!(doc["reviews"]["unresolvedThreads"][0]["outdated"], true);
    assert_eq!(doc["reviews"]["unresolvedThreads"][0]["isBot"], false);
    let thread_body = doc["reviews"]["unresolvedThreads"][0]["body"]
        .as_str()
        .expect("thread body");
    assert!(!thread_body.contains("ghp_1234567890abcdef123456"));
    assert!(thread_body.contains("[REDACTED]"));

    let mut stale = payload.clone();
    stale["data"]["repository"]["pullRequest"]["commits"]["nodes"][0]["commit"]["oid"] =
        Value::String("0000000000000000000000000000000000000000".into());
    fs::write(&resp_file, stale.to_string()).expect("write stale");
    fs::write(
        &prot_file,
        r#"{"protection":{"required_status_checks":{"contexts":[]}}}"#,
    )
    .expect("write empty prot");
    let stale_out = run_with_fake_gh(&repo, &bin_dir, &["pr", "status", "--pr", "42", "--json"]);
    assert_eq!(stale_out.status.code(), Some(0));
    let stale_doc: Value = serde_json::from_slice(&stale_out.stdout).expect("json");
    assert_eq!(stale_doc["checks"]["state"], "pending");

    let custom_repo = root.join("custom-host");
    fs::create_dir_all(&custom_repo).expect("mkdir custom");
    init_repo_with_remote(&custom_repo, "git@git.corp.example:acme/demo.git");
    let custom_out = run_with_fake_gh(
        &custom_repo,
        &bin_dir,
        &["pr", "status", "--pr", "7", "--json"],
    );
    assert_eq!(custom_out.status.code(), Some(4));
    let custom_json: Value = serde_json::from_slice(&custom_out.stdout).expect("json");
    assert_eq!(custom_json["needsRuntime"], true);
    assert_eq!(custom_json["reason"], "non_github_forge");

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn pr_status_rejects_mid_pagination_head_movement_and_filters_fork_prs() {
    let root = temp_dir("pr-paging-find");
    let repo = root.join("repo");
    let bin_dir = root.join("bin");
    fs::create_dir_all(&repo).expect("mkdir repo");
    fs::create_dir_all(&bin_dir).expect("mkdir bin");
    init_repo_with_remote(&repo, "https://github.com/acme/demo.git");

    let page1 = serde_json::json!({
        "data": { "repository": { "pullRequest": {
            "number": 55, "title": "move", "url": "https://github.com/acme/demo/pull/55",
            "state": "OPEN", "isDraft": false, "isInMergeQueue": false,
            "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
            "baseRefName": "main", "baseRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "headRefName": "feature/test", "headRefOid": "1111111111111111111111111111111111111111",
            "reviewDecision": null,
            "reviewThreads": { "pageInfo": { "hasNextPage": false, "endCursor": null }, "nodes": [] },
            "commits": { "nodes": [{ "commit": {
                "oid": "1111111111111111111111111111111111111111",
                "statusCheckRollup": { "state": "PENDING", "contexts": {
                    "pageInfo": { "hasNextPage": true, "endCursor": "c1" },
                    "nodes": []
                }}
            }}]}
        }}}
    });
    let page2 = serde_json::json!({
        "data": { "repository": { "pullRequest": {
            "number": 55, "title": "move", "url": "https://github.com/acme/demo/pull/55",
            "state": "OPEN", "isDraft": false, "isInMergeQueue": false,
            "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
            "baseRefName": "main", "baseRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "headRefName": "feature/test", "headRefOid": "2222222222222222222222222222222222222222",
            "reviewDecision": null,
            "reviewThreads": { "pageInfo": { "hasNextPage": false, "endCursor": null }, "nodes": [] },
            "commits": { "nodes": [{ "commit": {
                "oid": "2222222222222222222222222222222222222222",
                "statusCheckRollup": { "state": "SUCCESS", "contexts": {
                    "pageInfo": { "hasNextPage": false, "endCursor": null },
                    "nodes": []
                }}
            }}]}
        }}}
    });
    let p1 = root.join("p1.json");
    let p2 = root.join("p2.json");
    let cnt = root.join("cnt");
    fs::write(&p1, page1.to_string()).expect("w1");
    fs::write(&p2, page2.to_string()).expect("w2");
    fs::write(&cnt, "0").expect("wc");
    install_fake_gh(
        &bin_dir,
        &format!(
            "c=$(cat \"{c}\"); c=$((c+1)); echo \"$c\" > \"{c}\"; if [ \"$c\" -eq 1 ]; then cat \"{p1}\"; else cat \"{p2}\"; fi",
            c = cnt.display(),
            p1 = p1.display(),
            p2 = p2.display(),
        ),
    );
    let moved = run_with_fake_gh(&repo, &bin_dir, &["pr", "status", "--pr", "55", "--json"]);
    assert_ne!(moved.status.code(), Some(0));
    assert!(
        String::from_utf8_lossy(&moved.stderr).contains("head moved while paging"),
        "stderr: {}",
        String::from_utf8_lossy(&moved.stderr)
    );

    let find_resp = serde_json::json!({
        "data": { "repository": { "pullRequests": {
            "pageInfo": { "hasNextPage": false, "endCursor": null },
            "nodes": [
                {
                    "number": 99,
                    "url": "https://github.com/acme/demo/pull/99",
                    "state": "OPEN",
                    "baseRefName": "main",
                    "headRefName": "feature/test",
                    "headRefOid": "9999999999999999999999999999999999999999",
                    "headRepositoryOwner": { "login": "random-fork" }
                },
                {
                    "number": 77,
                    "url": "https://github.com/acme/demo/pull/77",
                    "state": "OPEN",
                    "baseRefName": "main",
                    "headRefName": "feature/test",
                    "headRefOid": "7777777777777777777777777777777777777777",
                    "headRepositoryOwner": { "login": "Acme" }
                }
            ]
        }}}
    });
    let pr77 = serde_json::json!({
        "data": { "repository": { "pullRequest": {
            "number": 77, "title": "ours", "url": "https://github.com/acme/demo/pull/77",
            "state": "OPEN", "isDraft": false, "isInMergeQueue": false,
            "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
            "baseRefName": "main", "baseRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "headRefName": "feature/test", "headRefOid": "7777777777777777777777777777777777777777",
            "reviewDecision": "APPROVED",
            "reviewThreads": { "pageInfo": { "hasNextPage": false, "endCursor": null }, "nodes": [] },
            "commits": { "nodes": [{ "commit": {
                "oid": "7777777777777777777777777777777777777777",
                "statusCheckRollup": { "state": "SUCCESS", "contexts": {
                    "pageInfo": { "hasNextPage": false, "endCursor": null },
                    "nodes": [{
                        "__typename": "CheckRun", "name": "ci", "status": "COMPLETED",
                        "conclusion": "SUCCESS", "detailsUrl": "https://github.com/acme/demo/runs/77",
                        "databaseId": 77, "isRequired": true,
                        "checkSuite": { "workflowRun": { "databaseId": 7, "workflow": { "databaseId": 1, "name": "CI" } } }
                    }]
                }}
            }}]}
        }}}
    });
    let f_file = root.join("find.json");
    let p77_file = root.join("p77.json");
    fs::write(&f_file, find_resp.to_string()).expect("wf");
    fs::write(&p77_file, pr77.to_string()).expect("w77");
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$*\" in *pullRequests*) cat \"{f}\" ;; *pullRequest\\(number*) cat \"{p77}\" ;; *rules/branches/*) echo '[]' ;; *branches/*) echo '{{\"protection\":{{\"required_status_checks\":{{\"contexts\":[]}}}}}}' ;; *) exit 1 ;; esac",
            f = f_file.display(),
            p77 = p77_file.display(),
        ),
    );
    let found_out = run_with_fake_gh(&repo, &bin_dir, &["pr", "status", "--json"]);
    assert_eq!(
        found_out.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&found_out.stderr)
    );
    let found_doc: Value = serde_json::from_slice(&found_out.stdout).expect("json");
    assert_eq!(found_doc["number"], 77);
    assert_eq!(found_doc["next"], "READY");

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn ci_wait_polls_pr_and_branch_and_aborts_on_missing_branch() {
    let root = temp_dir("ci-wait");
    let repo = root.join("repo");
    let bin_dir = root.join("bin");
    fs::create_dir_all(&repo).expect("mkdir repo");
    fs::create_dir_all(&bin_dir).expect("mkdir bin");
    init_repo_with_remote(&repo, "https://github.com/acme/demo.git");

    let head = "1111111111111111111111111111111111111111";
    let make_pr = |status: &str, conclusion: Value, mergeable: &str, pr_state: &str| {
        serde_json::json!({
            "data": {
                "repository": {
                    "pullRequest": {
                        "number": 9,
                        "title": "wait test",
                        "url": "https://github.com/acme/demo/pull/9",
                        "state": pr_state,
                        "isDraft": false,
                        "isInMergeQueue": false,
                        "mergeable": mergeable,
                        "mergeStateStatus": if mergeable == "CONFLICTING" { "DIRTY" } else { "CLEAN" },
                        "baseRefName": "main",
                        "baseRefOid": head,
                        "baseRef": { "target": { "oid": head } },
                        "headRefName": "feature/test",
                        "headRefOid": head,
                        "reviewDecision": "APPROVED",
                        "reviewThreads": { "pageInfo": { "hasNextPage": false, "endCursor": null }, "nodes": [] },
                        "commits": {
                            "nodes": [{
                                "commit": {
                                    "oid": head,
                                    "statusCheckRollup": {
                                        "state": "PENDING",
                                        "contexts": {
                                            "pageInfo": { "hasNextPage": false, "endCursor": null },
                                            "nodes": [{
                                                "__typename": "CheckRun",
                                                "name": "ci",
                                                "status": status,
                                                "conclusion": conclusion,
                                                "detailsUrl": "https://github.com/acme/demo/runs/9",
                                                "databaseId": 9,
                                                "isRequired": true,
                                                "checkSuite": { "workflowRun": { "databaseId": 90, "workflow": { "databaseId": 1, "name": "CI" } } }
                                            }]
                                        }
                                    }
                                }
                            }]
                        }
                    }
                }
            }
        })
        .to_string()
    };

    let poll1 = root.join("poll1.json");
    let poll2 = root.join("poll2.json");
    let count_file = root.join("count");
    fs::write(
        &poll1,
        make_pr("IN_PROGRESS", Value::Null, "MERGEABLE", "OPEN"),
    )
    .expect("w1");
    fs::write(
        &poll2,
        make_pr(
            "COMPLETED",
            Value::String("SUCCESS".into()),
            "MERGEABLE",
            "OPEN",
        ),
    )
    .expect("w2");
    fs::write(&count_file, "0").expect("wc");

    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$2\" in graphql) c=$(cat \"{cf}\"); c=$((c + 1)); echo \"$c\" > \"{cf}\"; if [ \"$c\" -eq 1 ]; then cat \"{p1}\"; else cat \"{p2}\"; fi ;; repos/*/rules/*) echo '[]' ;; repos/*/branches/*) echo '{{\"protection\":{{\"required_status_checks\":{{\"contexts\":[\"ci\"]}}}}}}' ;; *) exit 1 ;; esac",
            cf = count_file.display(),
            p1 = poll1.display(),
            p2 = poll2.display(),
        ),
    );

    let pass = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--pr",
            "9",
            "--interval",
            "20ms",
            "--timeout",
            "5s",
            "--json",
        ],
    );
    assert_eq!(pass.status.code(), Some(0));
    let pass_json: Value = serde_json::from_slice(&pass.stdout).expect("json");
    assert_eq!(pass_json["ok"], true);
    assert_eq!(pass_json["data"]["state"], "ready");
    assert_eq!(pass_json["data"]["polls"], 2);

    let fail_resp = root.join("fail.json");
    fs::write(
        &fail_resp,
        make_pr(
            "COMPLETED",
            Value::String("FAILURE".into()),
            "MERGEABLE",
            "OPEN",
        ),
    )
    .expect("wf");
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$2\" in graphql) cat \"{f}\" ;; repos/*/rules/*) echo '[]' ;; repos/*/branches/*) echo '{{\"protection\":{{\"required_status_checks\":{{\"contexts\":[]}}}}}}' ;; *) exit 1 ;; esac",
            f = fail_resp.display()
        ),
    );
    let fail = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--pr",
            "9",
            "--interval",
            "20ms",
            "--timeout",
            "2s",
            "--json",
        ],
    );
    assert_eq!(fail.status.code(), Some(1));
    let fail_json: Value = serde_json::from_slice(&fail.stdout).expect("json");
    assert_eq!(fail_json["data"]["reason"], "checks_failing");

    let conflict_resp = root.join("conflict.json");
    fs::write(
        &conflict_resp,
        make_pr("IN_PROGRESS", Value::Null, "CONFLICTING", "OPEN"),
    )
    .expect("wcon");
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$2\" in graphql) cat \"{c}\" ;; repos/*/rules/*) echo '[]' ;; repos/*/branches/*) echo '{{\"protection\":{{\"required_status_checks\":{{\"contexts\":[]}}}}}}' ;; *) exit 1 ;; esac",
            c = conflict_resp.display()
        ),
    );
    let blocked = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--pr",
            "9",
            "--interval",
            "20ms",
            "--timeout",
            "2s",
            "--json",
        ],
    );
    assert_eq!(blocked.status.code(), Some(3));
    let blocked_json: Value = serde_json::from_slice(&blocked.stdout).expect("json");
    assert_eq!(blocked_json["data"]["reason"], "conflicts");

    let branch_ok = serde_json::json!({
        "data": { "repository": { "object": {
            "oid": head,
            "statusCheckRollup": { "contexts": {
                "pageInfo": { "hasNextPage": false, "endCursor": null },
                "nodes": [{
                    "__typename": "CheckRun", "name": "ci", "status": "COMPLETED",
                    "conclusion": "SUCCESS", "detailsUrl": "https://github.com/acme/demo/runs/1",
                    "databaseId": 1,
                    "checkSuite": { "workflowRun": { "databaseId": 10, "workflow": { "databaseId": 1, "name": "CI" } } }
                }]
            }}
        }}}
    });
    let no_prs = r#"{"data":{"repository":{"pullRequests":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}"#;
    let b_ok_file = root.join("branch_ok.json");
    fs::write(&b_ok_file, branch_ok.to_string()).expect("wb");
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$*\" in *pullRequests*) echo '{no_prs}' ;; *object\\(expression*) cat \"{b}\" ;; *rules/branches/*) echo '[]' ;; *branches/*) echo '{{\"protection\":{{\"required_status_checks\":{{\"contexts\":[\"ci\"]}}}}}}' ;; *) exit 1 ;; esac",
            b = b_ok_file.display(),
        ),
    );
    let br_pass = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--branch",
            "main",
            "--interval",
            "20ms",
            "--timeout",
            "2s",
            "--json",
        ],
    );
    assert_eq!(br_pass.status.code(), Some(0));
    let br_json: Value = serde_json::from_slice(&br_pass.stdout).expect("json");
    assert_eq!(br_json["data"]["target"], "branch");
    assert_eq!(br_json["data"]["state"], "ready");

    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$*\" in *pullRequests*) echo '{no_prs}' ;; *object\\(expression*) echo '{{\"data\":{{\"repository\":{{\"object\":null}}}}}}' ;; *) exit 1 ;; esac"
        ),
    );
    let start = std::time::Instant::now();
    let br_missing = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--branch",
            "no-such-branch",
            "--interval",
            "5s",
            "--timeout",
            "30s",
            "--json",
        ],
    );
    assert_ne!(br_missing.status.code(), Some(0));
    assert!(
        start.elapsed() < std::time::Duration::from_secs(3),
        "missing branch should abort immediately without polling"
    );
    assert!(String::from_utf8_lossy(&br_missing.stderr).contains("was not found"));

    let tag_out = run_with_fake_gh(
        &repo,
        &bin_dir,
        &["ci", "wait", "--tag", "v1.0.0", "--json"],
    );
    assert_eq!(tag_out.status.code(), Some(4));
    let tag_json: Value = serde_json::from_slice(&tag_out.stdout).expect("json");
    assert_eq!(tag_json["needsRuntime"], true);
    assert_eq!(tag_json["reason"], "tag_wait_needs_runtime");

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn branch_checks_maps_required_contexts_onto_check_required_and_missing_required() {
    let root = temp_dir("branch-required-map");
    let repo = root.join("repo");
    let bin_dir = root.join("bin");
    fs::create_dir_all(&repo).expect("mkdir repo");
    fs::create_dir_all(&bin_dir).expect("mkdir bin");
    init_repo_with_remote(&repo, "https://github.com/acme/demo.git");

    let head = "2222222222222222222222222222222222222222";
    let no_prs = r#"{"data":{"repository":{"pullRequests":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}"#;

    // 1. Required check (matched by raw context "ci" even with workflow display name "CI / ci")
    //    that is SKIPPED fails the branch wait because check.required is mapped to Some(true).
    let required_skipped = serde_json::json!({
        "data": { "repository": { "object": {
            "oid": head,
            "statusCheckRollup": { "contexts": {
                "pageInfo": { "hasNextPage": false, "endCursor": null },
                "nodes": [
                    {
                        "__typename": "CheckRun", "name": "ci", "status": "COMPLETED",
                        "conclusion": "SKIPPED", "detailsUrl": "https://github.com/acme/demo/runs/1",
                        "databaseId": 1,
                        "checkSuite": { "workflowRun": { "databaseId": 10, "workflow": { "databaseId": 1, "name": "CI" } } }
                    },
                    {
                        "__typename": "CheckRun", "name": "optional", "status": "COMPLETED",
                        "conclusion": "SUCCESS", "detailsUrl": "https://github.com/acme/demo/runs/2",
                        "databaseId": 2,
                        "checkSuite": { "workflowRun": { "databaseId": 10, "workflow": { "databaseId": 1, "name": "CI" } } }
                    }
                ]
            }}
        }}}
    });
    let req_skip_file = root.join("req_skip.json");
    fs::write(&req_skip_file, required_skipped.to_string()).expect("write req_skip");
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$*\" in *pullRequests*) echo '{no_prs}' ;; *object\\(expression*) cat \"{f}\" ;; *rules/branches/*) echo '[]' ;; *branches/*) echo '{{\"protection\":{{\"required_status_checks\":{{\"contexts\":[\"ci\"]}}}}}}' ;; *) exit 1 ;; esac",
            f = req_skip_file.display(),
        ),
    );
    let fail_out = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--branch",
            "main",
            "--interval",
            "20ms",
            "--timeout",
            "2s",
            "--grace",
            "0ms",
            "--json",
        ],
    );
    assert_eq!(fail_out.status.code(), Some(1));
    let fail_json: Value = serde_json::from_slice(&fail_out.stdout).expect("json");
    assert_eq!(fail_json["data"]["state"], "failed");
    assert_eq!(fail_json["data"]["reason"], "checks_failing");
    assert_eq!(
        fail_json["data"]["ref"]["missingRequired"],
        serde_json::json!([])
    );

    // 2. Non-required check that is SKIPPED does NOT fail the branch wait; missing required check
    //    is surfaced in data.ref.missingRequired.
    let optional_skipped = serde_json::json!({
        "data": { "repository": { "object": {
            "oid": head,
            "statusCheckRollup": { "contexts": {
                "pageInfo": { "hasNextPage": false, "endCursor": null },
                "nodes": [
                    {
                        "__typename": "CheckRun", "name": "ci", "status": "COMPLETED",
                        "conclusion": "SUCCESS", "detailsUrl": "https://github.com/acme/demo/runs/3",
                        "databaseId": 3,
                        "checkSuite": { "workflowRun": { "databaseId": 11, "workflow": { "databaseId": 1, "name": "CI" } } }
                    },
                    {
                        "__typename": "CheckRun", "name": "optional", "status": "COMPLETED",
                        "conclusion": "SKIPPED", "detailsUrl": "https://github.com/acme/demo/runs/4",
                        "databaseId": 4,
                        "checkSuite": { "workflowRun": { "databaseId": 11, "workflow": { "databaseId": 1, "name": "CI" } } }
                    }
                ]
            }}
        }}}
    });
    let opt_skip_file = root.join("opt_skip.json");
    fs::write(&opt_skip_file, optional_skipped.to_string()).expect("write opt_skip");
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$*\" in *pullRequests*) echo '{no_prs}' ;; *object\\(expression*) cat \"{f}\" ;; *rules/branches/*) echo '[{{\"type\":\"required_status_checks\",\"parameters\":{{\"required_status_checks\":[{{\"context\":\"lint\"}}]}}}}]' ;; *branches/*) echo '{{\"protection\":{{\"required_status_checks\":{{\"contexts\":[\"ci\"]}}}}}}' ;; *) exit 1 ;; esac",
            f = opt_skip_file.display(),
        ),
    );
    let pass_out = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--branch",
            "main",
            "--interval",
            "20ms",
            "--timeout",
            "2s",
            "--grace",
            "0ms",
            "--json",
        ],
    );
    assert_eq!(pass_out.status.code(), Some(0));
    let pass_json: Value = serde_json::from_slice(&pass_out.stdout).expect("json");
    assert_eq!(pass_json["data"]["state"], "ready");
    assert_eq!(
        pass_json["data"]["ref"]["missingRequired"],
        serde_json::json!(["lint"])
    );

    // 3. When required contexts cannot be read (e.g. rules endpoint fails), check.required stays
    //    None so a skipped check is not flagged failing and missingRequired is null.
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$*\" in *pullRequests*) echo '{no_prs}' ;; *object\\(expression*) cat \"{f}\" ;; *rules/branches/*) echo 'gh: HTTP 500' >&2; exit 1 ;; *branches/*) echo '{{\"protection\":{{\"required_status_checks\":{{\"contexts\":[\"ci\"]}}}}}}' ;; *) exit 1 ;; esac",
            f = req_skip_file.display(),
        ),
    );
    let unknown_out = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--branch",
            "main",
            "--interval",
            "20ms",
            "--timeout",
            "2s",
            "--grace",
            "0ms",
            "--json",
        ],
    );
    assert_eq!(unknown_out.status.code(), Some(0));
    let unknown_json: Value = serde_json::from_slice(&unknown_out.stdout).expect("json");
    assert_eq!(unknown_json["data"]["state"], "ready");
    assert_eq!(unknown_json["data"]["ref"]["missingRequired"], Value::Null);

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn fetch_required_contexts_fails_closed_when_either_endpoint_fails() {
    let root = temp_dir("required-contexts-fail-closed");
    let repo = root.join("repo");
    let bin_dir = root.join("bin");
    fs::create_dir_all(&repo).expect("mkdir repo");
    fs::create_dir_all(&bin_dir).expect("mkdir bin");
    init_repo_with_remote(&repo, "https://github.com/acme/demo.git");

    let head = "3333333333333333333333333333333333333333";
    let pr_payload = serde_json::json!({
        "data": { "repository": { "pullRequest": {
            "number": 88, "title": "fail closed", "url": "https://github.com/acme/demo/pull/88",
            "state": "OPEN", "isDraft": false, "isInMergeQueue": false,
            "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
            "baseRefName": "main", "baseRefOid": head,
            "baseRef": { "target": { "oid": head } },
            "headRefName": "feature/test", "headRefOid": head,
            "reviewDecision": "APPROVED",
            "reviewThreads": { "pageInfo": { "hasNextPage": false, "endCursor": null }, "nodes": [] },
            "commits": { "nodes": [{ "commit": {
                "oid": head,
                "statusCheckRollup": { "state": "SUCCESS", "contexts": {
                    "pageInfo": { "hasNextPage": false, "endCursor": null },
                    "nodes": [{
                        "__typename": "CheckRun", "name": "ci", "status": "COMPLETED",
                        "conclusion": "SUCCESS", "detailsUrl": "https://github.com/acme/demo/runs/88",
                        "databaseId": 88, "isRequired": true,
                        "checkSuite": { "workflowRun": { "databaseId": 8, "workflow": { "databaseId": 1, "name": "CI" } } }
                    }]
                }}
            }}]}
        }}}
    });
    let pr_file = root.join("pr.json");
    fs::write(&pr_file, pr_payload.to_string()).expect("write pr");

    // Case A: /branches/{b} succeeds, /rules/branches/{b} fails with 500 -> missingRequired is null.
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$2\" in graphql) cat \"{p}\" ;; repos/*/rules/*) echo 'gh: HTTP 500' >&2; exit 1 ;; repos/*/branches/*) echo '{{\"protection\":{{\"required_status_checks\":{{\"contexts\":[\"ci\",\"lint\"]}}}}}}' ;; *) exit 1 ;; esac",
            p = pr_file.display(),
        ),
    );
    let out_a = run_with_fake_gh(&repo, &bin_dir, &["pr", "status", "--pr", "88", "--json"]);
    assert_eq!(out_a.status.code(), Some(0));
    let doc_a: Value = serde_json::from_slice(&out_a.stdout).expect("json a");
    assert_eq!(doc_a["checks"]["missingRequired"], Value::Null);

    // Case B: /branches/{b} fails with 403, /rules/branches/{b} succeeds -> missingRequired is null.
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$2\" in graphql) cat \"{p}\" ;; repos/*/rules/*) echo '[{{\"type\":\"required_status_checks\",\"parameters\":{{\"required_status_checks\":[{{\"context\":\"ruleset-only\"}}]}}}}]' ;; repos/*/branches/*) echo 'gh: HTTP 403' >&2; exit 1 ;; *) exit 1 ;; esac",
            p = pr_file.display(),
        ),
    );
    let out_b = run_with_fake_gh(&repo, &bin_dir, &["pr", "status", "--pr", "88", "--json"]);
    assert_eq!(out_b.status.code(), Some(0));
    let doc_b: Value = serde_json::from_slice(&out_b.stdout).expect("json b");
    assert_eq!(doc_b["checks"]["missingRequired"], Value::Null);

    // Case C: both endpoints succeed (unprotected classic branch without protection key + ruleset) ->
    // returns complete ruleset set.
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$2\" in graphql) cat \"{p}\" ;; repos/*/rules/*) echo '[{{\"type\":\"required_status_checks\",\"parameters\":{{\"required_status_checks\":[{{\"context\":\"ci\"}},{{\"context\":\"ruleset-lint\"}}]}}}}]' ;; repos/*/branches/*) echo '{{\"name\":\"main\",\"protected\":false}}' ;; *) exit 1 ;; esac",
            p = pr_file.display(),
        ),
    );
    let out_c = run_with_fake_gh(&repo, &bin_dir, &["pr", "status", "--pr", "88", "--json"]);
    assert_eq!(out_c.status.code(), Some(0));
    let doc_c: Value = serde_json::from_slice(&out_c.stdout).expect("json c");
    assert_eq!(
        doc_c["checks"]["missingRequired"],
        serde_json::json!(["ruleset-lint"])
    );

    // Case D: unexpected JSON shapes (/branches/{b} array or /rules/branches/{b} object) fail closed.
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$2\" in graphql) cat \"{p}\" ;; repos/*/rules/*) echo '[]' ;; repos/*/branches/*) echo '[]' ;; *) exit 1 ;; esac",
            p = pr_file.display(),
        ),
    );
    let out_d1 = run_with_fake_gh(&repo, &bin_dir, &["pr", "status", "--pr", "88", "--json"]);
    assert_eq!(out_d1.status.code(), Some(0));
    let doc_d1: Value = serde_json::from_slice(&out_d1.stdout).expect("json d1");
    assert_eq!(doc_d1["checks"]["missingRequired"], Value::Null);

    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$2\" in graphql) cat \"{p}\" ;; repos/*/rules/*) echo '{{\"unexpected\":true}}' ;; repos/*/branches/*) echo '{{\"name\":\"main\",\"protected\":false}}' ;; *) exit 1 ;; esac",
            p = pr_file.display(),
        ),
    );
    let out_d2 = run_with_fake_gh(&repo, &bin_dir, &["pr", "status", "--pr", "88", "--json"]);
    assert_eq!(out_d2.status.code(), Some(0));
    let doc_d2: Value = serde_json::from_slice(&out_d2.stdout).expect("json d2");
    assert_eq!(doc_d2["checks"]["missingRequired"], Value::Null);

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn ci_wait_retries_403_rate_limits_and_aborts_on_permission_403() {
    let root = temp_dir("ci-wait-403-rate-limit");
    let repo = root.join("repo");
    let bin_dir = root.join("bin");
    fs::create_dir_all(&repo).expect("mkdir repo");
    fs::create_dir_all(&bin_dir).expect("mkdir bin");
    init_repo_with_remote(&repo, "https://github.com/acme/demo.git");

    let head = "4444444444444444444444444444444444444444";
    let ok_pr = serde_json::json!({
        "data": { "repository": { "pullRequest": {
            "number": 12, "title": "rate limit retry", "url": "https://github.com/acme/demo/pull/12",
            "state": "OPEN", "isDraft": false, "isInMergeQueue": false,
            "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
            "baseRefName": "main", "baseRefOid": head,
            "baseRef": { "target": { "oid": head } },
            "headRefName": "feature/test", "headRefOid": head,
            "reviewDecision": "APPROVED",
            "reviewThreads": { "pageInfo": { "hasNextPage": false, "endCursor": null }, "nodes": [] },
            "commits": { "nodes": [{ "commit": {
                "oid": head,
                "statusCheckRollup": { "state": "SUCCESS", "contexts": {
                    "pageInfo": { "hasNextPage": false, "endCursor": null },
                    "nodes": [{
                        "__typename": "CheckRun", "name": "ci", "status": "COMPLETED",
                        "conclusion": "SUCCESS", "detailsUrl": "https://github.com/acme/demo/runs/12",
                        "databaseId": 12, "isRequired": true,
                        "checkSuite": { "workflowRun": { "databaseId": 120, "workflow": { "databaseId": 1, "name": "CI" } } }
                    }]
                }}
            }}]}
        }}}
    });
    let ok_file = root.join("ok.json");
    let count_file = root.join("count");
    fs::write(&ok_file, ok_pr.to_string()).expect("write ok");
    fs::write(&count_file, "0").expect("write count");

    // Poll 1: HTTP 403 primary API rate limit exceeded with "404" inside user ID (stderr)
    // Poll 2: HTTP 403 secondary rate limit (stdout JSON body)
    // Poll 3: passes
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$2\" in graphql) c=$(cat \"{cf}\"); c=$((c + 1)); echo \"$c\" > \"{cf}\"; if [ \"$c\" -eq 1 ]; then echo 'gh: API rate limit exceeded for user ID 404 (HTTP 403)' >&2; exit 1; elif [ \"$c\" -eq 2 ]; then echo '{{\"message\":\"You have exceeded a secondary rate limit\"}}'; echo 'gh: HTTP 403' >&2; exit 1; else cat \"{ok}\"; fi ;; repos/*/rules/*) echo '[]' ;; repos/*/branches/*) echo '{{\"protection\":{{\"required_status_checks\":{{\"contexts\":[\"ci\"]}}}}}}' ;; *) exit 1 ;; esac",
            cf = count_file.display(),
            ok = ok_file.display(),
        ),
    );
    let retried = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--pr",
            "12",
            "--interval",
            "20ms",
            "--timeout",
            "5s",
            "--json",
        ],
    );
    assert_eq!(
        retried.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&retried.stderr)
    );
    let retried_json: Value = serde_json::from_slice(&retried.stdout).expect("json");
    assert_eq!(retried_json["ok"], true);
    assert_eq!(retried_json["data"]["state"], "ready");
    assert_eq!(retried_json["data"]["polls"], 3);

    // GraphQL FORBIDDEN abuse detection (exit 0 with GraphQL errors[]) retries and succeeds on poll 2.
    let gql_retry_count = root.join("gql_retry_count");
    fs::write(&gql_retry_count, "0").expect("write gql_retry_count");
    install_fake_gh(
        &bin_dir,
        &format!(
            "case \"$2\" in graphql) c=$(cat \"{cf}\"); c=$((c + 1)); echo \"$c\" > \"{cf}\"; if [ \"$c\" -eq 1 ]; then echo '{{\"errors\":[{{\"type\":\"FORBIDDEN\",\"message\":\"You have triggered an abuse detection mechanism\"}}]}}'; else cat \"{ok}\"; fi ;; repos/*/rules/*) echo '[]' ;; repos/*/branches/*) echo '{{\"protection\":{{\"required_status_checks\":{{\"contexts\":[\"ci\"]}}}}}}' ;; *) exit 1 ;; esac",
            cf = gql_retry_count.display(),
            ok = ok_file.display(),
        ),
    );
    let gql_retried = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--pr",
            "12",
            "--interval",
            "20ms",
            "--timeout",
            "5s",
            "--json",
        ],
    );
    assert_eq!(
        gql_retried.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&gql_retried.stderr)
    );
    let gql_retried_json: Value = serde_json::from_slice(&gql_retried.stdout).expect("json");
    assert_eq!(gql_retried_json["ok"], true);
    assert_eq!(gql_retried_json["data"]["state"], "ready");
    assert_eq!(gql_retried_json["data"]["polls"], 2);

    // Genuine GraphQL FORBIDDEN permission error aborts permanently after 1 poll (no retries).
    let gql_perm_count = root.join("gql_perm_count");
    fs::write(&gql_perm_count, "0").expect("write gql_perm_count");
    install_fake_gh(
        &bin_dir,
        &format!(
            "c=$(cat \"{cf}\"); c=$((c + 1)); echo \"$c\" > \"{cf}\"; echo '{{\"errors\":[{{\"type\":\"FORBIDDEN\",\"message\":\"Resource not accessible by integration\"}}]}}'",
            cf = gql_perm_count.display(),
        ),
    );
    let gql_aborted = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--pr",
            "12",
            "--interval",
            "20ms",
            "--timeout",
            "5s",
            "--json",
        ],
    );
    assert_ne!(gql_aborted.status.code(), Some(0));
    assert!(
        String::from_utf8_lossy(&gql_aborted.stderr).contains("Resource not accessible"),
        "stderr: {}",
        String::from_utf8_lossy(&gql_aborted.stderr)
    );
    assert_eq!(
        fs::read_to_string(&gql_perm_count)
            .expect("read gql_perm_count")
            .trim(),
        "1",
        "genuine GraphQL FORBIDDEN permission error must abort immediately without retrying"
    );

    // Genuine permission 403 aborts permanently after 1 poll (no retries).
    let perm_count = root.join("perm_count");
    fs::write(&perm_count, "0").expect("write perm_count");
    install_fake_gh(
        &bin_dir,
        &format!(
            "c=$(cat \"{cf}\"); c=$((c + 1)); echo \"$c\" > \"{cf}\"; echo 'gh: Resource not accessible by integration (HTTP 403)' >&2; exit 1",
            cf = perm_count.display(),
        ),
    );
    let aborted = run_with_fake_gh(
        &repo,
        &bin_dir,
        &[
            "ci",
            "wait",
            "--pr",
            "12",
            "--interval",
            "20ms",
            "--timeout",
            "5s",
            "--json",
        ],
    );
    assert_ne!(aborted.status.code(), Some(0));
    assert!(
        String::from_utf8_lossy(&aborted.stderr).contains("Resource not accessible"),
        "stderr: {}",
        String::from_utf8_lossy(&aborted.stderr)
    );
    assert_eq!(
        fs::read_to_string(&perm_count)
            .expect("read perm_count")
            .trim(),
        "1",
        "genuine 403 permission error must abort immediately without retrying"
    );

    let _ = fs::remove_dir_all(&root);
}
