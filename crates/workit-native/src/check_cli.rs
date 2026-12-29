//! Native `workit-native check` (#1254 slice 15).
//!
//! Fast-path check config loader (`--list`) and light/ad-hoc check runner with
//! process-group timeout termination, bounded streaming capture, comprehensive
//! secret redaction, exact `worktreeTree` key computation, `<storeRoot>/blobs/logs`
//! persistence, and fail-closed hash-chained `type: "check"` ledger append.
//!
//! Heavy checks (unless `--no-lease`) exit `4` (`needsRuntime: "heavy_lease"`)
//! so the opt-in CLI bridge hands off to the machine-wide lease / systemd-scope
//! coordinator while light checks run at <30 ms native overhead.

use std::collections::{BTreeMap, HashMap};
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use wk_core::sha256::hex as sha256_hex;

use crate::Failure;
use crate::gc_cli::resolve_clone_store_root;
use crate::procs_cli::{now_epoch_ms, now_iso_utc};

const CHECKS_FILE: &str = ".workit/checks.json";
const LEGACY_CHECKS_FILE: &str = "workit.checks.json";
const MAX_LOG_BYTES: usize = 2 * 1024 * 1024;
const MAX_BUFFERED_RAW_BYTES: usize = MAX_LOG_BYTES * 2;
const DRAIN_MS: u64 = 250;
const TAIL_LINES: usize = 60;
const MAX_LEDGER_LINE_BYTES: usize = 4096;
const LEDGER_TAIL_WINDOW: u64 = 64 * 1024;
const LEDGER_LOCK_WAIT_MS: u64 = 2_000;
const MAX_PEM_LINES: usize = 4096;
const MAX_PEM_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone)]
struct NamedCheck {
    name: String,
    argv: Vec<String>,
    heavy: Option<CheckHeavy>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CheckHeavy {
    Cpu,
    Io,
}

#[derive(Debug, Clone)]
struct CheckConfig {
    source: String,
    root: PathBuf,
    checks: Vec<NamedCheck>,
    gates: BTreeMap<String, Vec<String>>,
    groups: BTreeMap<String, Vec<String>>,
    heavy_names: Vec<String>,
    light_names: Vec<String>,
    error: Option<String>,
    note: Option<String>,
}

#[derive(Debug)]
enum RecordError {
    Busy(String),
    Unavailable(String),
}

pub fn run(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut list_only = false;
    let mut name: Option<String> = None;
    let mut shell = false;
    let mut heavy_flag = false;
    let mut io_flag = false;
    let mut full = false;
    let mut no_lease = false;
    let mut reason: Option<String> = None;
    let mut timeout_sec: Option<f64> = None;
    let mut cwd_arg: Option<PathBuf> = None;
    let mut record = true;
    let mut json_mode = false;
    let mut ad_hoc_argv: Vec<String> = Vec::new();
    let mut positional: Vec<String> = Vec::new();

    let mut i = 0usize;
    while let Some(raw) = args.get(i) {
        let arg = raw.to_str().ok_or("non-utf8 argument to check")?;
        match arg {
            "--list" => list_only = true,
            "--shell" => shell = true,
            "--heavy" => heavy_flag = true,
            "--io" => io_flag = true,
            "--full" => full = true,
            "--no-lease" => no_lease = true,
            "--record" => record = true,
            "--no-record" => record = false,
            "--json" => json_mode = true,
            "--name" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--name takes a check name")?;
                name = Some(v.to_owned());
            }
            "--reason" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--reason takes a reason string")?;
                reason = Some(v.to_owned());
            }
            "--timeout" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--timeout takes seconds")?;
                let parsed = v
                    .parse::<f64>()
                    .map_err(|_| format!("invalid --timeout: {v}"))?;
                if !parsed.is_finite() || parsed <= 0.0 {
                    return Err("--timeout must be a positive number".into());
                }
                timeout_sec = Some(parsed);
            }
            "--cwd" => {
                i += 1;
                let v = args
                    .get(i)
                    .and_then(|s| s.to_str())
                    .ok_or("--cwd takes a directory")?;
                cwd_arg = Some(PathBuf::from(v));
            }
            "--" => {
                for tail in args.get(i + 1..).unwrap_or_default() {
                    ad_hoc_argv.push(tail.to_string_lossy().into_owned());
                }
                break;
            }
            other if other.starts_with('-') => {
                return Err(format!("unknown argument {other}").into());
            }
            other => positional.push(other.to_owned()),
        }
        i += 1;
    }

    let cwd = match cwd_arg {
        Some(dir) => dir,
        None => std::env::current_dir()?,
    };
    let config = load_check_config(&cwd);

    if list_only {
        return emit_list(&config, json_mode);
    }

    if no_lease && reason.as_deref().is_none_or(|r| r.trim().is_empty()) {
        eprintln!("workit-native check: --no-lease requires --reason \"<why>\"");
        return Ok(ExitCode::from(2));
    }

    if !ad_hoc_argv.is_empty() && !positional.is_empty() {
        eprintln!("workit-native check: pass either a check name or -- <cmd...>, not both");
        return Ok(ExitCode::from(2));
    }

    let (check_name, command, run_dir, configured, is_heavy) = if !ad_hoc_argv.is_empty() {
        let label = name.clone();
        let at_top = paths_equal(&cwd, &config.root);
        let matched = label.as_deref().and_then(|n| {
            config
                .checks
                .iter()
                .find(|c| c.name == n && !shell && at_top && c.argv == ad_hoc_argv)
        });
        let heavy = heavy_flag || io_flag || matched.is_some_and(|c| check_is_heavy(&config, c));
        (label, ad_hoc_argv, cwd.clone(), matched.is_some(), heavy)
    } else if let Some(first) = positional.first() {
        if positional.len() > 1 {
            eprintln!("workit-native check: pass one check name or use -- <cmd...>");
            return Ok(ExitCode::from(2));
        }
        if let Some(ref err) = config.error {
            eprintln!("workit-native check: {err}");
            return Ok(ExitCode::from(2));
        }
        if config.groups.contains_key(first) {
            if json_mode {
                println!(
                    "{}",
                    json!({ "needsRuntime": true, "reason": "check_group_needs_runtime" })
                );
            }
            return Ok(ExitCode::from(4));
        }
        let Some(found) = config.checks.iter().find(|c| c.name == *first) else {
            eprintln!("workit-native check: unknown check '{first}'");
            return Ok(ExitCode::from(2));
        };
        let heavy = heavy_flag || io_flag || check_is_heavy(&config, found);
        (
            Some(found.name.clone()),
            found.argv.clone(),
            config.root.clone(),
            true,
            heavy,
        )
    } else {
        eprintln!("workit-native check: pass --list, a check name, or -- <cmd...>");
        return Ok(ExitCode::from(2));
    };

    if is_heavy && !no_lease {
        if json_mode {
            println!(
                "{}",
                json!({ "needsRuntime": true, "reason": "heavy_lease" })
            );
        }
        return Ok(ExitCode::from(4));
    }

    let git_before = git_snapshot(&config.root);
    let timeout = timeout_sec.map(Duration::from_secs_f64);
    let exec = run_command(&command, &run_dir, shell, timeout, full && !json_mode)?;
    let git_after = git_snapshot(&config.root);

    let modified_worktree = match (&git_before.tree, &git_after.tree) {
        (Some(a), Some(b)) => a != b || git_before.head != git_after.head,
        _ => false,
    };

    let redacted = redact_log(&exec.raw_output);
    let bounded = bound_tail_bytes(&redacted, MAX_LOG_BYTES);
    let truncated = exec.raw_truncated || redacted.len() > MAX_LOG_BYTES;
    let passed = !exec.timed_out && exec.exit_code == 0;
    let rel_cwd = relative_cwd(&config.root, &run_dir);

    let mut log_digest: Option<String> = None;
    let mut log_ref: Option<String> = None;
    let mut log_path: Option<String> = None;
    let mut ledger_row_id: Option<String> = None;
    let mut record_error: Option<RecordError> = None;

    if record {
        match resolve_clone_store_root(&config.root) {
            Err(err) => {
                record_error = Some(RecordError::Unavailable(format!("store root: {err}")));
            }
            Ok(store_root) => {
                match store_log_blob(&store_root, &bounded) {
                    Ok((digest, rel_ref, abs_path)) => {
                        log_digest = Some(digest);
                        log_ref = Some(rel_ref);
                        log_path = Some(abs_path.to_string_lossy().into_owned());
                    }
                    Err(err) => {
                        record_error = Some(RecordError::Unavailable(format!("log blob: {err}")));
                    }
                }
                if record_error.is_none() {
                    match append_check_ledger_row(
                        &store_root,
                        &config.root,
                        &rel_cwd,
                        check_name.as_deref(),
                        configured,
                        &command,
                        shell,
                        passed,
                        exec.exit_code,
                        exec.timed_out,
                        exec.duration_ms,
                        &git_before,
                        git_after.tree.as_deref(),
                        modified_worktree,
                        log_digest.as_deref(),
                        log_ref.as_deref(),
                    ) {
                        Ok(row_id) => ledger_row_id = Some(row_id),
                        Err(err) => record_error = Some(err),
                    }
                }
            }
        }
    }

    let tail = tail_lines(&bounded, TAIL_LINES);
    let data = json!({
        "ledgerRowId": ledger_row_id,
        "checkout": config.root.to_string_lossy(),
        "cwd": rel_cwd,
        "pid": std::process::id(),
        "name": check_name,
        "argv": command,
        "configured": configured,
        "exitCode": exec.exit_code,
        "timedOut": exec.timed_out,
        "durationMs": exec.duration_ms,
        "head": git_before.head,
        "tree": git_before.tree,
        "treeAfter": git_after.tree,
        "branch": git_before.branch,
        "dirty": if modified_worktree && passed { true } else { git_before.dirty },
        "modifiedWorktree": modified_worktree,
        "logDigest": log_digest,
        "logRef": log_ref,
        "logPath": log_path,
        "logTail": tail,
        "outputBytes": exec.total_bytes,
        "logTruncated": truncated,
        "noLease": if no_lease { json!({ "reason": reason }) } else { Value::Null }
    });

    let (ok_flag, code, error_msg) = if !passed {
        let msg = if exec.timed_out {
            format!("timed out after {} ms", exec.duration_ms)
        } else {
            format!("exited {}", exec.exit_code)
        };
        (false, "failed", Some(msg))
    } else if let Some(ref err) = record_error {
        match err {
            RecordError::Busy(m) => (false, "busy", Some(format!("ledger: {m}"))),
            RecordError::Unavailable(m) => (false, "unavailable", Some(format!("ledger: {m}"))),
        }
    } else {
        (true, "ok", None)
    };

    if json_mode {
        let mut env = Map::new();
        env.insert("ok".into(), json!(ok_flag));
        env.insert("code".into(), json!(code));
        env.insert("data".into(), data);
        if let Some(ref msg) = error_msg {
            env.insert("error".into(), json!(msg));
        }
        println!("{}", serde_json::to_string(&Value::Object(env))?);
    } else {
        if !full && !tail.is_empty() {
            println!("{}", tail.join("\n"));
        }
        let label = check_name
            .as_deref()
            .or_else(|| command.first().map(String::as_str))
            .unwrap_or("check");
        eprintln!(
            "workit-native check {label}: {} in {} ms ({}); log: {}",
            if passed {
                "passed, exit 0".to_owned()
            } else if exec.timed_out {
                "timed out".to_owned()
            } else {
                format!("exited {}", exec.exit_code)
            },
            exec.duration_ms,
            if configured { "configured" } else { "ad-hoc" },
            log_path.as_deref().unwrap_or("not stored")
        );
        if let Some(ref msg) = error_msg
            && passed
        {
            eprintln!("workit-native: {msg}");
        }
    }

    if exec.timed_out {
        Ok(ExitCode::from(4))
    } else if !passed {
        let code_u8 = u8::try_from(exec.exit_code.clamp(1, 255)).unwrap_or(1);
        Ok(ExitCode::from(code_u8))
    } else if let Some(err) = record_error {
        match err {
            RecordError::Busy(_) => Ok(ExitCode::from(4)),
            RecordError::Unavailable(_) => Ok(ExitCode::from(5)),
        }
    } else {
        Ok(ExitCode::SUCCESS)
    }
}

fn emit_list(config: &CheckConfig, json_mode: bool) -> Result<ExitCode, Failure> {
    let checks_json: Vec<Value> = config
        .checks
        .iter()
        .map(|c| {
            let mut m = Map::new();
            m.insert("name".into(), json!(c.name));
            m.insert("argv".into(), json!(c.argv));
            if let Some(h) = c.heavy {
                m.insert(
                    "heavy".into(),
                    match h {
                        CheckHeavy::Cpu => json!(true),
                        CheckHeavy::Io => json!("io"),
                    },
                );
            }
            Value::Object(m)
        })
        .collect();

    if json_mode {
        let mut obj = Map::new();
        obj.insert("source".into(), json!(config.source));
        obj.insert("root".into(), json!(config.root.to_string_lossy()));
        obj.insert("checks".into(), Value::Array(checks_json));
        obj.insert("gates".into(), json!(config.gates));
        obj.insert("groups".into(), json!(config.groups));
        obj.insert("error".into(), json!(config.error));
        if let Some(ref note) = config.note {
            obj.insert("note".into(), json!(note));
        }
        println!("{}", serde_json::to_string(&Value::Object(obj))?);
        return Ok(if config.error.is_some() {
            ExitCode::from(2)
        } else {
            ExitCode::SUCCESS
        });
    }

    if let Some(ref err) = config.error {
        eprintln!("workit-native check: {err}");
        return Ok(ExitCode::from(2));
    }
    if config.checks.is_empty() {
        println!("no checks configured in {}", config.root.display());
        return Ok(ExitCode::SUCCESS);
    }
    for check in &config.checks {
        println!("{}  {}", check.name, check.argv.join(" "));
    }
    Ok(ExitCode::SUCCESS)
}

fn check_is_heavy(config: &CheckConfig, check: &NamedCheck) -> bool {
    if check.heavy.is_some() {
        return true;
    }
    if config.light_names.iter().any(|n| n == &check.name) {
        return false;
    }
    config.heavy_names.iter().any(|n| n == &check.name)
}

fn load_check_config(cwd: &Path) -> CheckConfig {
    let root = repo_toplevel(cwd).unwrap_or_else(|| cwd.to_path_buf());
    let default_heavy = vec!["test".to_owned(), "build".to_owned()];
    let default_light = vec![
        "lint".to_owned(),
        "typecheck".to_owned(),
        "format".to_owned(),
    ];

    let current = root.join(CHECKS_FILE);
    let legacy = root.join(LEGACY_CHECKS_FILE);
    let chosen = if current.is_file() {
        Some((current, CHECKS_FILE, None))
    } else if legacy.is_file() {
        Some((
            legacy,
            LEGACY_CHECKS_FILE,
            Some("checks config moved to .workit/checks.json".to_owned()),
        ))
    } else if let Some(main_root) = main_checkout_root(&root) {
        let main_cur = main_root.join(CHECKS_FILE);
        let main_leg = main_root.join(LEGACY_CHECKS_FILE);
        if main_cur.is_file() {
            Some((main_cur, CHECKS_FILE, None))
        } else if main_leg.is_file() {
            Some((
                main_leg,
                LEGACY_CHECKS_FILE,
                Some("checks config moved to .workit/checks.json".to_owned()),
            ))
        } else {
            None
        }
    } else {
        None
    };

    if let Some((file, source_name, note)) = chosen {
        return parse_checks_file(
            &file,
            &root,
            source_name,
            note,
            default_heavy,
            default_light,
        );
    }

    let defaults = detect_ecosystem_defaults(&root);
    let source = if defaults.is_empty() {
        "none".to_owned()
    } else {
        "defaults".to_owned()
    };
    CheckConfig {
        source,
        root,
        checks: defaults,
        gates: BTreeMap::new(),
        groups: BTreeMap::new(),
        heavy_names: default_heavy,
        light_names: default_light,
        error: None,
        note: None,
    }
}

fn parse_checks_file(
    file: &Path,
    root: &Path,
    source_name: &str,
    note: Option<String>,
    mut heavy_names: Vec<String>,
    mut light_names: Vec<String>,
) -> CheckConfig {
    let make_err = |msg: String| CheckConfig {
        source: source_name.to_owned(),
        root: root.to_path_buf(),
        checks: Vec::new(),
        gates: BTreeMap::new(),
        groups: BTreeMap::new(),
        heavy_names: heavy_names.clone(),
        light_names: light_names.clone(),
        error: Some(msg),
        note: note.clone(),
    };

    let text = match fs::read_to_string(file) {
        Ok(t) => t,
        Err(err) => return make_err(format!("cannot read {}: {err}", file.display())),
    };
    let parsed: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(err) => return make_err(format!("invalid JSON in {}: {err}", file.display())),
    };
    let Some(obj) = parsed.as_object() else {
        return make_err(format!("{} must be a JSON object", file.display()));
    };

    let Some(checks_map) = obj.get("checks").and_then(Value::as_object) else {
        return make_err(format!("{} must contain a 'checks' object", file.display()));
    };
    let mut checks: Vec<NamedCheck> = Vec::new();
    for (name, spec) in checks_map {
        match parse_check_spec(name, spec) {
            Ok(c) => checks.push(c),
            Err(msg) => return make_err(msg),
        }
    }

    let mut gates: BTreeMap<String, Vec<String>> = BTreeMap::new();
    if let Some(gates_map) = obj.get("gates").and_then(Value::as_object) {
        for (k, v) in gates_map {
            if let Some(s) = v.as_str() {
                gates.insert(k.clone(), vec![s.to_owned()]);
            } else if let Some(arr) = v.as_array() {
                let items: Vec<String> = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
                gates.insert(k.clone(), items);
            }
        }
    }

    let mut groups: BTreeMap<String, Vec<String>> = BTreeMap::new();
    if let Some(groups_map) = obj.get("groups").and_then(Value::as_object) {
        for (k, v) in groups_map {
            if let Some(arr) = v.as_array() {
                let items: Vec<String> = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
                groups.insert(k.clone(), items);
            }
        }
    }

    if let Some(resources) = obj.get("resources").and_then(Value::as_object) {
        if let Some(arr) = resources.get("heavy").and_then(Value::as_array) {
            heavy_names = arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
        }
        if let Some(arr) = resources.get("light").and_then(Value::as_array) {
            light_names = arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
        }
    }

    CheckConfig {
        source: source_name.to_owned(),
        root: root.to_path_buf(),
        checks,
        gates,
        groups,
        heavy_names,
        light_names,
        error: None,
        note,
    }
}

fn parse_check_spec(name: &str, spec: &Value) -> Result<NamedCheck, String> {
    let (cmd_val, heavy) = match spec {
        Value::String(_) | Value::Array(_) => (spec, None),
        Value::Object(map) => {
            let cmd = map
                .get("command")
                .ok_or_else(|| format!("check '{name}' object must have 'command'"))?;
            let heavy = match map.get("heavy") {
                None | Some(Value::Null) => None,
                Some(Value::Bool(true)) => Some(CheckHeavy::Cpu),
                Some(Value::String(s)) if s == "io" => Some(CheckHeavy::Io),
                Some(_) => {
                    return Err(format!(
                        "check '{name}' has invalid 'heavy' (expected true or \"io\")"
                    ));
                }
            };
            (cmd, heavy)
        }
        _ => {
            return Err(format!(
                "check '{name}' must be a string, string[], or object"
            ));
        }
    };

    let argv = match cmd_val {
        Value::String(s) => split_command(s).map_err(|e| format!("check '{name}': {e}"))?,
        Value::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str() else {
                    return Err(format!("check '{name}' argv entries must be strings"));
                };
                out.push(s.to_owned());
            }
            if out.is_empty() {
                return Err(format!("check '{name}' argv cannot be empty"));
            }
            out
        }
        _ => {
            return Err(format!(
                "check '{name}' command must be a string or string[]"
            ));
        }
    };

    Ok(NamedCheck {
        name: name.to_owned(),
        argv,
        heavy,
    })
}

/// Mirrors `splitCommand` in `packages/workit-core/src/check-config.ts`.
pub(crate) fn split_command(command: &str) -> Result<Vec<String>, String> {
    let mut argv: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;

    for ch in command.chars() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                current.push(ch);
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            started = true;
            continue;
        }
        if ch.is_whitespace() {
            if started {
                argv.push(std::mem::take(&mut current));
                started = false;
            }
            continue;
        }
        if is_shell_meta(ch) {
            return Err(format!(
                "shell syntax '{ch}' is not allowed in configured check commands"
            ));
        }
        current.push(ch);
        started = true;
    }
    if quote.is_some() {
        return Err("unterminated quote in check command".into());
    }
    if started {
        argv.push(current);
    }
    if argv.is_empty() {
        return Err("empty check command".into());
    }
    Ok(argv)
}

fn is_shell_meta(ch: char) -> bool {
    matches!(
        ch,
        '|' | '&'
            | ';'
            | '<'
            | '>'
            | '('
            | ')'
            | '$'
            | '`'
            | '\\'
            | '*'
            | '?'
            | '['
            | ']'
            | '{'
            | '}'
            | '~'
            | '!'
            | '#'
    )
}

fn detect_ecosystem_defaults(root: &Path) -> Vec<NamedCheck> {
    let mut checks: Vec<NamedCheck> = Vec::new();
    let mut seen: HashMap<String, ()> = HashMap::new();
    let mut add = |name: &str, argv: Vec<String>| {
        if seen.insert(name.to_owned(), ()).is_none() {
            checks.push(NamedCheck {
                name: name.to_owned(),
                argv,
                heavy: None,
            });
        }
    };

    let pkg_path = root.join("package.json");
    if let Ok(text) = fs::read_to_string(&pkg_path)
        && let Ok(val) = serde_json::from_str::<Value>(&text)
        && let Some(scripts) = val.get("scripts").and_then(Value::as_object)
    {
        let pm = detect_package_manager(root);
        for name in ["test", "lint", "typecheck", "check"] {
            if scripts.get(name).and_then(Value::as_str).is_some() {
                add(name, vec![pm.to_owned(), "run".into(), name.into()]);
            }
        }
        if scripts
            .get("test:packaging")
            .and_then(Value::as_str)
            .is_some()
        {
            add(
                "packaging",
                vec![pm.to_owned(), "run".into(), "test:packaging".into()],
            );
        }
    }

    if root.join("go.mod").is_file() {
        add("test", vec!["go".into(), "test".into(), "./...".into()]);
    }
    if root.join("Cargo.toml").is_file() {
        add("test", vec!["cargo".into(), "test".into()]);
    }
    if root.join("pytest.ini").is_file()
        || fs::read_to_string(root.join("pyproject.toml")).is_ok_and(|s| s.contains("pytest"))
    {
        add("test", vec!["pytest".into()]);
    }
    if fs::read_to_string(root.join("Makefile"))
        .is_ok_and(|s| s.lines().any(|l| l.starts_with("test:")))
    {
        add("test", vec!["make".into(), "test".into()]);
    }
    checks
}

fn detect_package_manager(root: &Path) -> &'static str {
    if root.join("bun.lock").is_file() || root.join("bun.lockb").is_file() {
        "bun"
    } else if root.join("pnpm-lock.yaml").is_file() {
        "pnpm"
    } else if root.join("yarn.lock").is_file() {
        "yarn"
    } else {
        "npm"
    }
}

fn repo_toplevel(cwd: &Path) -> Option<PathBuf> {
    let out = Command::new("git")
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if text.is_empty() {
        None
    } else {
        Some(PathBuf::from(text))
    }
}

fn main_checkout_root(root: &Path) -> Option<PathBuf> {
    let out = Command::new("git")
        .args(["rev-parse", "--git-common-dir"])
        .current_dir(root)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    let common = if Path::new(&raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        root.join(raw)
    };
    if common.file_name() != Some(OsStr::new(".git")) {
        return None;
    }
    let parent = common.parent()?.to_path_buf();
    if paths_equal(&parent, root) {
        None
    } else {
        Some(parent)
    }
}

fn paths_equal(a: &Path, b: &Path) -> bool {
    let ca = fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let cb = fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    ca == cb
}

fn relative_cwd(root: &Path, run_dir: &Path) -> String {
    let cr = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let cd = fs::canonicalize(run_dir).unwrap_or_else(|_| run_dir.to_path_buf());
    match cd.strip_prefix(&cr) {
        Ok(rel) if rel.as_os_str().is_empty() => ".".into(),
        Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
        Err(_) => ".".into(),
    }
}

struct ExecResult {
    exit_code: i32,
    timed_out: bool,
    duration_ms: u64,
    raw_output: String,
    total_bytes: usize,
    raw_truncated: bool,
}

enum PipeEvent {
    Data(Vec<u8>),
    Closed,
}

fn append_bounded(buf: &mut Vec<u8>, chunk: &[u8], cap: usize) -> bool {
    let mut dropped = false;
    if chunk.len() >= cap {
        buf.clear();
        let start = chunk.len() - cap;
        if let Some(tail) = chunk.get(start..) {
            buf.extend_from_slice(tail);
        }
        return true;
    }
    if buf.len() + chunk.len() > cap {
        let excess = buf.len() + chunk.len() - cap;
        buf.drain(..excess);
        dropped = true;
    }
    buf.extend_from_slice(chunk);
    dropped
}

fn kill_child_tree(pid: u32) {
    #[cfg(unix)]
    {
        let target = format!("-{pid}");
        let _ = Command::new("/bin/kill")
            .args(["-KILL", "--", &target])
            .env("LC_ALL", "C")
            .output()
            .or_else(|_| {
                Command::new("kill")
                    .args(["-KILL", "--", &target])
                    .env("LC_ALL", "C")
                    .output()
            });
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .output();
    }
}

fn run_command(
    argv: &[String],
    cwd: &Path,
    shell: bool,
    timeout: Option<Duration>,
    stream_to_stdout: bool,
) -> Result<ExecResult, Failure> {
    let Some(program) = argv.first() else {
        return Err("empty command".into());
    };
    let mut cmd = if shell {
        if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.args(["/d", "/s", "/c", program]);
            c
        } else {
            let mut c = Command::new("/bin/sh");
            c.args(["-c", program]);
            c
        }
    } else {
        let mut c = Command::new(program);
        c.args(argv.get(1..).unwrap_or_default());
        c
    };
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let started = Instant::now();
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            let msg = format!("cannot start {program}: {err}\n");
            let total = msg.len();
            return Ok(ExecResult {
                exit_code: 127,
                timed_out: false,
                duration_ms: started.elapsed().as_millis() as u64,
                raw_output: msg,
                total_bytes: total,
                raw_truncated: false,
            });
        }
    };

    let child_pid = child.id();
    let (tx, rx) = mpsc::channel::<PipeEvent>();
    let mut open_pipes = 0usize;

    if let Some(mut pipe) = child.stdout.take() {
        open_pipes += 1;
        let tx_out = tx.clone();
        thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            while let Ok(n) = pipe.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                if let Some(slice) = chunk.get(..n) {
                    if stream_to_stdout {
                        let _ = std::io::stdout().write_all(slice);
                    }
                    if tx_out.send(PipeEvent::Data(slice.to_vec())).is_err() {
                        break;
                    }
                }
            }
            let _ = tx_out.send(PipeEvent::Closed);
        });
    }
    if let Some(mut pipe) = child.stderr.take() {
        open_pipes += 1;
        let tx_err = tx.clone();
        thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            while let Ok(n) = pipe.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                if let Some(slice) = chunk.get(..n) {
                    if stream_to_stdout {
                        let _ = std::io::stderr().write_all(slice);
                    }
                    if tx_err.send(PipeEvent::Data(slice.to_vec())).is_err() {
                        break;
                    }
                }
            }
            let _ = tx_err.send(PipeEvent::Closed);
        });
    }
    drop(tx);

    let mut raw_buf: Vec<u8> = Vec::new();
    let mut total_bytes = 0usize;
    let mut raw_truncated = false;
    let mut timed_out = false;
    let deadline = timeout.map(|limit| started + limit);

    let status = loop {
        while let Ok(ev) = rx.try_recv() {
            match ev {
                PipeEvent::Data(bytes) => {
                    total_bytes = total_bytes.saturating_add(bytes.len());
                    if append_bounded(&mut raw_buf, &bytes, MAX_BUFFERED_RAW_BYTES) {
                        raw_truncated = true;
                    }
                }
                PipeEvent::Closed => open_pipes = open_pipes.saturating_sub(1),
            }
        }
        if let Some(st) = child.try_wait()? {
            break st;
        }
        if deadline.is_some_and(|d| Instant::now() >= d) {
            timed_out = true;
            kill_child_tree(child_pid);
            let _ = child.kill();
            break child.wait()?;
        }
        match rx.recv_timeout(Duration::from_millis(15)) {
            Ok(PipeEvent::Data(bytes)) => {
                total_bytes = total_bytes.saturating_add(bytes.len());
                if append_bounded(&mut raw_buf, &bytes, MAX_BUFFERED_RAW_BYTES) {
                    raw_truncated = true;
                }
            }
            Ok(PipeEvent::Closed) => open_pipes = open_pipes.saturating_sub(1),
            Err(mpsc::RecvTimeoutError::Timeout) | Err(mpsc::RecvTimeoutError::Disconnected) => {}
        }
    };

    if timed_out {
        kill_child_tree(child_pid);
    }

    let drain_deadline = Instant::now() + Duration::from_millis(DRAIN_MS);
    while open_pipes > 0 {
        let Some(remaining) = drain_deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        match rx.recv_timeout(remaining) {
            Ok(PipeEvent::Data(bytes)) => {
                total_bytes = total_bytes.saturating_add(bytes.len());
                if append_bounded(&mut raw_buf, &bytes, MAX_BUFFERED_RAW_BYTES) {
                    raw_truncated = true;
                }
            }
            Ok(PipeEvent::Closed) => open_pipes = open_pipes.saturating_sub(1),
            Err(_) => break,
        }
    }

    if open_pipes > 0 {
        kill_child_tree(child_pid);
    }

    let duration_ms = started.elapsed().as_millis() as u64;
    let exit_code = if timed_out {
        4
    } else {
        status.code().unwrap_or(1)
    };
    Ok(ExecResult {
        exit_code,
        timed_out,
        duration_ms,
        raw_output: String::from_utf8_lossy(&raw_buf).into_owned(),
        total_bytes,
        raw_truncated,
    })
}

pub(crate) fn redact_log(input: &str) -> String {
    let cleaned = strip_ansi(input);
    let mut out = String::with_capacity(cleaned.len());
    let mut in_pem = false;
    let mut pem_lines = 0usize;
    let mut pem_bytes = 0usize;

    for line in cleaned.split_inclusive('\n') {
        if in_pem {
            if is_pem_end(line) {
                in_pem = false;
                continue;
            }
            if is_pem_body_line(line) {
                pem_lines += 1;
                pem_bytes = pem_bytes.saturating_add(line.len());
                if pem_lines > MAX_PEM_LINES || pem_bytes > MAX_PEM_BYTES {
                    in_pem = false;
                }
                continue;
            }
            in_pem = false;
        }
        if let Some(begin) = find_pem_begin(line) {
            if let Some(prefix) = line.get(..begin) {
                out.push_str(&redact_line_secrets(prefix));
            }
            out.push_str("[REDACTED PRIVATE KEY]\n");
            if !is_pem_end(line.get(begin..).unwrap_or_default()) {
                in_pem = true;
                pem_lines = 0;
                pem_bytes = 0;
            }
            continue;
        }
        out.push_str(&redact_line_secrets(line));
    }
    out
}

fn strip_ansi(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes.get(i) == Some(&0x1b) {
            match bytes.get(i + 1) {
                Some(&b'[') => {
                    i += 2;
                    while i < bytes.len() {
                        let b = bytes.get(i).copied().unwrap_or(0);
                        i += 1;
                        if (0x40..=0x7e).contains(&b) {
                            break;
                        }
                    }
                    continue;
                }
                Some(&b']') => {
                    i += 2;
                    while i < bytes.len() {
                        if bytes.get(i) == Some(&0x07) {
                            i += 1;
                            break;
                        }
                        if bytes.get(i) == Some(&0x1b) && bytes.get(i + 1) == Some(&b'\\') {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                }
                _ => {
                    i += 1;
                    continue;
                }
            }
        }
        if let Some(ch) = input.get(i..).and_then(|s| s.chars().next()) {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn find_pem_begin(line: &str) -> Option<usize> {
    let pos = line.find("-----BEGIN ")?;
    let rest = line.get(pos..)?;
    if rest.contains("PRIVATE KEY") && rest.contains("-----") {
        Some(pos)
    } else {
        None
    }
}

fn is_pem_end(line: &str) -> bool {
    line.contains("-----END ") && line.contains("PRIVATE KEY")
}

fn is_pem_body_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return true;
    }
    if trimmed.starts_with("Proc-Type: ")
        || trimmed.starts_with("DEK-Info: ")
        || trimmed.starts_with("Comment: ")
    {
        return true;
    }
    trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
}

fn redact_line_secrets(line: &str) -> String {
    let mut text = line.to_owned();
    for prefix in [
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "glpat-",
        "sk-",
        "pk_live_",
        "sk_live_",
        "rk_live_",
        "AKIA",
        "ASIA",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "xoxr-",
        "xapp-",
        "npm_",
        "pypi-",
    ] {
        text = mask_prefixed_token(&text, prefix);
    }
    text = mask_jwts(&text);
    text = mask_bearer_global(&text);
    text = mask_url_userinfo(&text);
    text = mask_curl_user_flag(&text);
    text = mask_key_value_secrets(&text);
    text
}

fn mask_prefixed_token(input: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find(prefix) {
        if let Some(before) = rest.get(..pos) {
            out.push_str(before);
        }
        let after = rest.get(pos..).unwrap_or_default();
        let len = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            .count();
        if len >= prefix.len() + 8 {
            out.push_str("[REDACTED]");
            rest = after.get(len..).unwrap_or_default();
        } else {
            out.push_str(prefix);
            rest = after.get(prefix.len()..).unwrap_or_default();
        }
    }
    out.push_str(rest);
    out
}

fn mask_jwts(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find("eyJ") {
        if let Some(before) = rest.get(..pos) {
            out.push_str(before);
        }
        let after = rest.get(pos..).unwrap_or_default();
        let len = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
            .count();
        let candidate = after.get(..len).unwrap_or_default();
        let parts: Vec<&str> = candidate.split('.').collect();
        if parts.len() == 3 && parts.iter().all(|p| p.len() >= 8) {
            out.push_str("[REDACTED]");
            rest = after.get(len..).unwrap_or_default();
        } else {
            out.push_str("eyJ");
            rest = after.get(3..).unwrap_or_default();
        }
    }
    out.push_str(rest);
    out
}

fn mask_bearer_global(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let needle = "bearer ";
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some(rel) = lower.get(cursor..).and_then(|s| s.find(needle)) {
        let start = cursor + rel;
        let after = start + needle.len();
        let rest = input.get(after..).unwrap_or_default();
        let token_len = rest
            .bytes()
            .take_while(|b| {
                !b.is_ascii_whitespace() && !matches!(b, b'"' | b'\'' | b',' | b';' | b')' | b'}')
            })
            .count();
        if token_len >= 8 && !rest.starts_with("[REDACTED]") {
            if let Some(seg) = input.get(cursor..after) {
                out.push_str(seg);
            }
            out.push_str("[REDACTED]");
            cursor = after + token_len;
        } else {
            if let Some(seg) = input.get(cursor..after) {
                out.push_str(seg);
            }
            cursor = after;
        }
    }
    if let Some(tail) = input.get(cursor..) {
        out.push_str(tail);
    }
    out
}

fn mask_url_userinfo(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(scheme_pos) = rest.find("://") {
        let after_scheme = scheme_pos + 3;
        if let Some(head) = rest.get(..after_scheme) {
            out.push_str(head);
        }
        let tail = rest.get(after_scheme..).unwrap_or_default();
        let authority_len = tail
            .bytes()
            .take_while(|b| {
                !b.is_ascii_whitespace() && !matches!(b, b'/' | b'?' | b'#' | b'"' | b'\'')
            })
            .count();
        let authority = tail.get(..authority_len).unwrap_or_default();
        if let Some(at_pos) = authority.rfind('@') {
            let userinfo = authority.get(..at_pos).unwrap_or_default();
            if let Some(colon_pos) = userinfo.find(':') {
                if let Some(user) = userinfo.get(..colon_pos) {
                    out.push_str(user);
                }
                out.push_str(":[REDACTED]");
                if let Some(host) = authority.get(at_pos..) {
                    out.push_str(host);
                }
            } else {
                out.push_str("[REDACTED]");
                if let Some(host) = authority.get(at_pos..) {
                    out.push_str(host);
                }
            }
            rest = tail.get(authority_len..).unwrap_or_default();
        } else {
            rest = tail;
        }
    }
    out.push_str(rest);
    out
}

fn mask_curl_user_flag(input: &str) -> String {
    let mut text = input.to_owned();
    for flag in ["-u ", "--user "] {
        let mut out = String::with_capacity(text.len());
        let mut rest = text.as_str();
        while let Some(pos) = rest.find(flag) {
            let after = pos + flag.len();
            if let Some(head) = rest.get(..after) {
                out.push_str(head);
            }
            let tail = rest.get(after..).unwrap_or_default();
            let quote = tail.bytes().next().filter(|&b| b == b'"' || b == b'\'');
            let cred_start = usize::from(quote.is_some());
            let inner = tail.get(cred_start..).unwrap_or_default();
            let cred_len = inner
                .bytes()
                .take_while(|&b| match quote {
                    Some(q) => b != q,
                    None => !b.is_ascii_whitespace(),
                })
                .count();
            let cred = inner.get(..cred_len).unwrap_or_default();
            if let Some(colon) = cred.find(':') {
                if let Some(q) = quote {
                    out.push(char::from(q));
                }
                if let Some(user) = cred.get(..colon) {
                    out.push_str(user);
                }
                out.push_str(":[REDACTED]");
                let next_offset = cred_start + cred_len;
                rest = tail.get(next_offset..).unwrap_or_default();
            } else {
                rest = tail;
            }
        }
        out.push_str(rest);
        text = out;
    }
    text
}

fn is_sensitive_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    for exact in [
        "PASSWORD",
        "PASSWD",
        "PWD",
        "SECRET",
        "TOKEN",
        "API_KEY",
        "APIKEY",
        "ACCESS_KEY",
        "SECRET_KEY",
        "PRIVATE_KEY",
        "AUTH",
        "AUTHORIZATION",
        "CREDENTIAL",
        "CREDENTIALS",
        "COOKIE",
        "SIG",
        "SIGNATURE",
        "X-AMZ-SIGNATURE",
        "X-AMZ-CREDENTIAL",
        "X-AMZ-SECURITY-TOKEN",
        "CLIENT_SECRET",
        "SESSION_SECRET",
        "DATABASE_URL",
        "DSN",
    ] {
        if upper == exact {
            return true;
        }
    }
    for suffix in [
        "_PASSWORD",
        "_PASSWD",
        "_SECRET",
        "_TOKEN",
        "_API_KEY",
        "_APIKEY",
        "_ACCESS_KEY",
        "_PRIVATE_KEY",
        "_CREDENTIAL",
    ] {
        if upper.ends_with(suffix) {
            return true;
        }
    }
    false
}

fn mask_key_value_secrets(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let ch = bytes.get(i).copied().unwrap_or(0);
        if ch.is_ascii_alphabetic() || ch == b'_' {
            let key_start = i;
            let mut key_end = i;
            while key_end < bytes.len() {
                let b = bytes.get(key_end).copied().unwrap_or(0);
                if b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-') {
                    key_end += 1;
                } else {
                    break;
                }
            }
            let key = input.get(key_start..key_end).unwrap_or_default();
            let mut sep = key_end;
            let mut quoted_key = false;
            if bytes.get(sep).is_some_and(|&b| b == b'"' || b == b'\'') {
                quoted_key = true;
                sep += 1;
            }
            while sep < bytes.len() && bytes.get(sep) == Some(&b' ') {
                sep += 1;
            }
            let sep_byte = bytes.get(sep).copied();
            if is_sensitive_key(key) && matches!(sep_byte, Some(b'=') | Some(b':')) {
                let after_sep = sep + 1;
                let mut val_start = after_sep;
                while val_start < bytes.len() && bytes.get(val_start) == Some(&b' ') {
                    val_start += 1;
                }
                let quote = bytes
                    .get(val_start)
                    .copied()
                    .filter(|&b| b == b'"' || b == b'\'');
                let inner_start = val_start + usize::from(quote.is_some());
                let mut inner_end = inner_start;
                while inner_end < bytes.len() {
                    let b = bytes.get(inner_end).copied().unwrap_or(0);
                    let stop = match quote {
                        Some(q) => b == q || b == b'\n' || b == b'\r',
                        None => {
                            b.is_ascii_whitespace()
                                || matches!(b, b'&' | b';' | b',' | b')' | b'}' | b'"' | b'\'')
                        }
                    };
                    if stop {
                        break;
                    }
                    inner_end += 1;
                }
                let val = input.get(inner_start..inner_end).unwrap_or_default();
                let already_redacted = val == "[REDACTED]" || val.is_empty();
                let is_scheme_colon = sep_byte == Some(b':')
                    && !quoted_key
                    && input.get(sep..).is_some_and(|s| s.starts_with("://"));
                if !already_redacted && !is_scheme_colon && val.len() >= 3 {
                    if let Some(prefix) = input.get(key_start..inner_start) {
                        out.push_str(prefix);
                    }
                    out.push_str("[REDACTED]");
                    i = inner_end;
                    continue;
                }
            }
            if let Some(seg) = input.get(key_start..key_end) {
                out.push_str(seg);
            }
            i = key_end;
            continue;
        }
        if let Some(c) = input.get(i..).and_then(|s| s.chars().next()) {
            out.push(c);
            i += c.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn bound_tail_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut start = text.len() - max_bytes;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    let sliced = text.get(start..).unwrap_or_default();
    if let Some(nl) = sliced.find('\n') {
        sliced.get(nl + 1..).unwrap_or_default().to_owned()
    } else {
        sliced.to_owned()
    }
}

fn tail_lines(text: &str, max_lines: usize) -> Vec<String> {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    lines
        .get(start..)
        .unwrap_or_default()
        .iter()
        .map(|s| (*s).to_owned())
        .collect()
}

struct GitSnapshot {
    head: Option<String>,
    branch: Option<String>,
    dirty: bool,
    tree: Option<String>,
}

fn git_snapshot(root: &Path) -> GitSnapshot {
    let head = git_stdout(root, &["rev-parse", "HEAD"]);
    let branch = git_stdout(root, &["symbolic-ref", "--short", "HEAD"]);
    let status = git_stdout_raw(root, &["status", "--porcelain=v1"]);
    let dirty = status.as_deref().is_some_and(|s| !s.trim().is_empty());
    let tree = if !dirty {
        git_stdout(root, &["rev-parse", "--verify", "-q", "HEAD^{tree}"])
    } else {
        compute_worktree_tree(root)
    };
    GitSnapshot {
        head,
        branch,
        dirty,
        tree,
    }
}

fn compute_worktree_tree(top: &Path) -> Option<String> {
    let index_path = git_stdout(
        top,
        &["rev-parse", "--path-format=absolute", "--git-path", "index"],
    )?;
    let nanos = now_epoch_ms().max(0);
    let scratch =
        std::env::temp_dir().join(format!("workit-native-tree-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&scratch).ok()?;
    let temp_index = scratch.join("index");
    if Path::new(&index_path).is_file() {
        let _ = fs::copy(&index_path, &temp_index);
    }
    let add_ok = Command::new("git")
        .args(["add", "-A"])
        .current_dir(top)
        .env("GIT_INDEX_FILE", &temp_index)
        .output()
        .is_ok_and(|o| o.status.success());
    let tree = if add_ok {
        Command::new("git")
            .args(["write-tree"])
            .current_dir(top)
            .env("GIT_INDEX_FILE", &temp_index)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .filter(|s| !s.is_empty())
    } else {
        None
    };
    let _ = fs::remove_dir_all(&scratch);
    tree
}

fn git_stdout(cwd: &Path, args: &[&str]) -> Option<String> {
    let raw = git_stdout_raw(cwd, args)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn git_stdout_raw(cwd: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn store_log_blob(store_root: &Path, log: &str) -> Result<(String, String, PathBuf), Failure> {
    let hex = sha256_hex(log.as_bytes());
    let digest = format!("sha256:{hex}");
    let rel_ref = format!("blobs/logs/{hex}.log");
    let logs_dir = store_root.join("blobs").join("logs");
    fs::create_dir_all(&logs_dir)?;
    let dest = logs_dir.join(format!("{hex}.log"));
    if !dest.exists() {
        let tmp = logs_dir.join(format!("{hex}.{}.tmp", std::process::id()));
        fs::write(&tmp, log.as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp, &dest)?;
    }
    Ok((digest, rel_ref, dest))
}

#[allow(clippy::too_many_arguments)]
fn append_check_ledger_row(
    store_root: &Path,
    checkout_root: &Path,
    rel_cwd: &str,
    name: Option<&str>,
    configured: bool,
    argv: &[String],
    shell: bool,
    passed: bool,
    exit_code: i32,
    timed_out: bool,
    duration_ms: u64,
    git: &GitSnapshot,
    tree_after: Option<&str>,
    modified_worktree: bool,
    log_digest: Option<&str>,
    log_ref: Option<&str>,
) -> Result<String, RecordError> {
    let ledger_dir = store_root.join("ledger");
    fs::create_dir_all(&ledger_dir)
        .map_err(|e| RecordError::Unavailable(format!("cannot create ledger dir: {e}")))?;
    let file = ledger_dir.join("ledger.jsonl");
    let lock_path = ledger_dir.join("ledger.jsonl.lock");

    wait_for_ledger_lock(&lock_path)?;

    let previous_line = read_last_complete_line(&file)
        .map_err(|e| RecordError::Unavailable(format!("cannot read ledger tail: {e}")))?;
    let prev_hash: Option<String> = previous_line
        .as_deref()
        .map(|line| sha256_hex(line.as_bytes()));

    let id = new_row_id();
    let at = now_iso_utc();
    let (actor_host, actor_session, actor_agent) = actor_from_env();

    let mut body = Map::new();
    body.insert(
        "actor".into(),
        json!({
            "host": actor_host,
            "session": actor_session,
            "agentId": actor_agent
        }),
    );
    body.insert("agentFrom".into(), json!("env"));
    body.insert("argv".into(), json!(argv));
    body.insert("at".into(), json!(at));
    body.insert("attestation".into(), Value::Null);
    if let Some(ref b) = git.branch {
        body.insert("branch".into(), json!(b));
    }
    body.insert("checkout".into(), json!(checkout_root.to_string_lossy()));
    body.insert("configured".into(), json!(configured));
    body.insert("cwd".into(), json!(rel_cwd));
    body.insert(
        "dirty".into(),
        json!(if modified_worktree && passed {
            true
        } else {
            git.dirty
        }),
    );
    body.insert("durationMs".into(), json!(duration_ms));
    body.insert("exitCode".into(), json!(exit_code));
    if let Some(ref h) = git.head {
        body.insert("head".into(), json!(h));
    }
    body.insert("id".into(), json!(id));
    body.insert("logDigest".into(), json!(log_digest));
    body.insert("logRef".into(), json!(log_ref));
    if modified_worktree {
        body.insert("modifiedWorktree".into(), json!(true));
        if let Some(ta) = tree_after {
            body.insert("treeAfter".into(), json!(ta));
        }
    }
    body.insert("name".into(), json!(name));
    body.insert("observer".into(), json!("workit_cli"));
    body.insert("prevHash".into(), json!(prev_hash));
    body.insert(
        "result".into(),
        json!(if passed { "passed" } else { "failed" }),
    );
    body.insert("shell".into(), json!(shell));
    body.insert("timedOut".into(), json!(timed_out));
    if let Some(ref t) = git.tree {
        body.insert("tree".into(), json!(t));
    }
    body.insert("type".into(), json!("check"));
    body.insert("v".into(), json!(1));

    let body_json = serde_json::to_string(&Value::Object(body.clone()))
        .map_err(|e| RecordError::Unavailable(e.to_string()))?;
    if body_json.len() + 200 > MAX_LEDGER_LINE_BYTES {
        let short_argv = vec![argv.first().cloned().unwrap_or_default(), "…".to_owned()];
        body.insert("argv".into(), json!(short_argv));
    }
    let final_body_json = serde_json::to_string(&Value::Object(body.clone()))
        .map_err(|e| RecordError::Unavailable(e.to_string()))?;
    let chain_input = format!("{}\n{final_body_json}", prev_hash.as_deref().unwrap_or(""));
    let row_hash = sha256_hex(chain_input.as_bytes());
    body.insert("rowHash".into(), json!(row_hash));

    let full_line = serde_json::to_string(&Value::Object(body))
        .map_err(|e| RecordError::Unavailable(e.to_string()))?;
    let fenced = format!("\n{full_line}\n");

    let mut open = OpenOptions::new();
    open.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let mut handle = open
        .open(&file)
        .map_err(|e| RecordError::Unavailable(format!("cannot open ledger: {e}")))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(fd_meta), Ok(path_meta)) = (handle.metadata(), fs::metadata(&file))
            && (fd_meta.ino() != path_meta.ino() || fd_meta.dev() != path_meta.dev())
        {
            handle = open
                .open(&file)
                .map_err(|e| RecordError::Unavailable(format!("cannot reopen ledger: {e}")))?;
        }
    }

    handle
        .write_all(fenced.as_bytes())
        .map_err(|e| RecordError::Unavailable(format!("cannot write ledger: {e}")))?;
    Ok(id)
}

fn wait_for_ledger_lock(lock_path: &Path) -> Result<(), RecordError> {
    let deadline = Instant::now() + Duration::from_millis(LEDGER_LOCK_WAIT_MS);
    while lock_path.exists() {
        if Instant::now() >= deadline {
            return Err(RecordError::Busy(format!(
                "ledger lock held at {}",
                lock_path.display()
            )));
        }
        thread::sleep(Duration::from_millis(25));
    }
    Ok(())
}

fn read_last_complete_line(file: &Path) -> Result<Option<String>, std::io::Error> {
    let mut handle = match File::open(file) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    let len = handle.metadata()?.len();
    if len == 0 {
        return Ok(None);
    }
    let window = len.min(LEDGER_TAIL_WINDOW);
    handle.seek(SeekFrom::End(-(window as i64)))?;
    let mut buf = Vec::with_capacity(window as usize);
    handle.read_to_end(&mut buf)?;
    let text = String::from_utf8_lossy(&buf);
    let trimmed_slice = if window < len {
        match text.find('\n') {
            Some(pos) => text.get(pos + 1..).unwrap_or_default(),
            None => return Ok(None),
        }
    } else {
        text.as_ref()
    };
    let complete = match trimmed_slice.rfind('\n') {
        Some(pos) => trimmed_slice.get(..pos).unwrap_or_default(),
        None => return Ok(None),
    };
    Ok(complete
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .map(str::to_owned))
}

fn new_row_id() -> String {
    let ms = now_epoch_ms().max(0) as u64;
    let pid = std::process::id();
    let seed = format!("{ms}:{pid}:{}", Instant::now().elapsed().as_nanos());
    let hash = sha256_hex(seed.as_bytes());
    let suffix = hash.get(..12).unwrap_or(&hash);
    format!("chk-{ms:x}-{suffix}")
}

fn actor_from_env() -> (&'static str, Option<String>, Option<String>) {
    let read_env = |key: &str| -> Option<String> {
        std::env::var(key)
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
    };
    let agent = read_env("WORKIT_AGENT_ID");
    if let Some(s) = read_env("WORKIT_SESSION_ID") {
        let host = if read_env("CLAUDE_SESSION_ID").is_some() {
            "claude_code"
        } else if read_env("CODEX_THREAD_ID").is_some() {
            "codex"
        } else if read_env("ANTIGRAVITY_CONVERSATION_ID").is_some() {
            "antigravity"
        } else if read_env("OPENCODE_SESSION_ID").is_some() {
            "opencode"
        } else {
            "cli"
        };
        return (host, Some(s), agent);
    }
    for (key, host) in [
        ("CLAUDE_SESSION_ID", "claude_code"),
        ("CODEX_THREAD_ID", "codex"),
        ("ANTIGRAVITY_CONVERSATION_ID", "antigravity"),
        ("OPENCODE_SESSION_ID", "opencode"),
    ] {
        if let Some(s) = read_env(key) {
            return (host, Some(s), agent);
        }
    }
    ("cli", None, agent)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_command_handles_quotes_and_rejects_shell_meta() {
        assert_eq!(
            split_command("bun test \"a b\" 'c d'"),
            Ok(vec![
                "bun".into(),
                "test".into(),
                "a b".into(),
                "c d".into()
            ])
        );
        assert!(split_command("bun test && echo ok").is_err());
        assert!(split_command("bun test | tee log").is_err());
        assert!(split_command("bun test \"unterminated").is_err());
    }

    #[test]
    fn redact_log_strips_pem_blocks_unclosed_pem_bearer_userinfo_and_kv_secrets() {
        let sample = concat!(
            "ok\n",
            "-----BEGIN RSA PRIVATE KEY-----\n",
            "MIIEowIBAAKCAQEA\n",
            "-----END RSA PRIVATE KEY-----\n",
            "-----BEGIN PRIVATE KEY-----\n",
            "QUFBQUFBQUFB\n",
            "normal line after unclosed pem\n",
            "PASSWORD=hunter2secret\n",
            "https://alice:topsecret@example.com/repo\n",
            "Authorization: bearer lowercasetoken123456\n",
            "Bearer firsttok123456 Bearer secondtok123456\n",
            "token=ghp_1234567890abcdef1234\n",
        );
        let out = redact_log(sample);
        assert!(!out.contains("MIIEowIBAAKCAQEA"));
        assert!(!out.contains("QUFBQUFBQUFB"));
        assert!(out.contains("normal line after unclosed pem"));
        assert!(!out.contains("hunter2secret"));
        assert!(!out.contains("topsecret"));
        assert!(out.contains("https://alice:[REDACTED]@example.com/repo"));
        assert!(!out.contains("lowercasetoken123456"));
        assert!(!out.contains("firsttok123456"));
        assert!(!out.contains("secondtok123456"));
        assert!(!out.contains("ghp_1234567890abcdef1234"));
    }
}
