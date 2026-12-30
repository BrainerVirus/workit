//! Native `workit-native pr status` and `workit-native ci wait` (#1254 slice 16).
//!
//! Queries GitHub via bounded `gh api` subprocesses (GraphQL PR/branch checks +
//! REST branch protection/rulesets), applies pure `wk-core::forge` rules,
//! redacts thread bodies and URLs via `check_cli::redact_log`, and returns
//! exit `4` (`needsRuntime: true`) for non-GitHub remotes or `--tag` waits.

use std::collections::{BTreeSet, HashMap};
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use wk_core::forge::{
    BabysitAction, CheckState, ChecksRollupState, ForgeKind, Mergeable, NO_CHECKS_GRACE_MS,
    NextAction, NextInput, PUSH_LAG_MS, PrState, ReadinessInput, ReportedChecks, UnreportedPolicy,
    babysit_action, blockers_of, checks_state, parse_duration_ms, poll_delay, readiness,
};
use wk_core::remote::Address;

use crate::Failure;
use crate::check_cli::redact_log;

const GITHUB_MAX_PAGES: usize = 10;
const GH_TIMEOUT_MS: u64 = 30_000;
const MAX_POLL_ERRORS: usize = 3;
const DEFAULT_WAIT_TIMEOUT_MS: u64 = 20 * 60_000;
const DEFAULT_WAIT_INTERVAL_MS: u64 = 30_000;

const PR_STATUS_QUERY: &str = "query($owner: String!, $name: String!, $number: Int!, $threads: String, $contexts: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { number title url state isDraft isInMergeQueue mergeable mergeStateStatus baseRefName baseRefOid baseRef { target { oid } } headRefName headRefOid reviewDecision updatedAt reviewThreads(first: 100, after: $threads) { pageInfo { hasNextPage endCursor } nodes { id isResolved isOutdated path line comments(first: 1) { nodes { author { login __typename } body url } } } } commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 100, after: $contexts) { pageInfo { hasNextPage endCursor } nodes { __typename ... on CheckRun { name status conclusion detailsUrl databaseId isRequired(pullRequestNumber: $number) checkSuite { workflowRun { databaseId workflow { databaseId name } } } } ... on StatusContext { context state targetUrl isRequired(pullRequestNumber: $number) } } } } } } } } } }";

const FIND_PR_QUERY: &str = "query($owner: String!, $name: String!, $head: String!, $after: String) { repository(owner: $owner, name: $name) { pullRequests(headRefName: $head, first: 20, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) { pageInfo { hasNextPage endCursor } nodes { number url state baseRefName headRefName headRefOid headRepositoryOwner { login } } } } }";

const BRANCH_CHECKS_QUERY: &str = "query($owner: String!, $name: String!, $ref: String!, $contexts: String) { repository(owner: $owner, name: $name) { object(expression: $ref) { ... on Commit { oid statusCheckRollup { contexts(first: 100, after: $contexts) { pageInfo { hasNextPage endCursor } nodes { __typename ... on CheckRun { name status conclusion detailsUrl databaseId checkSuite { workflowRun { databaseId workflow { databaseId name } } } } ... on StatusContext { context state targetUrl } } } } } } } }";

#[derive(Debug)]
struct ForgeError {
    transient: bool,
    message: String,
}

impl ForgeError {
    fn permanent(message: impl Into<String>) -> Self {
        Self {
            transient: false,
            message: message.into(),
        }
    }

    fn transient(message: impl Into<String>) -> Self {
        Self {
            transient: true,
            message: message.into(),
        }
    }
}

impl From<ForgeError> for Failure {
    fn from(err: ForgeError) -> Self {
        err.message.into()
    }
}

#[derive(Debug, Clone)]
struct ForgeRepo {
    host: String,
    owner: String,
    name: String,
}

impl ForgeRepo {
    fn full_name(&self) -> String {
        format!("{}/{}", self.owner, self.name)
    }
}

#[derive(Debug, Clone)]
struct ParsedCheck {
    name: String,
    context: String,
    state: CheckState,
    conclusion: Option<String>,
    url: Option<String>,
    run_id: Option<i64>,
    job_id: Option<i64>,
    required: Option<bool>,
    workflow_id: Option<i64>,
}

#[derive(Debug, Clone)]
struct ParsedThread {
    id: String,
    path: Option<String>,
    line: Option<i64>,
    author: Option<String>,
    is_bot: bool,
    body: String,
    url: Option<String>,
    is_resolved: bool,
    is_outdated: bool,
}

#[derive(Debug, Clone)]
struct ParsedPr {
    number: u64,
    title: String,
    url: String,
    state: PrState,
    draft: bool,
    in_merge_queue: bool,
    mergeable: Mergeable,
    merge_state: Option<String>,
    base: String,
    base_sha: Option<String>,
    head_branch: String,
    head_sha: String,
    review_decision: Option<String>,
    checks: Vec<ParsedCheck>,
    required_contexts: Option<Vec<String>>,
    threads: Vec<ParsedThread>,
    truncated: bool,
}

pub fn run_pr_status(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut pr_number: Option<u64> = None;
    let mut branch: Option<String> = None;
    let mut cwd_arg: Option<PathBuf> = None;
    let mut repo_arg: Option<String> = None;
    let mut host_arg: Option<String> = None;
    let mut no_behind = false;
    let mut json_mode = false;

    let mut i = 0usize;
    while let Some(raw) = args.get(i) {
        let arg = raw.to_str().ok_or("non-utf8 argument to pr status")?;
        match arg {
            "--json" => json_mode = true,
            "--no-behind" => no_behind = true,
            "--pr" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--pr takes a pull request number")?;
                pr_number = Some(parse_positive_u64(v, "--pr")?);
            }
            "--branch" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--branch takes a branch name")?;
                branch = Some(v.to_owned());
            }
            "--cwd" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--cwd takes a directory")?;
                cwd_arg = Some(PathBuf::from(v));
            }
            "--repo" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--repo takes owner/name")?;
                repo_arg = Some(v.to_owned());
            }
            "--host" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--host takes a hostname")?;
                host_arg = Some(v.to_owned());
            }
            other if other.starts_with('-') => {
                eprintln!("workit-native pr status: unknown argument {other}");
                return Ok(ExitCode::from(2));
            }
            other => {
                if pr_number.is_some() {
                    eprintln!("workit-native pr status: unexpected positional argument {other}");
                    return Ok(ExitCode::from(2));
                }
                pr_number = Some(parse_positive_u64(other, "pr number")?);
            }
        }
        i += 1;
    }

    if pr_number.is_some() && branch.is_some() {
        eprintln!("workit-native pr status: pass --pr or --branch, not both");
        return Ok(ExitCode::from(2));
    }

    let cwd = match cwd_arg {
        Some(dir) => dir,
        None => std::env::current_dir()?,
    };

    let Some(repo) = resolve_github_repo(&cwd, repo_arg.as_deref(), host_arg.as_deref())? else {
        return emit_needs_runtime("non_github_forge", json_mode);
    };

    let number = match pr_number {
        Some(n) => n,
        None => {
            let target_branch = match branch {
                Some(b) => b,
                None => git_current_branch(&cwd)
                    .ok_or("HEAD is detached; pass --pr <n> or --branch <name>")?,
            };
            let local_sha = local_branch_sha(&cwd, &target_branch);
            match find_pr_for_branch(&repo, &target_branch, local_sha.as_deref())? {
                Some(n) => n,
                None => {
                    return Err(format!(
                        "no pull request for branch {target_branch} in {}",
                        repo.full_name()
                    )
                    .into());
                }
            }
        }
    };

    let pr = fetch_pr_status(&repo, number)?;
    let doc = build_status_json(&cwd, &repo, &pr, !no_behind);

    if json_mode {
        println!("{}", serde_json::to_string(&doc)?);
    } else {
        print_pr_status_lines(&doc);
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_ci_wait(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut pr_number: Option<u64> = None;
    let mut branch: Option<String> = None;
    let mut tag: Option<String> = None;
    let mut head_arg: Option<String> = None;
    let mut cwd_arg: Option<PathBuf> = None;
    let mut repo_arg: Option<String> = None;
    let mut host_arg: Option<String> = None;
    let mut timeout_ms = DEFAULT_WAIT_TIMEOUT_MS;
    let mut interval_ms = DEFAULT_WAIT_INTERVAL_MS;
    let mut grace_ms = NO_CHECKS_GRACE_MS;
    let mut json_mode = false;

    let mut i = 0usize;
    while let Some(raw) = args.get(i) {
        let arg = raw.to_str().ok_or("non-utf8 argument to ci wait")?;
        match arg {
            "--json" => json_mode = true,
            "--pr" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--pr takes a pull request number")?;
                pr_number = Some(parse_positive_u64(v, "--pr")?);
            }
            "--branch" | "--ref" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--branch/--ref takes a branch name")?;
                branch = Some(v.to_owned());
            }
            "--tag" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--tag takes a tag name")?;
                tag = Some(v.to_owned());
            }
            "--head" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--head takes a commit SHA")?;
                if v.len() < 4 || !v.bytes().all(|b| b.is_ascii_hexdigit()) {
                    eprintln!("workit-native ci wait: invalid --head '{v}'");
                    return Ok(ExitCode::from(2));
                }
                head_arg = Some(v.to_ascii_lowercase());
            }
            "--timeout" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--timeout takes a duration")?;
                timeout_ms = parse_duration_ms(v)?;
            }
            "--interval" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--interval takes a duration")?;
                interval_ms = parse_duration_ms(v)?.max(10);
            }
            "--grace" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--grace takes a duration")?;
                grace_ms = parse_duration_ms(v)?;
            }
            "--cwd" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--cwd takes a directory")?;
                cwd_arg = Some(PathBuf::from(v));
            }
            "--repo" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--repo takes owner/name")?;
                repo_arg = Some(v.to_owned());
            }
            "--host" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--host takes a hostname")?;
                host_arg = Some(v.to_owned());
            }
            other => {
                eprintln!("workit-native ci wait: unknown argument {other}");
                return Ok(ExitCode::from(2));
            }
        }
        i += 1;
    }

    let selector_count = usize::from(pr_number.is_some())
        + usize::from(branch.is_some())
        + usize::from(tag.is_some());
    if selector_count > 1 {
        eprintln!("workit-native ci wait: pass one of --pr, --branch/--ref, or --tag");
        return Ok(ExitCode::from(2));
    }

    if tag.is_some() {
        return emit_needs_runtime("tag_wait_needs_runtime", json_mode);
    }

    let cwd = match cwd_arg {
        Some(dir) => dir,
        None => std::env::current_dir()?,
    };

    let Some(repo) = resolve_github_repo(&cwd, repo_arg.as_deref(), host_arg.as_deref())? else {
        return emit_needs_runtime("non_github_forge", json_mode);
    };

    let resolved_pr = match pr_number {
        Some(n) => Some(n),
        None => {
            let target_branch = match branch.as_deref() {
                Some(b) => b.to_owned(),
                None => git_current_branch(&cwd)
                    .ok_or("HEAD is detached; pass --pr <n> or --branch <name>")?,
            };
            let local_sha = local_branch_sha(&cwd, &target_branch);
            find_pr_for_branch(&repo, &target_branch, local_sha.as_deref())?
        }
    };

    if let Some(number) = resolved_pr {
        wait_on_pr(
            &cwd,
            &repo,
            number,
            head_arg.as_deref(),
            timeout_ms,
            interval_ms,
            grace_ms,
            json_mode,
        )
    } else if let Some(ref b) = branch {
        wait_on_branch(
            &repo,
            b,
            head_arg.as_deref(),
            timeout_ms,
            interval_ms,
            grace_ms,
            json_mode,
        )
    } else {
        Err("no pull request found for the current branch; pass --pr <n> or --branch <name>".into())
    }
}

#[allow(clippy::too_many_arguments)]
fn wait_on_pr(
    cwd: &Path,
    repo: &ForgeRepo,
    number: u64,
    expected_head: Option<&str>,
    timeout_ms: u64,
    interval_ms: u64,
    grace_ms: u64,
    json_mode: bool,
) -> Result<ExitCode, Failure> {
    let started = Instant::now();
    let deadline = started + Duration::from_millis(timeout_ms);
    let mut polls = 0u32;
    let mut errors = 0usize;
    let mut seen_settling = false;
    let mut last_doc: Option<Value> = None;
    let mut last_state = "waiting";
    let mut last_reason = "no_checks_yet";

    loop {
        polls += 1;
        match fetch_pr_status(repo, number) {
            Ok(pr) => {
                errors = 0;
                let elapsed_ms = started.elapsed().as_millis() as u64;
                let doc = build_status_json(cwd, repo, &pr, false);
                if doc.get("babysit").and_then(Value::as_str) == Some("wait-forge") {
                    seen_settling = true;
                }
                let (state, reason, blocked_msg) = evaluate_pr_wait(
                    &pr,
                    &doc,
                    expected_head,
                    elapsed_ms,
                    grace_ms,
                    seen_settling,
                );
                last_doc = Some(doc);
                last_state = state;
                last_reason = reason;
                if state != "waiting" {
                    return emit_wait_result(
                        state,
                        reason,
                        blocked_msg,
                        "pr",
                        polls,
                        elapsed_ms,
                        timeout_ms,
                        last_doc,
                        json_mode,
                    );
                }
            }
            Err(err) => {
                if !err.transient {
                    return Err(err.into());
                }
                errors += 1;
                if errors >= MAX_POLL_ERRORS {
                    return Err(err.into());
                }
            }
        }

        let now = Instant::now();
        if now >= deadline {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            return emit_wait_result(
                last_state,
                last_reason,
                None,
                "pr",
                polls,
                elapsed_ms,
                timeout_ms,
                last_doc,
                json_mode,
            );
        }
        let remaining = deadline.saturating_duration_since(now);
        let delay = Duration::from_millis(poll_delay(interval_ms, polls.saturating_sub(1)));
        thread::sleep(delay.min(remaining));
    }
}

fn evaluate_pr_wait(
    pr: &ParsedPr,
    doc: &Value,
    expected_head: Option<&str>,
    elapsed_ms: u64,
    grace_ms: u64,
    seen_settling: bool,
) -> (&'static str, &'static str, Option<String>) {
    if pr.state != PrState::Open {
        if pr.state == PrState::Merged && seen_settling {
            return ("ready", "merged", None);
        }
        let reason = if pr.state == PrState::Merged {
            "pr_merged"
        } else {
            "pr_closed"
        };
        return (
            "blocked",
            reason,
            Some(format!(
                "PR #{} is {}; nothing to wait for",
                pr.number, reason
            )),
        );
    }
    let conflicts = pr.mergeable == Mergeable::No || pr.merge_state.as_deref() == Some("dirty");
    let moved = expected_head.is_some_and(|h| !pr.head_sha.starts_with(h));
    let check_state_str = doc
        .get("checks")
        .and_then(|c| c.get("state"))
        .and_then(Value::as_str)
        .unwrap_or("pending");
    if conflicts && !moved && matches!(check_state_str, "pending" | "none") {
        return (
            "blocked",
            "conflicts",
            Some(format!(
                "rebase onto {} and push; CI does not run on a conflicting PR",
                pr.base
            )),
        );
    }
    let (gating, _) = select_gating_checks(&pr.checks, pr.required_contexts.as_deref());
    let missing = missing_required_contexts(&pr.checks, pr.required_contexts.as_deref());
    let missing_any = missing.as_ref().is_some_and(|m| !m.is_empty());
    let reported = ReportedChecks {
        failing: gating.iter().any(|c| c.state == CheckState::Failing),
        pending: pr.checks.iter().any(|c| c.state == CheckState::Pending),
        passing: pr.checks.iter().any(|c| c.state == CheckState::Passing),
    };
    let forge_settling = doc.get("babysit").and_then(Value::as_str) == Some("wait-forge");
    let verdict = readiness(&ReadinessInput {
        reported,
        missing_required: missing_any,
        ci: if pr.checks.is_empty() {
            None
        } else {
            Some(true)
        },
        head_polled: expected_head,
        head_now: Some(pr.head_sha.as_str()),
        grace: elapsed_ms < grace_ms,
        unreported_policy: UnreportedPolicy::Wait,
        forge_settling,
    });
    if verdict.state_str() == "waiting"
        && verdict.reason() == "head_mismatch"
        && elapsed_ms >= PUSH_LAG_MS
    {
        return (
            "blocked",
            "head_mismatch",
            Some(format!(
                "PR #{} head is {}, not {}",
                pr.number,
                pr.head_sha,
                expected_head.unwrap_or("")
            )),
        );
    }
    (verdict.state_str(), verdict.reason(), None)
}

fn wait_on_branch(
    repo: &ForgeRepo,
    branch: &str,
    expected_head: Option<&str>,
    timeout_ms: u64,
    interval_ms: u64,
    grace_ms: u64,
    json_mode: bool,
) -> Result<ExitCode, Failure> {
    let started = Instant::now();
    let deadline = started + Duration::from_millis(timeout_ms);
    let mut polls = 0u32;
    let mut errors = 0usize;
    let mut last_payload: Option<Value> = None;
    let mut last_state = "waiting";
    let mut last_reason = "no_checks_yet";

    loop {
        polls += 1;
        match fetch_branch_checks(repo, branch) {
            Ok(BranchChecks {
                sha,
                checks,
                required_contexts,
            }) => {
                errors = 0;
                let elapsed_ms = started.elapsed().as_millis() as u64;
                let in_grace = elapsed_ms < grace_ms;
                let missing = missing_required_contexts(&checks, required_contexts.as_deref());
                let missing_any = in_grace && missing.as_ref().is_some_and(|m| !m.is_empty());
                let reported = ReportedChecks {
                    failing: checks.iter().any(|c| {
                        c.state == CheckState::Failing
                            || (c.required == Some(true) && c.state == CheckState::Skipped)
                    }),
                    pending: checks.iter().any(|c| c.state == CheckState::Pending),
                    passing: checks.iter().any(|c| c.state == CheckState::Passing),
                };
                let verdict = readiness(&ReadinessInput {
                    reported,
                    missing_required: missing_any,
                    ci: if checks.is_empty() { None } else { Some(true) },
                    head_polled: expected_head,
                    head_now: Some(sha.as_str()),
                    grace: in_grace,
                    unreported_policy: UnreportedPolicy::Wait,
                    forge_settling: false,
                });
                let checks_json: Vec<Value> = checks
                    .iter()
                    .map(|c| {
                        json!({
                            "name": c.name,
                            "state": check_state_str(c.state),
                            "url": c.url
                        })
                    })
                    .collect();
                last_payload = Some(json!({
                    "branch": branch,
                    "sha": sha,
                    "checks": checks_json,
                    "missingRequired": missing
                }));
                last_state = verdict.state_str();
                last_reason = verdict.reason();
                if last_state != "waiting" {
                    return emit_wait_result(
                        last_state,
                        last_reason,
                        None,
                        "branch",
                        polls,
                        elapsed_ms,
                        timeout_ms,
                        last_payload,
                        json_mode,
                    );
                }
            }
            Err(err) => {
                if !err.transient {
                    return Err(err.into());
                }
                errors += 1;
                if errors >= MAX_POLL_ERRORS {
                    return Err(err.into());
                }
            }
        }

        let now = Instant::now();
        if now >= deadline {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            return emit_wait_result(
                last_state,
                last_reason,
                None,
                "branch",
                polls,
                elapsed_ms,
                timeout_ms,
                last_payload,
                json_mode,
            );
        }
        let remaining = deadline.saturating_duration_since(now);
        let delay = Duration::from_millis(poll_delay(interval_ms, polls.saturating_sub(1)));
        thread::sleep(delay.min(remaining));
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_wait_result(
    state: &str,
    reason: &str,
    blocked_msg: Option<String>,
    target: &str,
    polls: u32,
    elapsed_ms: u64,
    timeout_ms: u64,
    detail: Option<Value>,
    json_mode: bool,
) -> Result<ExitCode, Failure> {
    let (ok_flag, code, exit_code) = match state {
        "ready" => (true, "ok", ExitCode::SUCCESS),
        "failed" => (false, "failed", ExitCode::FAILURE),
        "blocked" => (false, "blocked", ExitCode::from(3)),
        _ => (false, "pending", ExitCode::from(4)),
    };

    let mut data = Map::new();
    data.insert(
        "state".into(),
        json!(if state == "waiting" {
            "in_progress"
        } else {
            state
        }),
    );
    data.insert("reason".into(), json!(reason));
    data.insert("target".into(), json!(target));
    data.insert("polls".into(), json!(polls));
    data.insert("elapsedMs".into(), json!(elapsed_ms));
    data.insert("timeoutMs".into(), json!(timeout_ms));
    if let Some(d) = detail {
        let key = if target == "pr" { "pr" } else { "ref" };
        data.insert(key.into(), d);
    }

    if json_mode {
        let mut envelope = Map::new();
        envelope.insert("ok".into(), json!(ok_flag));
        envelope.insert("code".into(), json!(code));
        envelope.insert("data".into(), Value::Object(data));
        if let Some(msg) = blocked_msg {
            envelope.insert("error".into(), json!(msg));
        } else if !ok_flag {
            envelope.insert("error".into(), json!(format!("CI {state}: {reason}")));
        }
        println!("{}", serde_json::to_string(&Value::Object(envelope))?);
    } else {
        println!(
            "CI {state} ({reason}) after {polls} poll(s) in {}s",
            (elapsed_ms + 500) / 1_000
        );
    }
    Ok(exit_code)
}

fn emit_needs_runtime(reason: &str, json_mode: bool) -> Result<ExitCode, Failure> {
    if json_mode {
        println!("{}", json!({ "needsRuntime": true, "reason": reason }));
    }
    Ok(ExitCode::from(4))
}

fn parse_positive_u64(raw: &str, flag: &str) -> Result<u64, Failure> {
    let parsed: u64 = raw
        .parse()
        .map_err(|_| format!("invalid {flag}: expected positive integer, got '{raw}'"))?;
    if parsed == 0 {
        return Err(format!("invalid {flag}: must be >= 1").into());
    }
    Ok(parsed)
}

fn resolve_github_repo(
    cwd: &Path,
    repo_override: Option<&str>,
    host_override: Option<&str>,
) -> Result<Option<ForgeRepo>, Failure> {
    let env_gh_host = std::env::var("GH_HOST")
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| !v.is_empty());

    if let Some(repo) = repo_override {
        let (owner, name) = repo
            .split_once('/')
            .filter(|(o, n)| !o.is_empty() && !n.is_empty() && !n.contains('/'))
            .ok_or_else(|| format!("invalid --repo '{repo}': expected owner/name"))?;
        let host = host_override
            .map(str::to_owned)
            .or(env_gh_host)
            .unwrap_or_else(|| "github.com".to_owned());
        return Ok(Some(ForgeRepo {
            host,
            owner: owner.to_owned(),
            name: name.to_owned(),
        }));
    }

    let url = git_remote_url(cwd, "upstream")
        .or_else(|| git_remote_url(cwd, "origin"))
        .ok_or("cannot determine git remote URL; pass --repo <owner/name>")?;
    let addr =
        Address::parse(&url).ok_or_else(|| format!("cannot parse git remote URL '{url}'"))?;
    let host = host_override
        .map(|h| h.to_ascii_lowercase())
        .unwrap_or_else(|| addr.host());
    let is_known_github = host == "github.com"
        || host_override.is_some()
        || env_gh_host.as_deref() == Some(host.as_str());
    if !is_known_github {
        return Ok(None);
    }
    let path = addr.repo_path();
    let Some((owner, name)) = path.split_once('/') else {
        return Ok(None);
    };
    if owner.is_empty() || name.is_empty() || name.contains('/') {
        return Ok(None);
    }
    Ok(Some(ForgeRepo {
        host,
        owner: owner.to_owned(),
        name: name.to_owned(),
    }))
}

fn git_remote_url(cwd: &Path, remote: &str) -> Option<String> {
    let out = Command::new("git")
        .args(["remote", "get-url", remote])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if text.is_empty() { None } else { Some(text) }
}

fn git_current_branch(cwd: &Path) -> Option<String> {
    let out = Command::new("git")
        .args(["symbolic-ref", "--short", "HEAD"])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if text.is_empty() { None } else { Some(text) }
}

fn git_rev_parse(cwd: &Path, rev: &str) -> Option<String> {
    let out = Command::new("git")
        .args(["rev-parse", "--verify", "-q", rev])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if text.is_empty() { None } else { Some(text) }
}

fn local_branch_sha(cwd: &Path, branch: &str) -> Option<String> {
    if git_current_branch(cwd).as_deref() == Some(branch) {
        git_rev_parse(cwd, "HEAD")
    } else {
        git_rev_parse(cwd, &format!("refs/heads/{branch}"))
    }
}

fn git_ahead_behind(cwd: &Path, base_sha: &str, head_sha: &str) -> Option<(u64, u64)> {
    let range = format!("{base_sha}...{head_sha}");
    let out = Command::new("git")
        .args(["rev-list", "--left-right", "--count", &range])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut parts = text.split_whitespace();
    let behind: u64 = parts.next()?.parse().ok()?;
    let ahead: u64 = parts.next()?.parse().ok()?;
    Some((behind, ahead))
}

fn run_gh_json(repo: &ForgeRepo, args: &[String]) -> Result<Value, ForgeError> {
    let mut cmd = Command::new("gh");
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("LC_ALL", "C");
    if repo.host != "github.com" {
        cmd.env("GH_HOST", &repo.host);
    }

    let mut child = cmd
        .spawn()
        .map_err(|err| ForgeError::permanent(format!("cannot start gh CLI: {err}")))?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_reader = thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(mut p) = stdout_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    });
    let err_reader = thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(mut p) = stderr_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    });
    let deadline = Instant::now() + Duration::from_millis(GH_TIMEOUT_MS);
    let status = loop {
        if let Some(st) = child
            .try_wait()
            .map_err(|e| ForgeError::transient(e.to_string()))?
        {
            break st;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ForgeError::transient(format!(
                "gh api timed out after {GH_TIMEOUT_MS} ms"
            )));
        }
        thread::sleep(Duration::from_millis(15));
    };

    let stdout = out_reader.join().unwrap_or_default();
    let stderr = err_reader.join().unwrap_or_default();
    if !status.success() {
        let err = String::from_utf8_lossy(&stderr).trim().to_owned();
        let out = String::from_utf8_lossy(&stdout);
        let lower_err = err.to_ascii_lowercase();
        let combined_lower = format!("{lower_err}\n{}", out.to_ascii_lowercase());
        let is_403_rate_limit = lower_err.contains("403") && is_rate_limit_text(&combined_lower);
        let non_transient = !is_403_rate_limit
            && (lower_err.contains("401")
                || lower_err.contains("403")
                || lower_err.contains("404")
                || lower_err.contains("not found")
                || lower_err.contains("not logged into"));
        let msg = format!("gh api exited {:?}: {}", status.code(), redact_log(&err));
        return Err(if non_transient {
            ForgeError::permanent(msg)
        } else {
            ForgeError::transient(msg)
        });
    }
    let parsed: Value = serde_json::from_slice(&stdout)
        .map_err(|err| ForgeError::transient(format!("invalid JSON from gh api: {err}")))?;
    if let Some(errors) = parsed.get("errors").and_then(Value::as_array)
        && !errors.is_empty()
    {
        let first_type = errors
            .first()
            .and_then(|e| e.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let first_msg = errors
            .first()
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("GraphQL error");
        let rate_limited = first_type == "RATE_LIMITED"
            || (first_type == "FORBIDDEN" && is_rate_limit_text(&first_msg.to_ascii_lowercase()));
        let msg = format!("GitHub GraphQL error: {}", redact_log(first_msg));
        return Err(
            if !rate_limited && (first_type == "NOT_FOUND" || first_type == "FORBIDDEN") {
                ForgeError::permanent(msg)
            } else {
                ForgeError::transient(msg)
            },
        );
    }
    Ok(parsed)
}

fn is_rate_limit_text(lower: &str) -> bool {
    lower.contains("rate limit")
        || lower.contains("too many requests")
        || lower.contains("retry-after")
        || lower.contains("abuse detection")
        || lower.contains("rate_limited")
}

fn fetch_required_contexts(repo: &ForgeRepo, branch: &str) -> Option<Vec<String>> {
    let encoded_branch = encode_path_segment(branch);
    let branch_args = vec![
        "api".into(),
        format!(
            "repos/{}/{}/branches/{encoded_branch}",
            repo.owner, repo.name
        ),
    ];
    let branch_val = run_gh_json(repo, &branch_args).ok()?;
    if !branch_val.is_object() {
        return None;
    }

    let rules_args = vec![
        "api".into(),
        format!(
            "repos/{}/{}/rules/branches/{encoded_branch}",
            repo.owner, repo.name
        ),
    ];
    let rules_val = run_gh_json(repo, &rules_args).ok()?;
    let rules = rules_val.as_array()?;

    let mut found: BTreeSet<String> = BTreeSet::new();
    if let Some(rsc) = branch_val
        .get("protection")
        .and_then(|p| p.get("required_status_checks"))
    {
        if let Some(arr) = rsc.get("contexts").and_then(Value::as_array) {
            for item in arr {
                if let Some(s) = item.as_str()
                    && !s.is_empty()
                {
                    found.insert(s.to_owned());
                }
            }
        }
        if let Some(arr) = rsc.get("checks").and_then(Value::as_array) {
            for item in arr {
                if let Some(s) = item.get("context").and_then(Value::as_str)
                    && !s.is_empty()
                {
                    found.insert(s.to_owned());
                }
            }
        }
    }

    for rule in rules {
        if rule.get("type").and_then(Value::as_str) == Some("required_status_checks")
            && let Some(arr) = rule
                .get("parameters")
                .and_then(|p| p.get("required_status_checks"))
                .and_then(Value::as_array)
        {
            for item in arr {
                if let Some(s) = item.get("context").and_then(Value::as_str)
                    && !s.is_empty()
                {
                    found.insert(s.to_owned());
                }
            }
        }
    }

    Some(found.into_iter().collect())
}

fn encode_path_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn find_pr_for_branch(
    repo: &ForgeRepo,
    branch: &str,
    local_sha: Option<&str>,
) -> Result<Option<u64>, ForgeError> {
    let mut cursor: Option<String> = None;
    let mut open_matches: Vec<(u64, String)> = Vec::new();
    let mut fallback_closed: Option<u64> = None;

    for _ in 0..GITHUB_MAX_PAGES {
        let mut args = vec![
            "api".into(),
            "graphql".into(),
            "-f".into(),
            format!("query={FIND_PR_QUERY}"),
            "-f".into(),
            format!("owner={}", repo.owner),
            "-f".into(),
            format!("name={}", repo.name),
            "-f".into(),
            format!("head={branch}"),
        ];
        if let Some(ref c) = cursor {
            args.push("-f".into());
            args.push(format!("after={c}"));
        }
        let resp = run_gh_json(repo, &args)?;
        let prs = resp
            .get("data")
            .and_then(|d| d.get("repository"))
            .and_then(|r| r.get("pullRequests"));
        let Some(pr_conn) = prs else {
            break;
        };
        if let Some(nodes) = pr_conn.get("nodes").and_then(Value::as_array) {
            for node in nodes {
                let head_ref = node
                    .get("headRefName")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if head_ref != branch {
                    continue;
                }
                let head_owner = node
                    .get("headRepositoryOwner")
                    .and_then(|o| o.get("login"))
                    .and_then(Value::as_str);
                let head_oid = node.get("headRefOid").and_then(Value::as_str);
                let owner_match =
                    head_owner.is_some_and(|login| login.eq_ignore_ascii_case(&repo.owner));
                let sha_match = local_sha.is_some_and(|sha| head_oid == Some(sha));
                if !owner_match && !sha_match {
                    continue;
                }
                let Some(num) = node.get("number").and_then(Value::as_u64) else {
                    continue;
                };
                let state = node.get("state").and_then(Value::as_str).unwrap_or("");
                let base = node
                    .get("baseRefName")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if state == "OPEN" {
                    open_matches.push((num, base));
                } else if fallback_closed.is_none() {
                    fallback_closed = Some(num);
                }
            }
        }
        let has_next = pr_conn
            .get("pageInfo")
            .and_then(|p| p.get("hasNextPage"))
            .and_then(Value::as_bool)
            == Some(true);
        cursor = if has_next {
            pr_conn
                .get("pageInfo")
                .and_then(|p| p.get("endCursor"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        } else {
            None
        };
        if cursor.is_none() {
            break;
        }
    }

    if open_matches.len() > 1 {
        let bases: BTreeSet<&str> = open_matches.iter().map(|(_, b)| b.as_str()).collect();
        if bases.len() > 1 {
            let nums: Vec<String> = open_matches.iter().map(|(n, _)| format!("#{n}")).collect();
            return Err(ForgeError::permanent(format!(
                "multiple open PRs for branch {branch} into distinct bases ({}); pass --pr <n>",
                nums.join(", ")
            )));
        }
    }
    if let Some((num, _)) = open_matches.first() {
        return Ok(Some(*num));
    }
    Ok(fallback_closed)
}

fn fetch_pr_status(repo: &ForgeRepo, number: u64) -> Result<ParsedPr, ForgeError> {
    let mut threads_cursor: Option<String> = None;
    let mut contexts_cursor: Option<String> = None;
    let mut all_threads: Vec<ParsedThread> = Vec::new();
    let mut all_checks: Vec<ParsedCheck> = Vec::new();
    let mut truncated = false;
    let mut base_pr: Option<ParsedPr> = None;

    for page in 0..GITHUB_MAX_PAGES {
        let mut args = vec![
            "api".into(),
            "graphql".into(),
            "-f".into(),
            format!("query={PR_STATUS_QUERY}"),
            "-f".into(),
            format!("owner={}", repo.owner),
            "-f".into(),
            format!("name={}", repo.name),
            "-F".into(),
            format!("number={number}"),
        ];
        if let Some(ref tc) = threads_cursor {
            args.push("-f".into());
            args.push(format!("threads={tc}"));
        }
        if let Some(ref cc) = contexts_cursor {
            args.push("-f".into());
            args.push(format!("contexts={cc}"));
        }

        let resp = run_gh_json(repo, &args)?;
        let pr_node = resp
            .get("data")
            .and_then(|d| d.get("repository"))
            .and_then(|r| r.get("pullRequest"))
            .filter(|v| !v.is_null())
            .ok_or_else(|| {
                ForgeError::permanent(format!(
                    "pull request #{number} not found in {}",
                    repo.full_name()
                ))
            })?;

        let head_sha = pr_node
            .get("headRefOid")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();

        if let Some(ref existing) = base_pr {
            if existing.head_sha != head_sha {
                return Err(ForgeError::transient(format!(
                    "pull request #{number} head moved while paging ({} -> {}); retry",
                    existing.head_sha, head_sha
                )));
            }
        } else {
            let state = match pr_node.get("state").and_then(Value::as_str) {
                Some("MERGED") => PrState::Merged,
                Some("CLOSED") => PrState::Closed,
                _ => PrState::Open,
            };
            let mergeable = match pr_node.get("mergeable").and_then(Value::as_str) {
                Some("MERGEABLE") => Mergeable::Yes,
                Some("CONFLICTING") => Mergeable::No,
                _ => Mergeable::Unknown,
            };
            let base_sha = pr_node
                .get("baseRef")
                .and_then(|b| b.get("target"))
                .and_then(|t| t.get("oid"))
                .and_then(Value::as_str)
                .or_else(|| pr_node.get("baseRefOid").and_then(Value::as_str))
                .map(str::to_owned);
            base_pr = Some(ParsedPr {
                number: pr_node
                    .get("number")
                    .and_then(Value::as_u64)
                    .unwrap_or(number),
                title: pr_node
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                url: redact_log(pr_node.get("url").and_then(Value::as_str).unwrap_or("")),
                state,
                draft: pr_node
                    .get("isDraft")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                in_merge_queue: pr_node
                    .get("isInMergeQueue")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                mergeable,
                merge_state: pr_node
                    .get("mergeStateStatus")
                    .and_then(Value::as_str)
                    .map(|s| s.to_ascii_lowercase()),
                base: pr_node
                    .get("baseRefName")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                base_sha,
                head_branch: pr_node
                    .get("headRefName")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                head_sha: head_sha.clone(),
                review_decision: pr_node
                    .get("reviewDecision")
                    .and_then(Value::as_str)
                    .map(|s| s.to_ascii_lowercase()),
                checks: Vec::new(),
                required_contexts: None,
                threads: Vec::new(),
                truncated: false,
            });
        }

        let mut more_threads = None;
        if (page == 0 || threads_cursor.is_some())
            && let Some(rt) = pr_node.get("reviewThreads")
        {
            if let Some(nodes) = rt.get("nodes").and_then(Value::as_array) {
                for node in nodes {
                    if let Some(t) = parse_thread(node) {
                        all_threads.push(t);
                    }
                }
            }
            if rt
                .get("pageInfo")
                .and_then(|p| p.get("hasNextPage"))
                .and_then(Value::as_bool)
                == Some(true)
            {
                more_threads = rt
                    .get("pageInfo")
                    .and_then(|p| p.get("endCursor"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
            }
        }

        let mut more_contexts = None;
        if page == 0 || contexts_cursor.is_some() {
            let commit_node = pr_node
                .get("commits")
                .and_then(|c| c.get("nodes"))
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|n| n.get("commit"));
            let commit_oid = commit_node
                .and_then(|c| c.get("oid"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if commit_oid == head_sha
                && let Some(contexts) = commit_node
                    .and_then(|c| c.get("statusCheckRollup"))
                    .and_then(|r| r.get("contexts"))
            {
                if let Some(nodes) = contexts.get("nodes").and_then(Value::as_array) {
                    for node in nodes {
                        if let Some(chk) = parse_check_context(node) {
                            all_checks.push(chk);
                        }
                    }
                }
                if contexts
                    .get("pageInfo")
                    .and_then(|p| p.get("hasNextPage"))
                    .and_then(Value::as_bool)
                    == Some(true)
                {
                    more_contexts = contexts
                        .get("pageInfo")
                        .and_then(|p| p.get("endCursor"))
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                }
            }
        }

        threads_cursor = more_threads;
        contexts_cursor = more_contexts;
        if threads_cursor.is_none() && contexts_cursor.is_none() {
            break;
        }
        if page + 1 == GITHUB_MAX_PAGES {
            truncated = true;
        }
    }

    let mut pr = base_pr.ok_or_else(|| ForgeError::transient("empty pull request response"))?;
    pr.checks = latest_per_name(all_checks);
    pr.required_contexts = if !pr.base.is_empty() {
        fetch_required_contexts(repo, &pr.base)
    } else {
        None
    };
    pr.threads = all_threads;
    pr.truncated = truncated;
    Ok(pr)
}

struct BranchChecks {
    sha: String,
    checks: Vec<ParsedCheck>,
    required_contexts: Option<Vec<String>>,
}

fn fetch_branch_checks(repo: &ForgeRepo, branch: &str) -> Result<BranchChecks, ForgeError> {
    let ref_expr = format!("refs/heads/{branch}");
    let mut cursor: Option<String> = None;
    let mut sha: Option<String> = None;
    let mut all_checks: Vec<ParsedCheck> = Vec::new();

    for _ in 0..GITHUB_MAX_PAGES {
        let mut args = vec![
            "api".into(),
            "graphql".into(),
            "-f".into(),
            format!("query={BRANCH_CHECKS_QUERY}"),
            "-f".into(),
            format!("owner={}", repo.owner),
            "-f".into(),
            format!("name={}", repo.name),
            "-f".into(),
            format!("ref={ref_expr}"),
        ];
        if let Some(ref c) = cursor {
            args.push("-f".into());
            args.push(format!("contexts={c}"));
        }
        let resp = run_gh_json(repo, &args)?;
        let obj = resp
            .get("data")
            .and_then(|d| d.get("repository"))
            .and_then(|r| r.get("object"))
            .filter(|v| !v.is_null());
        let Some(commit) = obj else {
            return Err(ForgeError::permanent(format!(
                "branch {branch} was not found in {}",
                repo.full_name()
            )));
        };
        if sha.is_none() {
            sha = commit.get("oid").and_then(Value::as_str).map(str::to_owned);
        }
        let mut next_cursor = None;
        if let Some(contexts) = commit
            .get("statusCheckRollup")
            .and_then(|r| r.get("contexts"))
        {
            if let Some(nodes) = contexts.get("nodes").and_then(Value::as_array) {
                for node in nodes {
                    if let Some(chk) = parse_check_context(node) {
                        all_checks.push(chk);
                    }
                }
            }
            if contexts
                .get("pageInfo")
                .and_then(|p| p.get("hasNextPage"))
                .and_then(Value::as_bool)
                == Some(true)
            {
                next_cursor = contexts
                    .get("pageInfo")
                    .and_then(|p| p.get("endCursor"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
            }
        }
        cursor = next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    let resolved_sha = sha.ok_or_else(|| {
        ForgeError::permanent(format!(
            "branch {branch} returned no commit SHA in {}",
            repo.full_name()
        ))
    })?;
    let required_contexts = fetch_required_contexts(repo, branch);
    let mut checks = latest_per_name(all_checks);
    if let Some(ref required) = required_contexts {
        let required_set: BTreeSet<&str> = required.iter().map(String::as_str).collect();
        for check in &mut checks {
            check.required = Some(required_set.contains(check.context.as_str()));
        }
    }
    Ok(BranchChecks {
        sha: resolved_sha,
        checks,
        required_contexts,
    })
}

fn parse_check_context(node: &Value) -> Option<ParsedCheck> {
    let typename = node.get("__typename").and_then(Value::as_str)?;
    let required = node.get("isRequired").and_then(Value::as_bool);
    if typename == "StatusContext" {
        let context = node.get("context").and_then(Value::as_str)?.to_owned();
        let raw_state = node
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("PENDING")
            .to_ascii_uppercase();
        let state = match raw_state.as_str() {
            "SUCCESS" => CheckState::Passing,
            "FAILURE" | "ERROR" => CheckState::Failing,
            _ => CheckState::Pending,
        };
        let url = node
            .get("targetUrl")
            .and_then(Value::as_str)
            .map(redact_log);
        return Some(ParsedCheck {
            name: context.clone(),
            context,
            state,
            conclusion: Some(raw_state.to_ascii_lowercase()),
            url,
            run_id: None,
            job_id: None,
            required,
            workflow_id: None,
        });
    }
    if typename != "CheckRun" {
        return None;
    }
    let conclusion_raw = node
        .get("conclusion")
        .and_then(Value::as_str)
        .map(str::to_ascii_uppercase);
    if conclusion_raw.as_deref() == Some("STALE") {
        return None;
    }
    let raw_name = node.get("name").and_then(Value::as_str)?;
    let wf_run = node.get("checkSuite").and_then(|s| s.get("workflowRun"));
    let wf_name = wf_run
        .and_then(|r| r.get("workflow"))
        .and_then(|w| w.get("name"))
        .and_then(Value::as_str);
    let workflow_id = wf_run
        .and_then(|r| r.get("workflow"))
        .and_then(|w| w.get("databaseId"))
        .and_then(Value::as_i64);
    let run_id = wf_run
        .and_then(|r| r.get("databaseId"))
        .and_then(Value::as_i64);
    let job_id = if wf_run.is_some_and(|v| !v.is_null()) {
        node.get("databaseId").and_then(Value::as_i64)
    } else {
        None
    };
    let display_name = match wf_name {
        Some(wf) if !wf.is_empty() => format!("{wf} / {raw_name}"),
        _ => raw_name.to_owned(),
    };
    let status = node
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("QUEUED")
        .to_ascii_uppercase();
    let completed = status == "COMPLETED";
    let state = if !completed {
        CheckState::Pending
    } else {
        match conclusion_raw.as_deref() {
            Some("FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE") => {
                CheckState::Failing
            }
            Some("SKIPPED" | "NEUTRAL") => CheckState::Skipped,
            _ => CheckState::Passing,
        }
    };
    let conclusion = if completed {
        conclusion_raw.map(|s| s.to_ascii_lowercase())
    } else {
        Some(status.to_ascii_lowercase())
    };
    let url = node
        .get("detailsUrl")
        .and_then(Value::as_str)
        .map(redact_log);

    Some(ParsedCheck {
        name: display_name,
        context: raw_name.to_owned(),
        state,
        conclusion,
        url,
        run_id,
        job_id,
        required,
        workflow_id,
    })
}

fn latest_per_name(checks: Vec<ParsedCheck>) -> Vec<ParsedCheck> {
    let mut by_key: HashMap<(Option<i64>, String), ParsedCheck> = HashMap::new();
    let mut order: Vec<(Option<i64>, String)> = Vec::new();
    for check in checks {
        let key = (check.workflow_id, check.name.clone());
        match by_key.get(&key) {
            None => {
                order.push(key.clone());
                by_key.insert(key, check);
            }
            Some(prev) if check.job_id.unwrap_or(0) >= prev.job_id.unwrap_or(0) => {
                by_key.insert(key, check);
            }
            Some(_) => {}
        }
    }
    order
        .into_iter()
        .filter_map(|k| by_key.remove(&k))
        .collect()
}

fn parse_thread(node: &Value) -> Option<ParsedThread> {
    let id = node.get("id").and_then(Value::as_str)?.to_owned();
    let is_resolved = node
        .get("isResolved")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let is_outdated = node
        .get("isOutdated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let first_comment = node
        .get("comments")
        .and_then(|c| c.get("nodes"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.first());
    let author_node = first_comment.and_then(|c| c.get("author"));
    let author = author_node
        .and_then(|a| a.get("login"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let is_bot = author_node
        .and_then(|a| a.get("__typename"))
        .and_then(Value::as_str)
        == Some("Bot")
        || author.as_deref().is_some_and(|l| l.ends_with("[bot]"));
    let raw_body = first_comment
        .and_then(|c| c.get("body"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let redacted_body = redact_log(raw_body);
    let body = if redacted_body.len() > 280 {
        let mut end = 280;
        while end > 0 && !redacted_body.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}…", redacted_body.get(..end).unwrap_or_default())
    } else {
        redacted_body
    };
    let url = first_comment
        .and_then(|c| c.get("url"))
        .and_then(Value::as_str)
        .map(redact_log);

    Some(ParsedThread {
        id,
        path: node.get("path").and_then(Value::as_str).map(str::to_owned),
        line: node.get("line").and_then(Value::as_i64),
        author,
        is_bot,
        body,
        url,
        is_resolved,
        is_outdated,
    })
}

fn select_gating_checks<'a>(
    checks: &'a [ParsedCheck],
    required_contexts: Option<&[String]>,
) -> (Vec<&'a ParsedCheck>, bool) {
    let required: Vec<&ParsedCheck> = checks.iter().filter(|c| c.required == Some(true)).collect();
    let protection_names_checks = required_contexts.is_some_and(|r| !r.is_empty());
    if !required.is_empty() || protection_names_checks {
        (required, true)
    } else {
        (checks.iter().collect(), false)
    }
}

fn missing_required_contexts(
    checks: &[ParsedCheck],
    required_contexts: Option<&[String]>,
) -> Option<Vec<String>> {
    let required = required_contexts?;
    let seen: BTreeSet<&str> = checks.iter().map(|c| c.context.as_str()).collect();
    let missing: Vec<String> = required
        .iter()
        .filter(|ctx| !seen.contains(ctx.as_str()))
        .cloned()
        .collect();
    Some(missing)
}

fn check_state_str(state: CheckState) -> &'static str {
    match state {
        CheckState::Passing => "passing",
        CheckState::Failing => "failing",
        CheckState::Pending => "pending",
        CheckState::Skipped => "skipped",
    }
}

fn build_status_json(cwd: &Path, repo: &ForgeRepo, pr: &ParsedPr, include_behind: bool) -> Value {
    let local_sha = local_branch_sha(cwd, &pr.head_branch);
    let pushed = local_sha.as_deref().map(|s| s == pr.head_sha);

    let (gating, protected) = select_gating_checks(&pr.checks, pr.required_contexts.as_deref());
    let missing = missing_required_contexts(&pr.checks, pr.required_contexts.as_deref());
    let missing_count = missing.as_ref().map_or(0, Vec::len);
    let head_passed = pr.checks.iter().any(|c| c.state == CheckState::Passing);
    let gating_states: Vec<CheckState> = gating.iter().map(|c| c.state).collect();
    let rollup = checks_state(&gating_states, missing_count, head_passed);
    let effective_rollup = if rollup == ChecksRollupState::None && pr.checks.is_empty() {
        ChecksRollupState::Pending
    } else {
        rollup
    };

    let ci_verdict = readiness(&ReadinessInput {
        reported: ReportedChecks {
            failing: gating.iter().any(|c| c.state == CheckState::Failing),
            pending: gating.iter().any(|c| c.state == CheckState::Pending),
            passing: gating.iter().any(|c| c.state == CheckState::Passing)
                || (head_passed
                    && !gating.is_empty()
                    && gating.iter().all(|c| c.state == CheckState::Skipped)),
        },
        missing_required: missing_count > 0,
        ci: if pr.checks.is_empty() {
            None
        } else {
            Some(true)
        },
        head_polled: None,
        head_now: Some(pr.head_sha.as_str()),
        grace: false,
        unreported_policy: UnreportedPolicy::Wait,
        forge_settling: false,
    });

    let unresolved: Vec<&ParsedThread> = pr.threads.iter().filter(|t| !t.is_resolved).collect();
    let conflicts = pr.mergeable == Mergeable::No || pr.merge_state.as_deref() == Some("dirty");
    let rebase_required = pr.merge_state.as_deref() == Some("behind");

    let next_input = NextInput {
        forge: ForgeKind::Github,
        state: pr.state,
        draft: pr.draft,
        conflicts,
        rebase_required,
        mergeable: pr.mergeable,
        merge_state: pr.merge_state.as_deref(),
        in_merge_queue: pr.in_merge_queue,
        review_decision: pr.review_decision.as_deref(),
        threads: unresolved.len(),
        ci: ci_verdict,
        checks_required: protected,
    };
    let blockers = blockers_of(&next_input);
    let next = blockers.first().map_or(NextAction::Ready, |b| b.next);
    let primary_reason = blockers.first().map(|b| b.reason.as_str());
    let babysit: Option<BabysitAction> = babysit_action(next, primary_reason, pr.draft);

    let behind_base = if include_behind {
        match pr.base_sha.as_deref() {
            Some(base_sha) => match git_ahead_behind(cwd, base_sha, &pr.head_sha) {
                Some((behind, ahead)) => json!({
                    "behind": behind,
                    "ahead": ahead,
                    "baseSha": base_sha,
                    "upToDate": behind == 0
                }),
                None => json!({
                    "behind": Value::Null,
                    "ahead": Value::Null,
                    "baseSha": base_sha,
                    "upToDate": Value::Null
                }),
            },
            None => Value::Null,
        }
    } else {
        Value::Null
    };

    let failing_json: Vec<Value> = pr
        .checks
        .iter()
        .filter(|c| c.state == CheckState::Failing)
        .map(|c| {
            json!({
                "name": c.name,
                "url": c.url,
                "runId": c.run_id,
                "jobId": c.job_id,
                "conclusion": c.conclusion,
                "required": c.required,
                "logTail": []
            })
        })
        .collect();
    let pending_names: Vec<&str> = pr
        .checks
        .iter()
        .filter(|c| c.state == CheckState::Pending)
        .map(|c| c.name.as_str())
        .collect();
    let passing_count = pr
        .checks
        .iter()
        .filter(|c| c.state == CheckState::Passing)
        .count();

    let threads_json: Vec<Value> = unresolved
        .iter()
        .map(|t| {
            json!({
                "id": t.id,
                "path": t.path,
                "line": t.line,
                "author": t.author,
                "isBot": t.is_bot,
                "outdated": t.is_outdated,
                "body": t.body,
                "url": t.url
            })
        })
        .collect();

    let blocker_reasons: Vec<&str> = if pr.state == PrState::Open {
        blockers.iter().map(|b| b.reason.as_str()).collect()
    } else {
        Vec::new()
    };
    let mergeable_str = match pr.mergeable {
        Mergeable::Yes => "yes",
        Mergeable::No => "no",
        Mergeable::Unknown => "unknown",
    };
    let state_str = match pr.state {
        PrState::Open => "open",
        PrState::Closed => "closed",
        PrState::Merged => "merged",
    };

    json!({
        "forge": "github",
        "repo": repo.full_name(),
        "number": pr.number,
        "title": pr.title,
        "url": pr.url,
        "state": state_str,
        "draft": pr.draft,
        "base": pr.base,
        "head": {
            "branch": pr.head_branch,
            "sha": pr.head_sha,
            "localSha": local_sha,
            "pushed": pushed
        },
        "mergeable": mergeable_str,
        "mergeState": pr.merge_state,
        "conflicts": conflicts,
        "rebaseRequired": rebase_required,
        "inMergeQueue": pr.in_merge_queue,
        "behindBase": behind_base,
        "checks": {
            "state": effective_rollup.as_str(),
            "failing": failing_json,
            "pending": pending_names,
            "passing": passing_count,
            "missingRequired": missing
        },
        "reviews": {
            "decision": pr.review_decision,
            "unresolvedThreads": threads_json
        },
        "blockers": blocker_reasons,
        "truncated": pr.truncated,
        "next": next.as_str(),
        "babysit": babysit.map(BabysitAction::as_str)
    })
}

fn print_pr_status_lines(doc: &Value) {
    let num = doc.get("number").and_then(Value::as_u64).unwrap_or(0);
    let state = doc.get("state").and_then(Value::as_str).unwrap_or("open");
    let title = doc.get("title").and_then(Value::as_str).unwrap_or("");
    let url = doc.get("url").and_then(Value::as_str).unwrap_or("");
    let checks_state = doc
        .get("checks")
        .and_then(|c| c.get("state"))
        .and_then(Value::as_str)
        .unwrap_or("pending");
    let next = doc.get("next").and_then(Value::as_str).unwrap_or("READY");
    println!("PR #{num} ({state}): {title}  {url}");
    println!("checks: {checks_state}");
    println!("next: {next}");
}
