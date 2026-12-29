//! Native `workit-native check` (#1254 slice 15).
//!
//! Fast-path check config loader (`--list`) and light/ad-hoc check runner with
//! bounded redacted log capture, git worktree tracking, `<storeRoot>/blobs/logs`
//! persistence, and hash-chained `type: "check"` ledger append compatible with
//! `packages/workit-core/src/ledger-file.ts` (`verifyIntegrity`).
//!
//! Heavy checks (unless `--no-lease`) exit `4` (`needsRuntime: "heavy_lease"`)
//! so the opt-in CLI bridge hands off to the machine-wide lease / systemd-scope
//! coordinator while light checks run at <30 ms native overhead.

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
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
const TAIL_LINES: usize = 60;
const MAX_LEDGER_LINE_BYTES: usize = 4096;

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

    let git_before = git_snapshot(&run_dir);
    let timeout = timeout_sec.map(Duration::from_secs_f64);
    let exec = run_command(&command, &run_dir, shell, timeout, full && !json_mode)?;
    let git_after = git_snapshot(&run_dir);

    let modified_worktree = match (&git_before.tree_fingerprint, &git_after.tree_fingerprint) {
        (Some(a), Some(b)) => a != b || git_before.head != git_after.head,
        _ => false,
    };

    let redacted = redact_log(&exec.raw_output);
    let bounded = bound_tail_bytes(&redacted, MAX_LOG_BYTES);
    let truncated = redacted.len() > MAX_LOG_BYTES;
    let passed = !exec.timed_out && exec.exit_code == 0;

    let mut log_digest: Option<String> = None;
    let mut log_ref: Option<String> = None;
    let mut log_path: Option<String> = None;
    let mut ledger_row_id: Option<String> = None;

    if record && let Ok(store_root) = resolve_clone_store_root(&run_dir) {
        if let Ok((digest, rel_ref, abs_path)) = store_log_blob(&store_root, &bounded) {
            log_digest = Some(digest);
            log_ref = Some(rel_ref);
            log_path = Some(abs_path.to_string_lossy().into_owned());
        }
        if let Ok(row_id) = append_check_ledger_row(
            &store_root,
            &run_dir,
            check_name.as_deref(),
            configured,
            &command,
            shell,
            passed,
            exec.exit_code,
            exec.timed_out,
            exec.duration_ms,
            &git_before,
            modified_worktree,
            log_digest.as_deref(),
            log_ref.as_deref(),
        ) {
            ledger_row_id = Some(row_id);
        }
    }

    let tail = tail_lines(&bounded, TAIL_LINES);
    let data = json!({
        "ledgerRowId": ledger_row_id,
        "checkout": config.root.to_string_lossy(),
        "pid": std::process::id(),
        "name": check_name,
        "argv": command,
        "configured": configured,
        "exitCode": exec.exit_code,
        "timedOut": exec.timed_out,
        "durationMs": exec.duration_ms,
        "head": git_before.head,
        "branch": git_before.branch,
        "dirty": git_before.dirty,
        "modifiedWorktree": modified_worktree,
        "logDigest": log_digest,
        "logRef": log_ref,
        "logPath": log_path,
        "logTail": tail,
        "outputBytes": redacted.len(),
        "logTruncated": truncated,
        "noLease": if no_lease { json!({ "reason": reason }) } else { Value::Null }
    });

    let code = if passed { "ok" } else { "failed" };
    if json_mode {
        let mut env = Map::new();
        env.insert("ok".into(), json!(passed));
        env.insert("code".into(), json!(code));
        env.insert("data".into(), data);
        if !passed {
            let msg = if exec.timed_out {
                format!("timed out after {} ms", exec.duration_ms)
            } else {
                format!("exited {}", exec.exit_code)
            };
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
    }

    if exec.timed_out {
        Ok(ExitCode::from(4))
    } else if passed {
        Ok(ExitCode::SUCCESS)
    } else {
        let code_u8 = u8::try_from(exec.exit_code.clamp(1, 255)).unwrap_or(1);
        Ok(ExitCode::from(code_u8))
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

    let mut config_root = root.clone();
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
            config_root = main_root;
            Some((main_cur, CHECKS_FILE, None))
        } else if main_leg.is_file() {
            config_root = main_root;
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

    let _ = config_root;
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

    let mut checks: Vec<NamedCheck> = Vec::new();
    if let Some(checks_map) = obj.get("checks").and_then(Value::as_object) {
        for (name, spec) in checks_map {
            match parse_check_spec(name, spec) {
                Ok(c) => checks.push(c),
                Err(msg) => return make_err(msg),
            }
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
                None | Some(Value::Null) | Some(Value::Bool(false)) => None,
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

struct ExecResult {
    exit_code: i32,
    timed_out: bool,
    duration_ms: u64,
    raw_output: String,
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

    let started = Instant::now();
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return Ok(ExecResult {
                exit_code: 127,
                timed_out: false,
                duration_ms: started.elapsed().as_millis() as u64,
                raw_output: format!("cannot start {program}: {err}\n"),
            });
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let out_handle = thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let mut chunk = [0u8; 8192];
            while let Ok(n) = pipe.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                if let Some(slice) = chunk.get(..n) {
                    if stream_to_stdout {
                        let _ = std::io::stdout().write_all(slice);
                    }
                    buf.extend_from_slice(slice);
                }
            }
        }
        buf
    });
    let err_handle = thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let mut chunk = [0u8; 8192];
            while let Ok(n) = pipe.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                if let Some(slice) = chunk.get(..n) {
                    if stream_to_stdout {
                        let _ = std::io::stderr().write_all(slice);
                    }
                    buf.extend_from_slice(slice);
                }
            }
        }
        buf
    });

    let mut timed_out = false;
    let status = match timeout {
        None => child.wait()?,
        Some(limit) => {
            let deadline = started + limit;
            loop {
                if let Some(st) = child.try_wait()? {
                    break st;
                }
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    break child.wait()?;
                }
                thread::sleep(Duration::from_millis(15));
            }
        }
    };

    let duration_ms = started.elapsed().as_millis() as u64;
    let mut combined = out_handle.join().unwrap_or_default();
    let err_bytes = err_handle.join().unwrap_or_default();
    combined.extend_from_slice(&err_bytes);

    let exit_code = if timed_out {
        4
    } else {
        status.code().unwrap_or(1)
    };
    Ok(ExecResult {
        exit_code,
        timed_out,
        duration_ms,
        raw_output: String::from_utf8_lossy(&combined).into_owned(),
    })
}

pub(crate) fn redact_log(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_pem = false;
    for line in input.split_inclusive('\n') {
        if in_pem {
            if line.contains("-----END ") && line.contains("PRIVATE KEY") {
                in_pem = false;
            }
            continue;
        }
        if let Some(begin) = line.find("-----BEGIN ")
            && line.contains("PRIVATE KEY")
        {
            if let Some(prefix) = line.get(..begin) {
                out.push_str(prefix);
            }
            out.push_str("[REDACTED PRIVATE KEY]\n");
            if !(line.contains("-----END ") && line.contains("PRIVATE KEY")) {
                in_pem = true;
            }
            continue;
        }
        out.push_str(&redact_tokens(line));
    }
    out
}

fn redact_tokens(line: &str) -> String {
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
        "AKIA",
        "xoxb-",
        "xoxp-",
    ] {
        text = mask_prefixed_token(&text, prefix);
    }
    if let Some(idx) = text.find("Bearer ") {
        let after = idx + "Bearer ".len();
        if let Some(rest) = text.get(after..) {
            let token_len = rest
                .bytes()
                .take_while(|b| !b.is_ascii_whitespace() && *b != b'"' && *b != b'\'')
                .count();
            if token_len >= 8 {
                let mut replaced = String::with_capacity(text.len());
                if let Some(head) = text.get(..after) {
                    replaced.push_str(head);
                }
                replaced.push_str("[REDACTED]");
                if let Some(tail) = rest.get(token_len..) {
                    replaced.push_str(tail);
                }
                text = replaced;
            }
        }
    }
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
    tree_fingerprint: Option<String>,
}

fn git_snapshot(cwd: &Path) -> GitSnapshot {
    let head = git_stdout(cwd, &["rev-parse", "HEAD"]);
    let branch = git_stdout(cwd, &["symbolic-ref", "--short", "HEAD"]);
    let status = git_stdout_raw(cwd, &["status", "--porcelain=v1"]);
    let dirty = status.as_deref().is_some_and(|s| !s.trim().is_empty());
    let diff = git_stdout_raw(cwd, &["diff", "HEAD"]).unwrap_or_default();
    let tree_fingerprint = head.as_ref().map(|h| {
        let mut combined = String::new();
        combined.push_str(h);
        combined.push('\0');
        combined.push_str(status.as_deref().unwrap_or(""));
        combined.push('\0');
        combined.push_str(&diff);
        sha256_hex(combined.as_bytes())
    });
    GitSnapshot {
        head,
        branch,
        dirty,
        tree_fingerprint,
    }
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
    run_dir: &Path,
    name: Option<&str>,
    configured: bool,
    argv: &[String],
    shell: bool,
    passed: bool,
    exit_code: i32,
    timed_out: bool,
    duration_ms: u64,
    git: &GitSnapshot,
    modified_worktree: bool,
    log_digest: Option<&str>,
    log_ref: Option<&str>,
) -> Result<String, Failure> {
    let ledger_dir = store_root.join("ledger");
    fs::create_dir_all(&ledger_dir)?;
    let file = ledger_dir.join("ledger.jsonl");

    let previous_line = read_last_nonempty_line(&file);
    let prev_hash: Option<String> = previous_line
        .as_deref()
        .map(|line| sha256_hex(line.as_bytes()));

    let id = new_row_id();
    let at = now_iso_utc();

    let mut body = Map::new();
    body.insert(
        "actor".into(),
        json!({
            "kind": "workit_native",
            "session": session_from_env()
        }),
    );
    body.insert("agentFrom".into(), json!("env"));
    body.insert("argv".into(), json!(argv));
    body.insert("at".into(), json!(at));
    body.insert("attestation".into(), Value::Null);
    if let Some(ref b) = git.branch {
        body.insert("branch".into(), json!(b));
    }
    body.insert("checkout".into(), json!(run_dir.to_string_lossy()));
    body.insert("configured".into(), json!(configured));
    body.insert("cwd".into(), json!("."));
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
    body.insert("type".into(), json!("check"));
    body.insert("v".into(), json!(1));

    let body_json = serde_json::to_string(&Value::Object(body.clone()))?;
    if body_json.len() + 200 > MAX_LEDGER_LINE_BYTES {
        let short_argv = vec![argv.first().cloned().unwrap_or_default(), "…".to_owned()];
        body.insert("argv".into(), json!(short_argv));
    }
    let final_body_json = serde_json::to_string(&Value::Object(body.clone()))?;
    let chain_input = format!("{}\n{final_body_json}", prev_hash.as_deref().unwrap_or(""));
    let row_hash = sha256_hex(chain_input.as_bytes());
    body.insert("rowHash".into(), json!(row_hash));

    let full_line = serde_json::to_string(&Value::Object(body))?;
    let fenced = format!("\n{full_line}\n");

    let mut open = OpenOptions::new();
    open.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let mut handle = open.open(&file)?;
    handle.write_all(fenced.as_bytes())?;
    Ok(id)
}

fn read_last_nonempty_line(file: &Path) -> Option<String> {
    let text = fs::read_to_string(file).ok()?;
    text.lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .map(str::to_owned)
}

fn new_row_id() -> String {
    let ms = now_epoch_ms().max(0) as u64;
    let pid = std::process::id();
    let seed = format!(
        "{ms}:{pid}:{}",
        std::time::Instant::now().elapsed().as_nanos()
    );
    let hash = sha256_hex(seed.as_bytes());
    let suffix = hash.get(..12).unwrap_or(&hash);
    format!("chk-{ms:x}-{suffix}")
}

fn session_from_env() -> Option<String> {
    for key in [
        "CLAUDE_SESSION_ID",
        "CODEX_THREAD_ID",
        "ANTIGRAVITY_CONVERSATION_ID",
        "OPENCODE_SESSION_ID",
    ] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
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
    fn redact_log_strips_pem_blocks_and_tokens() {
        let sample = "ok\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\ntoken=ghp_1234567890abcdef1234\nAuthorization: Bearer supersecrettoken123\n";
        let out = redact_log(sample);
        assert!(!out.contains("MIIEowIBAAKCAQEA"));
        assert!(out.contains("[REDACTED PRIVATE KEY]"));
        assert!(!out.contains("ghp_1234567890abcdef1234"));
        assert!(!out.contains("supersecrettoken123"));
    }
}
