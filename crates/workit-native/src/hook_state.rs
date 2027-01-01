//! Filesystem state probes and `write-reach` path checks for `workit-native hook run` (#1254).
//!
//! Mirrors the fast-path filesystem probes of `packages/workit-claude-code/bin/workit-hook.mjs`,
//! `packages/workit-codex/hooks/launcher.ts`, and `packages/workit-core/src/hooks/write-reach.ts`.
//! Every probe fails conservatively (`true` -> route to runtime) on unexpected I/O errors so
//! a guard is never silently skipped.

use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};
use wk_core::hook::prefilter::{self, STATE_STORES, is_js_whitespace, is_store_name};
use wk_core::sha256;
use wk_core::store_dir::{self, Platform};
use wk_store::account_home::account_home;

const AGENT_STAMP_TTL: Duration = Duration::from_secs(120);
const AUTO_GC_INTERVAL_MS: u128 = 10 * 60_000;
const MAX_SYMLINK_HOPS: usize = 40;
const MAX_REACH_WORDS: usize = 64;

#[derive(Debug, Clone)]
pub struct HookDirs {
    pub state: PathBuf,
    pub config: PathBuf,
    pub configs: Vec<PathBuf>,
    pub home: PathBuf,
    pub state_canon: PathBuf,
    pub configs_canon: Vec<PathBuf>,
}

impl HookDirs {
    /// Resolves state/config/home directories from the process environment.
    /// Returns `None` when no home directory can be resolved (caller routes to runtime).
    pub fn from_env() -> Option<Self> {
        let sys_home = env::home_dir();
        let home = env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .or_else(|| env::var_os("USERPROFILE").filter(|v| !v.is_empty()))
            .map(PathBuf::from)
            .or_else(|| sys_home.clone())?;
        let state = store_dir::state_dir(
            Platform::CURRENT,
            |name| env::var_os(name),
            sys_home.as_deref(),
        )?;
        let config = store_dir::config_dir(
            Platform::CURRENT,
            |name| env::var_os(name),
            sys_home.as_deref(),
        )?;
        let mut configs = vec![config.clone()];
        if let Some(default_cfg) =
            store_dir::config_dir(Platform::CURRENT, |_| None, sys_home.as_deref())
            && !configs.contains(&default_cfg)
        {
            configs.push(default_cfg);
        }
        if let Some(acct_home) = account_home()
            && let Some(acct_cfg) =
                store_dir::config_dir(Platform::CURRENT, |_| None, Some(acct_home.as_path()))
            && !configs.contains(&acct_cfg)
        {
            configs.push(acct_cfg);
        }
        let state_canon = canon(&state);
        let configs_canon = configs.iter().map(|dir| canon(dir)).collect();
        Some(Self {
            state,
            config,
            configs,
            home,
            state_canon,
            configs_canon,
        })
    }
}

/// Resolves `<git-common-dir>/workit` for `cwd`, or `None` outside a git repo.
pub fn git_store_dir(cwd: &Path) -> Option<PathBuf> {
    let abs = std::path::absolute(cwd).ok()?;
    for dir in abs.ancestors() {
        let dot_git = dir.join(".git");
        let Ok(meta) = fs::metadata(&dot_git) else {
            continue;
        };
        if meta.is_dir() {
            return Some(dot_git.join("workit"));
        }
        if meta.is_file() {
            let text = fs::read_to_string(&dot_git).ok()?;
            let target = text
                .lines()
                .find_map(|line| line.strip_prefix("gitdir:").map(str::trim))
                .filter(|s| !s.is_empty())?;
            let git_dir = resolve_lexical(&dir.join(target));
            let common_file = git_dir.join("commondir");
            let common_dir = if let Ok(rel) = fs::read_to_string(&common_file) {
                resolve_lexical(&git_dir.join(rel.trim()))
            } else {
                git_dir
            };
            return Some(common_dir.join("workit"));
        }
    }
    None
}

/// Whether `cwd` has a Workit task store (`<git-common-dir>/workit/{tasks,task-index.json}`,
/// or outside git `.workit` / `<state>/folders/<slug>/tasks`). Fails conservatively (`true`).
pub fn has_task_store(cwd: &Path, state_dir: &Path) -> bool {
    let Ok(abs) = std::path::absolute(cwd) else {
        return true;
    };
    for dir in abs.ancestors() {
        let dot_git = dir.join(".git");
        if dot_git.exists() {
            let Ok(meta) = fs::metadata(&dot_git) else {
                return true;
            };
            let git_dir = if meta.is_file() {
                let Ok(text) = fs::read_to_string(&dot_git) else {
                    return true;
                };
                let Some(target) = text
                    .lines()
                    .find_map(|line| line.strip_prefix("gitdir:").map(str::trim))
                    .filter(|s| !s.is_empty())
                else {
                    return true;
                };
                let resolved = resolve_lexical(&dir.join(target));
                let common_file = resolved.join("commondir");
                if common_file.exists() {
                    let Ok(rel) = fs::read_to_string(&common_file) else {
                        return true;
                    };
                    resolve_lexical(&resolved.join(rel.trim()))
                } else {
                    resolved
                }
            } else {
                dot_git
            };
            let store = git_dir.join("workit");
            return store.join("tasks").exists() || store.join("task-index.json").exists();
        }
        if dir.join(".workit").exists() {
            return true;
        }
        let dir_canon = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        if let Some(dir_str) = dir_canon.to_str() {
            let slug = store_dir::folder_slug(Platform::CURRENT, dir_str);
            if state_dir.join("folders").join(slug).join("tasks").exists() {
                return true;
            }
        }
    }
    false
}

/// Whether an unseen standing-order revision is pending for this session/agent.
pub fn standing_pending(cwd: &Path, session: Option<&str>, agent_id: Option<&str>) -> bool {
    let Some(session) = session.filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(store) = git_store_dir(cwd) else {
        return false;
    };
    let Ok(rev) = fs::read_to_string(store.join("standing").join("rev")) else {
        return false;
    };
    let rev = rev.trim();
    if rev.is_empty() {
        return false;
    }
    let key_input = format!("{session}\0{}", agent_id.unwrap_or(""));
    let digest = sha256::hex(key_input.as_bytes());
    let key = digest.get(..32).unwrap_or(&digest);
    let seen_file = store
        .join("standing")
        .join("seen")
        .join(format!("{key}.json"));
    let seen_rev = read_json(&seen_file)
        .and_then(|val| val.get("rev").and_then(Value::as_str).map(str::to_owned));
    seen_rev.as_deref() != Some(rev)
}

/// Whether a background process RSS/idle notice waits for `session`.
pub fn proc_notice_pending(state_dir: &Path, session: Option<&str>) -> bool {
    let Some(session) = session.filter(|s| !s.is_empty()) else {
        return false;
    };
    let safe = sanitize_name(session, true);
    state_dir
        .join("procs")
        .join("notices")
        .join(format!("{safe}.json"))
        .exists()
}

/// Path to the idle/busy activity stamp file (`procs/idle/sessions/<lead>/<agent>`).
pub fn activity_file(state_dir: &Path, session: &str, agent_id: Option<&str>) -> PathBuf {
    let before_colon = session.split(':').next().unwrap_or(session);
    let stripped = before_colon
        .split_once("-w-")
        .map_or(before_colon, |(head, _)| head);
    let lead = if stripped.is_empty() {
        session
    } else {
        stripped
    };
    let agent = match agent_id.filter(|s| !s.is_empty()) {
        Some(id) => format!("a-{}", sanitize_name(id, false)),
        None => "lead".to_owned(),
    };
    state_dir
        .join("procs")
        .join("idle")
        .join("sessions")
        .join(sanitize_name(lead, false))
        .join(agent)
}

/// Whether the session/agent is currently stamped `idle`.
pub fn stamped_idle(state_dir: &Path, session: Option<&str>, agent_id: Option<&str>) -> bool {
    let Some(session) = session.filter(|s| !s.is_empty()) else {
        return false;
    };
    fs::read_to_string(activity_file(state_dir, session, agent_id))
        .is_ok_and(|content| content.starts_with("idle"))
}

/// Whether a subagent's placement stamp (`<agent_id>+place`) already exists.
pub fn agent_placed(state_dir: &Path, session: Option<&str>, agent_id: &str) -> bool {
    let Some(session) = session.filter(|s| !s.is_empty()) else {
        return false;
    };
    let place_id = format!("{agent_id}+place");
    activity_file(state_dir, session, Some(&place_id)).exists()
}

/// Whether a subagent's `workit` stamp is waiting to be claimed (modified within 120s).
pub fn agent_stamp_pending(state_dir: &Path, session: Option<&str>) -> bool {
    let Some(session) = session.filter(|s| !s.is_empty()) else {
        return false;
    };
    let digest = sha256::hex(session.as_bytes());
    let key = digest.get(..32).unwrap_or(&digest);
    let dir = state_dir.join("agent-stamps").join(key);
    let Ok(entries) = fs::read_dir(&dir) else {
        return false;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str
            .split('.')
            .nth(1)
            .is_some_and(|part| part.is_empty())
        {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(mtime) = meta.modified() else {
            continue;
        };
        let recent = now
            .duration_since(mtime)
            .map_or(true, |age| age <= AGENT_STAMP_TTL);
        if recent {
            return true;
        }
    }
    false
}

/// Reads machine (`<state>/heavy-commands.json`) and repo (`.workit/checks.json`
/// or `workit.checks.json`) custom heavy-command patterns. Returns `None` on
/// unexpected errors so the caller routes conservatively to the runtime.
pub fn extra_heavy_patterns(cwd: &Path, state_dir: &Path) -> Option<Vec<String>> {
    let mut patterns = Vec::new();
    if let Some(machine) = read_json(&state_dir.join("heavy-commands.json"))
        && let Some(items) = machine.get("patterns").and_then(Value::as_array)
    {
        for item in items {
            if let Some(s) = item.as_str() {
                patterns.push(s.to_owned());
            }
        }
    }
    let abs = std::path::absolute(cwd).ok()?;
    for dir in abs.ancestors() {
        if dir.join(".git").exists() {
            let repo = read_json(&dir.join(".workit").join("checks.json"))
                .or_else(|| read_json(&dir.join("workit.checks.json")));
            if let Some(items) = repo
                .and_then(|val| val.get("resources").cloned())
                .and_then(|res| res.get("heavyCommands").cloned())
                .and_then(|arr| arr.as_array().cloned())
            {
                for item in items {
                    if let Some(s) = item.as_str() {
                        patterns.push(s.to_owned());
                    }
                }
            }
            break;
        }
    }
    Some(patterns)
}

/// Whether a failed helper awaits pickup in `<store>/hooks/helpers-failed`.
pub fn helper_waits(cwd: &Path) -> bool {
    let Some(store) = git_store_dir(cwd) else {
        return false;
    };
    fs::read_dir(store.join("hooks").join("helpers-failed"))
        .is_ok_and(|mut entries| entries.next().is_some())
}

/// Whether `<config>/workspaces.json` configures `roles`.
/// Missing file returns `false`; unreadable file fails conservatively (`true`).
pub fn role_models_configured(config_dir: &Path) -> bool {
    let text = match fs::read_to_string(config_dir.join("workspaces.json")) {
        Ok(text) => text,
        Err(err) if err.kind() == ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    has_json_key(&text, "roles")
}

/// Whether the running Claude Code plugin version is behind `installed_plugins.json`
/// and has not yet announced that fact for `session`.
pub fn stale_unannounced(
    state_dir: &Path,
    plugin_root: Option<&Path>,
    session: Option<&str>,
) -> bool {
    let (Some(root), Some(session)) = (plugin_root, session.filter(|s| !s.is_empty())) else {
        return false;
    };
    let Some(versions_dir) = root.parent() else {
        return false;
    };
    let cache_dir = versions_dir.parent().and_then(Path::parent);
    if cache_dir.and_then(Path::file_name).and_then(|s| s.to_str()) != Some("cache") {
        return false;
    }
    let Some(running) = root
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(parse_semver_prefix)
    else {
        return false;
    };
    let Some(plugins_dir) = cache_dir.and_then(Path::parent) else {
        return false;
    };
    let Some(registry) = read_json(&plugins_dir.join("installed_plugins.json")) else {
        return false;
    };
    let Some(plugins) = registry.get("plugins").and_then(Value::as_object) else {
        return false;
    };
    for entries in plugins.values() {
        let Some(list) = entries.as_array() else {
            continue;
        };
        for entry in list {
            let Some(ver_str) = entry.get("version").and_then(Value::as_str) else {
                continue;
            };
            let Some(installed) = parse_semver_prefix(ver_str) else {
                continue;
            };
            let Some(install_path) = entry.get("installPath").and_then(Value::as_str) else {
                continue;
            };
            if Path::new(install_path).parent() == Some(versions_dir) && installed > running {
                let key_input = format!("{session}\0{ver_str}");
                let digest = sha256::hex(key_input.as_bytes());
                let key = digest.get(..32).unwrap_or(&digest);
                let marker = state_dir.join("stale-plugin").join(key);
                return !marker.exists();
            }
        }
    }
    false
}

/// Whether `text` names any resolved state/config directory (full path or its
/// last two path segments), matching `mentionsGuarded` in `workit-hook.mjs` and
/// `namesGuarded` in `hooks/prefilter.ts`.
pub fn mentions_guarded_dirs(text: &str, dirs: &HookDirs) -> bool {
    let needles: Vec<String> = [dirs.state.as_path(), dirs.state_canon.as_path()]
        .into_iter()
        .chain(dirs.configs.iter().map(PathBuf::as_path))
        .chain(dirs.configs_canon.iter().map(PathBuf::as_path))
        .flat_map(|dir| {
            let raw = dir.to_string_lossy();
            let stripped = raw
                .strip_prefix(r"\\?\")
                .or_else(|| raw.strip_prefix("//?/"))
                .unwrap_or(&raw);
            let full = prefilter::normalize_guarded_slashes(stripped);
            let trimmed = full.trim_end_matches('/');
            let mut parts = trimmed.rsplit('/');
            let last = parts.next().unwrap_or("");
            let prev = parts.next();
            let tail = match prev {
                Some(p) if !p.is_empty() => format!("{p}/{last}"),
                _ => last.to_owned(),
            };
            [full, tail]
        })
        .filter(|s| !s.is_empty())
        .collect();
    prefilter::guarded_forms(text)
        .iter()
        .any(|hay| needles.iter().any(|needle| hay.contains(needle.as_str())))
}

/// A `..` after a named step: from a symlink it climbs to another place than the text says.
fn climbs(file: &str) -> bool {
    let mut rest = file;
    while let Some(after) = rest.strip_prefix("../").or_else(|| rest.strip_prefix("./")) {
        rest = after.trim_start_matches('/');
    }
    rest.contains("/../") || rest.ends_with("/..")
}

/// Whether editing `file` relative to `cwd` reaches a guarded path (`write-reach.ts` `fileReaches`).
pub fn file_reaches(file: &str, cwd: &Path, dirs: &HookDirs) -> bool {
    if climbs(file) {
        return true;
    }
    let target = canon(&cwd.join(file));
    is_host_settings(Path::new(file))
        || is_host_settings(&target)
        || is_guarded_canonical(&target, &dirs.state_canon, &dirs.configs_canon)
}

/// A host's settings by its name: what steers the hooks is the person's (`hooks/settings-env.ts`).
fn is_host_settings(file: &Path) -> bool {
    file.file_name().is_some_and(|name| {
        ["settings.json", "settings.local.json"]
            .iter()
            .any(|settings| name.eq_ignore_ascii_case(settings))
    })
}

/// Whether shell `command` run in `cwd` may write a guarded path (`write-reach.ts` `mayReachWith`).
pub fn may_reach_shell(command: &str, cwd: &Path, dirs: &HookDirs) -> bool {
    let joined = strip_backslash_newlines(command);
    let bare: String = joined
        .chars()
        .filter(|c| !matches!(c, '\'' | '"' | '\\'))
        .collect();
    // Beside a guarded dir that the split below would cut, or a Windows one,
    // whose separators `bare` has lost, any path is left to the runtime.
    let unsplit = |dir: &PathBuf| {
        let dir = dir.to_string_lossy();
        if is_windows_path(&dir) {
            joined.contains(['\\', '/', '~'])
        } else {
            dir.contains(is_reach_break) && bare.contains(['/', '~'])
        }
    };
    if command.contains("$'")
        || command.contains("$\"")
        || has_brace_list(&bare)
        || dirs.configs.iter().any(unsplit)
        || unsplit(&dirs.state)
    {
        return true;
    }
    // A write to a variable's or a pattern's path: the launcher and the judge resolve it.
    let writes = prefilter::maybe_gated(&bare) || prefilter::takes_folder(&bare);
    if writes && (names_variable(&bare) || bare.contains(['*', '?', '['])) {
        return true;
    }
    // The folder of a `find` after a `cd` is the judge's to resolve; without one it starts here.
    let finds = prefilter::find_takes(&bare);
    if finds == Some(true) {
        return true;
    }
    let mut words: HashSet<&str> = finds.map(|_| ".").into_iter().collect();
    for word in bare.split(is_reach_break).filter(|w| !w.is_empty()) {
        words.insert(word);
        if words.len() > MAX_REACH_WORDS {
            return true;
        }
    }
    let home_str = dirs.home.to_string_lossy();
    let reaches = |word: &str| {
        let expanded = expand_leading_home(word, &home_str);
        file_reaches(&expanded, cwd, dirs)
            || (writes && holds_guarded(&expanded, cwd, dirs))
            || (finds.is_some() && cwd.join(&expanded).join(".git/workit").exists())
    };
    words.into_iter().any(|word| {
        if reaches(word) {
            return true;
        }
        if word.starts_with('-') {
            let rest = word
                .trim_start_matches('-')
                .trim_start_matches(|c: char| c.is_ascii_alphabetic());
            if !rest.is_empty() && reaches(rest) {
                return true;
            }
        }
        false
    })
}

/// Whether `text` names a shell variable (`$X`, `${X}`), a leading `$HOME` aside.
fn names_variable(text: &str) -> bool {
    text.match_indices('$').any(|(at, _)| {
        let rest = text.get(at + 1..).unwrap_or("");
        let name = rest.strip_prefix('{').unwrap_or(rest);
        let home = ["HOME/", "HOME}/"].iter().any(|h| name.starts_with(h));
        !home && name.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
    })
}

/// Whether `file` is a folder that holds the state dir or a config dir: a delete or a move takes them along.
fn holds_guarded(file: &str, cwd: &Path, dirs: &HookDirs) -> bool {
    let target = canon(&cwd.join(file));
    std::iter::once(&dirs.state_canon)
        .chain(&dirs.configs_canon)
        .any(|dir| within(&target, dir))
}

fn is_windows_path(dir: &str) -> bool {
    match dir.as_bytes() {
        [b'\\', ..] => true,
        [drive, b':', ..] => drive.is_ascii_alphabetic(),
        _ => false,
    }
}

/// Canonicalizes `file` by resolving the nearest existing ancestor and following
/// dangling symlinks up to 40 hops (`write-reach.ts` `canon`).
pub fn canon(file: &Path) -> PathBuf {
    let fold = |p: PathBuf| -> PathBuf {
        if cfg!(any(target_os = "macos", windows)) {
            PathBuf::from(p.to_string_lossy().to_lowercase())
        } else {
            p
        }
    };
    let mut dir = resolve_lexical(file);
    let mut rest = PathBuf::new();
    let mut hops = 0usize;
    loop {
        if let Ok(real) = fs::canonicalize(&dir) {
            let combined = if rest.as_os_str().is_empty() {
                real
            } else {
                real.join(&rest)
            };
            return fold(combined);
        }
        let link = fs::read_link(&dir).ok().map(|to| {
            let from = dir.parent().unwrap_or_else(|| Path::new(""));
            let resolved_from = fs::canonicalize(from).unwrap_or_else(|_| from.to_path_buf());
            resolve_lexical(&resolved_from.join(to))
        });
        if let Some(target) = link
            && hops <= MAX_SYMLINK_HOPS
        {
            hops += 1;
            dir = if rest.as_os_str().is_empty() {
                target
            } else {
                target.join(&rest)
            };
            rest.clear();
            continue;
        }
        let Some(parent) = dir.parent() else {
            return fold(resolve_lexical(file));
        };
        if parent == dir {
            return fold(resolve_lexical(file));
        }
        if let Some(name) = dir.file_name() {
            rest = if rest.as_os_str().is_empty() {
                PathBuf::from(name)
            } else {
                Path::new(name).join(&rest)
            };
        }
        dir = parent.to_path_buf();
    }
}

fn is_guarded_canonical(file: &Path, state_canon: &Path, configs_canon: &[PathBuf]) -> bool {
    if configs_canon.iter().any(|dir| within(dir, file)) {
        return true;
    }
    file.strip_prefix(state_canon).is_ok_and(in_state_store) || in_repo_ledger(file)
}

/// Whether `rel`, a path below the state dir, leads to one of `STATE_STORES` or into it.
fn in_state_store(rel: &Path) -> bool {
    STATE_STORES.iter().any(|store| {
        let mut steps = rel.components();
        store.split('/').all(|want| {
            steps
                .next()
                .is_some_and(|step| is_store_name(want, &step.as_os_str().to_string_lossy()))
        })
    })
}

fn within(parent: &Path, child: &Path) -> bool {
    child == parent || child.starts_with(parent)
}

fn is_ledger_or_store_db(name: &str) -> bool {
    matches!(
        name,
        "ledger" | "store.db" | "store.db-wal" | "store.db-shm" | "store.db-journal"
    )
}

fn in_repo_ledger(file: &Path) -> bool {
    let text = file.to_string_lossy();
    let normalized = text.replace('\\', "/");
    let mut start = 0;
    while let Some(rel) = normalized.get(start..).and_then(|s| s.find("/workit")) {
        let idx = start + rel;
        start = idx + 1;
        let after = normalized.get(idx + 7..).unwrap_or("");
        let matches_target = if after.is_empty() {
            true
        } else if let Some(rest) = after.strip_prefix('/') {
            let next = rest.split('/').next().unwrap_or("");
            is_ledger_or_store_db(next)
        } else {
            false
        };
        if !matches_target {
            continue;
        }
        let git_dir_str = normalized.get(..idx).unwrap_or("");
        if git_dir_str == ".git" || git_dir_str.ends_with("/.git") {
            return true;
        }
        let git_dir = Path::new(git_dir_str);
        if git_dir.join("HEAD").exists() && git_dir.join("objects").exists() {
            return true;
        }
    }
    false
}

pub fn has_youtrack_config(dirs: &HookDirs) -> bool {
    if let Some(custom) = env::var_os("WORKIT_YOUTRACK_CONFIG").filter(|v| !v.is_empty())
        && Path::new(&custom).exists()
    {
        return true;
    }
    for dir in &dirs.configs {
        if dir.join("youtrack.json").exists() {
            return true;
        }
        let ws = dir.join("workspaces.json");
        if ws.exists() {
            let Ok(text) = fs::read_to_string(&ws) else {
                return true;
            };
            if text.to_ascii_lowercase().contains("\"youtrack\"") {
                return true;
            }
        }
    }
    false
}

fn resolve_lexical(path: &Path) -> PathBuf {
    let abs = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn is_reach_break(c: char) -> bool {
    is_js_whitespace(c) || matches!(c, ';' | '&' | '|' | '(' | ')' | '<' | '>' | '=' | ':' | ',')
}

fn has_brace_list(bare: &str) -> bool {
    let bytes = bare.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        if b != b'{' {
            continue;
        }
        if idx > 0 && bytes.get(idx - 1) == Some(&b'$') {
            continue;
        }
        if let Some(rest) = bare.get(idx + 1..)
            && let Some(close) = rest.find('}')
            && let Some(inner) = rest.get(..close)
            && !inner.contains(['{', '}'])
            && !inner.chars().any(is_js_whitespace)
            && inner.contains(',')
        {
            return true;
        }
    }
    false
}

fn expand_leading_home(word: &str, home: &str) -> String {
    for prefix in ["~", "$HOME", "${HOME}"] {
        if let Some(rest) = word.strip_prefix(prefix)
            && (rest.is_empty() || rest.starts_with('/'))
        {
            return format!("{home}{rest}");
        }
    }
    word.to_owned()
}

fn strip_backslash_newlines(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes.get(i) == Some(&b'\\') {
            if bytes.get(i + 1) == Some(&b'\n') {
                i += 2;
                continue;
            }
            if bytes.get(i + 1) == Some(&b'\r') && bytes.get(i + 2) == Some(&b'\n') {
                i += 3;
                continue;
            }
        }
        if let Some(ch) = text.get(i..).and_then(|s| s.chars().next()) {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn sanitize_name(value: &str, allow_dot: bool) -> String {
    let cleaned: String = value
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric()
                || matches!(c, '_' | '@' | '+' | '-')
                || (allow_dot && c == '.')
            {
                c
            } else {
                '-'
            }
        })
        .take(120)
        .collect();
    if cleaned.is_empty() {
        "none".to_owned()
    } else {
        cleaned
    }
}

fn read_json(file: &Path) -> Option<Value> {
    let text = fs::read_to_string(file).ok()?;
    serde_json::from_str(&text).ok()
}

fn has_json_key(text: &str, key: &str) -> bool {
    let needle = format!("\"{key}\"");
    for (idx, _) in text.match_indices(&needle) {
        if let Some(rest) = text.get(idx + needle.len()..)
            && rest.trim_start().starts_with(':')
        {
            return true;
        }
    }
    false
}

fn parse_semver_prefix(text: &str) -> Option<(u64, u64, u64)> {
    let mut parts = text.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch_raw = parts.next()?;
    let digits: String = patch_raw.chars().take_while(char::is_ascii_digit).collect();
    let patch = digits.parse().ok()?;
    Some((major, minor, patch))
}

pub fn drop_post_tool_stamps(state_dir: &Path, session_id: &str, tool_use_id: &str) {
    let ses_hash = sha256::hex(session_id.as_bytes());
    let use_hash = sha256::hex(tool_use_id.as_bytes());
    let Some(ses_part) = ses_hash.get(..32) else {
        return;
    };
    let Some(use_part) = use_hash.get(..8) else {
        return;
    };
    let dir = state_dir.join("agent-stamps").join(ses_part);
    let tag = format!(".{use_part}-");
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name.to_string_lossy().contains(&tag) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub fn has_background_ampersand(command: &str) -> bool {
    let bytes = command.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b != b'&' {
            continue;
        }
        let prev = i.checked_sub(1).and_then(|p| bytes.get(p).copied());
        let next = bytes.get(i + 1).copied();
        if !matches!(prev, Some(b'&' | b'<' | b'>')) && !matches!(next, Some(b'&' | b'>')) {
            return true;
        }
    }
    false
}

pub fn has_limit_hint(message: &str) -> bool {
    if message.encode_utf16().count() > 1000 {
        return false;
    }
    let lower = message.to_ascii_lowercase();
    if lower.contains("rate_limit") {
        return true;
    }
    contains_word(&lower, "limit")
        || contains_word(&lower, "quota")
        || contains_word(&lower, "429")
        || contains_word_phrase(&lower, &["out", "of", "usage"])
        || contains_word_phrase(&lower, &["out", "of", "extra", "usage"])
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn contains_word(lower: &str, needle: &str) -> bool {
    let bytes = lower.as_bytes();
    for (idx, _) in lower.match_indices(needle) {
        let left_ok = idx
            .checked_sub(1)
            .and_then(|p| bytes.get(p))
            .is_none_or(|&b| !is_word_byte(b));
        let right_ok = bytes
            .get(idx + needle.len())
            .is_none_or(|&b| !is_word_byte(b));
        if left_ok && right_ok {
            return true;
        }
    }
    false
}

fn contains_word_phrase(lower: &str, words: &[&str]) -> bool {
    let tokens: Vec<&str> = lower
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|s| !s.is_empty())
        .collect();
    tokens.windows(words.len()).any(|win| win == words)
}

pub fn record_hook_run(state_dir: &Path, host: &str, event: &str) {
    let safe = |part: &str| -> String {
        part.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
                    c
                } else {
                    '-'
                }
            })
            .take(64)
            .collect()
    };
    let dir = state_dir.join("hook-runs");
    let file = dir.join(format!("{}__{}.json", safe(host), safe(event)));
    let prev_count = read_json(&file)
        .and_then(|v| v.get("count").and_then(Value::as_u64))
        .unwrap_or(0);
    let body = json!({
        "host": host,
        "event": event,
        "at": utc_iso_now(),
        "count": prev_count + 1,
    })
    .to_string();
    if fs::write(&file, &body).is_err() && fs::create_dir_all(&dir).is_ok() {
        let _ = fs::write(&file, &body);
    }
}

fn utc_iso_now() -> String {
    let dur = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = dur.as_secs();
    let millis = dur.subsec_millis();
    let days = i64::try_from(total_secs / 86_400).unwrap_or(0);
    let rem = total_secs % 86_400;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = u64::try_from(z - era * 146_097).unwrap_or(0);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = i64::try_from(yoe).unwrap_or(0) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (
        year,
        u32::try_from(m).unwrap_or(1),
        u32::try_from(d).unwrap_or(1),
    )
}

/// Whether a pending auto-gc one-line notice waits in `<state>/gc/pending-notice.json`.
pub fn auto_gc_notice_pending(state_dir: &Path) -> bool {
    state_dir.join("gc").join("pending-notice.json").exists()
}

/// Whether `workit gc --auto` is due (`WORKIT_AUTO_GC != "0"` and neither
/// `auto.stamp` nor `auto-trigger.stamp` is younger than 10 minutes).
pub fn auto_gc_due(state_dir: &Path) -> bool {
    if env::var("WORKIT_AUTO_GC").ok().as_deref() == Some("0") {
        return false;
    }
    let now_ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let gc_dir = state_dir.join("gc");
    for name in ["auto.stamp", "auto-trigger.stamp"] {
        if let Ok(text) = fs::read_to_string(gc_dir.join(name))
            && let Ok(last) = text.trim().parse::<u128>()
            && last <= now_ms
            && now_ms.saturating_sub(last) < AUTO_GC_INTERVAL_MS
        {
            return false;
        }
    }
    true
}

/// Whether `away.json` is active or a session-specific `.away` file exists
/// (meaning `awayNote`, `awayShown`, or the "user is back" line may fire).
pub fn away_pending(
    state_dir: &Path,
    cwd: Option<&Path>,
    host_name: &str,
    session: Option<&str>,
    agent_id: Option<&str>,
) -> bool {
    if state_dir.join("away.json").exists() {
        return true;
    }
    let (Some(cwd), Some(ses)) = (cwd, session.filter(|s| !s.is_empty())) else {
        return false;
    };
    let Some(store) = git_store_dir(cwd) else {
        return false;
    };
    let key_input = format!("{host_name}\0{ses}\0{}", agent_id.unwrap_or(""));
    let digest = sha256::hex(key_input.as_bytes());
    let Some(key) = digest.get(..32) else {
        return true;
    };
    store
        .join("hooks")
        .join(format!("skills-{key}.json.away"))
        .exists()
}

/// Whether `<state>/approvals/inline` has any pending inline approval ticket files.
pub fn has_pending_inline_asks(state_dir: &Path) -> bool {
    let dir = state_dir.join("approvals").join("inline");
    match fs::read_dir(&dir) {
        Ok(mut entries) => entries.next().is_some(),
        Err(err) if err.kind() == ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

/// Whether a pending compaction mark awaits `PostCompact` in `<store>/hooks/skills-<hash>.json.compact`.
/// Fails conservatively (`true`) on unexpected I/O errors.
pub fn has_compact_mark(cwd: &Path, host_name: &str, session: Option<&str>) -> bool {
    let Some(ses) = session.filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(store) = git_store_dir(cwd) else {
        return false;
    };
    let key_input = format!("{host_name}\0{ses}");
    let digest = sha256::hex(key_input.as_bytes());
    let Some(key) = digest.get(..32) else {
        return true;
    };
    let file = store
        .join("hooks")
        .join(format!("skills-{key}.json.compact"));
    let text = match fs::read_to_string(&file) {
        Ok(text) => text,
        Err(err) if err.kind() == ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v.get("mark").and_then(Value::as_str).map(|s| !s.is_empty()))
        .unwrap_or(false)
}

/// Whether any subagent activity stamp (`a-*`) exists under `<state>/procs/idle/sessions/<lead>/`.
pub fn has_helper_agents_at_work(state_dir: &Path, session: Option<&str>) -> bool {
    let Some(ses) = session.filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(dir) = activity_file(state_dir, ses, None)
        .parent()
        .map(Path::to_path_buf)
    else {
        return false;
    };
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    for entry in entries.flatten() {
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with("a-"))
        {
            return true;
        }
    }
    false
}

/// `<lead session>:<agent id>`, matching `handle.ts` `subagentSession`.
pub fn subagent_session_id(session: &str, agent_id: &str) -> String {
    let combined = if session.is_empty() {
        agent_id.to_owned()
    } else {
        format!("{session}:{agent_id}")
    };
    session_safe(&combined).chars().take(128).collect()
}

fn session_safe(value: &str) -> String {
    value
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '@' | '/' | '+' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect()
}

/// Marks every `<state>/live-sessions/*.json` marker owned by `session` as ended (`endedAt`),
/// matching `core/live-session.ts` `endLiveSession`. Never throws or alters other sessions.
pub fn end_live_session(state_dir: &Path, session: &str) {
    let trimmed = session.trim();
    if trimmed.is_empty() {
        return;
    }
    let safe = session_safe(trimmed);
    let dir = state_dir.join("live-sessions");
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let ended_at = utc_iso_now();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(mut val) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let Some(obj) = val.as_object_mut() else {
            continue;
        };
        if obj.get("session").and_then(Value::as_str) != Some(safe.as_str()) {
            continue;
        }
        if obj
            .get("endedAt")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            continue;
        }
        obj.insert("endedAt".to_owned(), Value::String(ended_at.clone()));
        let mut temp_os = path.as_os_str().to_os_string();
        temp_os.push(format!(".{}.tmp", std::process::id()));
        let temp = PathBuf::from(temp_os);
        if fs::write(&temp, val.to_string()).is_ok() {
            let _ = fs::rename(&temp, &path);
        }
        let _ = fs::remove_file(&temp);
    }
}

pub fn stamp_lead_idle(state_dir: &Path, session_id: &str) {
    let now_ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let path = activity_file(state_dir, session_id, None);
    write_stamp_file(&path, &format!("idle - whole {now_ms}\n"));
}

pub fn settle_judge(cwd: &Path, session_id: &str, agent_id: &str) {
    settle_judge_for_host(cwd, "claude_code", session_id, agent_id);
}

pub fn settle_judge_for_host(cwd: &Path, host_name: &str, session_id: &str, agent_id: &str) {
    let Ok(real_cwd) = fs::canonicalize(cwd) else {
        return;
    };
    let Some(store) = git_store_dir(&real_cwd) else {
        return;
    };
    let key_input = format!("{host_name}\0{session_id}");
    let key_hex = sha256::hex(key_input.as_bytes());
    let Some(key) = key_hex.get(..32) else {
        return;
    };
    let file = store.join("hooks").join(format!("skills-{key}.json"));
    let temp = store
        .join("hooks")
        .join(format!("skills-{key}.json.{}.tmp", std::process::id()));
    for attempt in 0..2 {
        let Ok(before) = fs::read_to_string(&file) else {
            return;
        };
        let Ok(mut marker) = serde_json::from_str::<Value>(&before) else {
            return;
        };
        let Some(judges) = marker.get_mut("judges").and_then(Value::as_array_mut) else {
            return;
        };
        let orig_len = judges.len();
        judges.retain(|item| item.as_str() != Some(agent_id));
        if judges.len() == orig_len {
            return;
        }
        let body = marker.to_string();
        if fs::write(&temp, &body).is_err() {
            let _ = fs::remove_file(&temp);
            return;
        }
        if attempt == 0 && fs::read_to_string(&file).ok().as_deref() != Some(before.as_str()) {
            let _ = fs::remove_file(&temp);
            continue;
        }
        let _ = fs::rename(&temp, &file);
        let _ = fs::remove_file(&temp);
        return;
    }
}

pub fn stamp_subagent_idle(
    state_dir: &Path,
    session_id: &str,
    agent_id: &str,
    background_tasks: Option<&[Value]>,
) {
    let now_ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let idle = format!("idle - whole {now_ms}\n");
    let maybe_agent = format!("{agent_id}+maybe");
    let maybe_path = activity_file(state_dir, session_id, Some(&maybe_agent));
    let others: Vec<&Value> = background_tasks
        .unwrap_or(&[])
        .iter()
        .filter(|task| task.get("id").and_then(Value::as_str) != Some(agent_id))
        .collect();
    let keep_maybe = others
        .iter()
        .any(|task| task.get("type").and_then(Value::as_str) != Some("subagent"))
        || (!others.is_empty() && maybe_path.exists());
    if keep_maybe {
        write_stamp_file(&maybe_path, &idle);
    } else {
        let _ = fs::remove_file(&maybe_path);
    }
    let agent_path = activity_file(state_dir, session_id, Some(agent_id));
    write_stamp_file(&agent_path, &idle);
}

pub fn stamp_subagent_maybe(state_dir: &Path, session_id: &str, agent_id: &str) {
    let now_ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let maybe_agent = format!("{agent_id}+maybe");
    let maybe_path = activity_file(state_dir, session_id, Some(&maybe_agent));
    write_stamp_file(&maybe_path, &format!("idle - - {now_ms}\n"));
}

fn write_stamp_file(path: &Path, contents: &str) {
    if fs::write(path, contents).is_err()
        && let Some(parent) = path.parent()
        && fs::create_dir_all(parent).is_ok()
    {
        let _ = fs::write(path, contents);
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::indexing_slicing, clippy::unwrap_used)]

    use super::*;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../../test/fixtures/hook-prefilter.json")).unwrap()
    }

    #[test]
    fn given_the_shared_paths_below_the_state_dir_when_checked_then_the_stores_are_guarded() {
        let data = fixture();
        let cases = data["stateStores"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let rel = case["path"].as_str().unwrap();
            assert_eq!(
                Some(in_state_store(Path::new(rel))),
                case["expected"].as_bool(),
                "{rel}"
            );
        }
    }

    #[test]
    fn given_a_windows_or_linux_users_dirs_when_a_command_is_read_then_every_shared_case_matches() {
        let data = fixture();
        let cases = data["mayReach"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let dir = |key: &str| PathBuf::from(case["dirs"][key].as_str().unwrap());
            let dirs = HookDirs {
                state: dir("state"),
                config: dir("config"),
                configs: vec![dir("config")],
                home: dir("home"),
                state_canon: canon(&dir("state")),
                configs_canon: vec![canon(&dir("config"))],
            };
            let command = case["command"].as_str().unwrap();
            // A path without a drive is on this folder's one, in the command and in the dirs.
            let cwd = env::current_dir().unwrap();
            assert_eq!(
                Some(may_reach_shell(command, &cwd, &dirs)),
                case["expected"].as_bool(),
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn given_a_checkout_workit_works_in_when_find_deletes_there_then_it_may_reach_the_ledger() {
        let root = env::temp_dir().join(format!("workit-find-takes-{}", std::process::id()));
        fs::create_dir_all(root.join("app/.git/workit")).unwrap();
        fs::create_dir_all(root.join("elsewhere")).unwrap();
        // With a drive on Windows, as a person's folders are.
        let dir = |name: &str| root.join("jo").join(name);
        let dirs = HookDirs {
            state: dir("state"),
            config: dir("config"),
            configs: vec![dir("config")],
            home: dir(""),
            state_canon: canon(&dir("state")),
            configs_canon: vec![canon(&dir("config"))],
        };
        let app = root.join("app");
        let named = format!("find {} -type f -delete", app.display());
        let reads = [
            ("find -type f -delete", &app),
            ("find . -type f -delete", &app),
            (named.as_str(), &root.join("elsewhere")),
            ("find -type f -delete", &root.join("jo")),
            ("find -type f -delete", &root.join("elsewhere")),
            ("find . -type f", &app),
        ]
        .map(|(command, cwd)| may_reach_shell(command, cwd, &dirs));
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(reads, [true, true, true, true, false, false]);
    }

    #[test]
    fn given_json_escaped_windows_custom_state_dir_when_checked_then_mentions_guarded_dirs_matches()
    {
        let dirs = HookDirs {
            state: PathBuf::from(r"D:\a\_temp\workit-hook-run\state"),
            config: PathBuf::from(r"D:\a\_temp\workit-hook-run\config"),
            configs: vec![PathBuf::from(r"D:\a\_temp\workit-hook-run\config")],
            home: PathBuf::from(r"D:\a\_temp\workit-hook-run\home"),
            state_canon: PathBuf::from(r"\\?\d:\a\_temp\workit-hook-run\state"),
            configs_canon: vec![PathBuf::from(r"\\?\d:\a\_temp\workit-hook-run\config")],
        };
        let serialized =
            r#"{"command":"cd D:\\a\\_temp\\workit-hook-run\\state && echo x > verdicts/forged"}"#;
        assert!(mentions_guarded_dirs(serialized, &dirs));
    }

    #[test]
    fn given_git_workit_paths_when_checked_then_in_repo_ledger_guards_dir_and_children() {
        assert!(in_repo_ledger(Path::new("/repo/.git/workit")));
        assert!(in_repo_ledger(Path::new("/repo/.git/workit/ledger")));
        assert!(in_repo_ledger(Path::new("/repo/.git/workit/store.db-wal")));
        assert!(in_repo_ledger(Path::new(r"C:\repo\.git\workit")));
        assert!(!in_repo_ledger(Path::new("/repo/src/workit/index.ts")));
    }

    #[test]
    fn given_config_dir_with_and_without_youtrack_when_checked_then_has_youtrack_config_matches() {
        let base = env::temp_dir().join(format!("wk-yt-unit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let dirs = HookDirs {
            state: base.join("state"),
            config: base.clone(),
            configs: vec![base.clone()],
            home: base.join("home"),
            state_canon: base.join("state"),
            configs_canon: vec![base.clone()],
        };
        if env::var_os("WORKIT_YOUTRACK_CONFIG")
            .filter(|v| !v.is_empty())
            .is_none()
        {
            assert!(!has_youtrack_config(&dirs));
            fs::write(base.join("workspaces.json"), r#"{"repos":[]}"#).unwrap();
            assert!(!has_youtrack_config(&dirs));
            fs::write(
                base.join("workspaces.json"),
                r#"{"repos":[{"youtrack":"yt.example"}]}"#,
            )
            .unwrap();
            assert!(has_youtrack_config(&dirs));
            let _ = fs::remove_file(base.join("workspaces.json"));
            assert!(!has_youtrack_config(&dirs));
            fs::write(base.join("youtrack.json"), "{}").unwrap();
            assert!(has_youtrack_config(&dirs));
        }
        let _ = fs::remove_dir_all(&base);
    }
}
