//! What a shell command that was read whole meets on this disk (#1254).
//!
//! The guarded paths (`hooks/write-gate.ts` `registryTarget`), the confinement of
//! an implementer to its worktree and of a judge to its scratch dir
//! (`hooks/worktree-confine.ts`), and the live-session marker
//! (`core/live-session.ts`). Everything is read and nothing is written: where the
//! TypeScript judge would write (a first binding, a marker to refresh) or has
//! something to say, and where a file is odd, the call is left to it.

use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;
use wk_core::hook::raw_git::DirState;
use wk_core::hook::shell_judge::{GitChanges, judge_reading};
use wk_core::hook::shell_read::{Doubt, Reading, climbs, read_shell};
use wk_core::sha256;

use crate::hook_state::{
    HookDirs, canon, file_reaches, read_json, real_path, resolve_lexical, session_safe, within,
};

/// A marker of one's own is written again after this long.
const HEARTBEAT_MS: i64 = 30_000;
/// Environment that changes how git finds a repository.
const DISCOVERY_ENV: &[&str] = &[
    "GIT_DIR",
    "GIT_COMMON_DIR",
    "GIT_WORK_TREE",
    "GIT_CEILING_DIRECTORIES",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];

/// What the hooks hold an agent to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    /// The lead, or an agent with no Workit role.
    Free,
    Implementer,
    /// A verifier or a reviewer.
    Judge,
    /// The host does not say which: held to what every role may do.
    Untold,
}

pub struct Caller<'a> {
    pub session: Option<&'a str>,
    pub agent: Option<&'a str>,
    pub role: Role,
}

/// Whether nothing in Workit has anything to say about `command`.
///
/// # Errors
/// The doubt, or the rule that may refuse it: the TypeScript judge answers.
pub fn answer_shell(
    command: &str,
    cwd: &Path,
    dirs: &HookDirs,
    caller: &Caller<'_>,
    patterns: &[&str],
) -> Result<(), Doubt> {
    // A skill read by its file is recorded.
    if command.contains("SKILL.md") {
        return Err("skill_read");
    }
    let home = dirs.home.to_str().ok_or("doubt_home")?;
    let reading = read_shell(command, home)?;
    let changes = judge_reading(&reading, patterns)?;
    let targets = targets_of(&reading, &changes, cwd)?;
    guarded(&reading, cwd, dirs)?;
    if caller.role != Role::Free && caller.agent.is_some() {
        confined(command, &reading, &changes, &targets, cwd, dirs, caller)?;
    }
    if caller.role != Role::Judge {
        for target in targets.iter().filter(|target| !target.confined_only) {
            live(&target.path, dirs, caller)?;
        }
    }
    Ok(())
}

struct Target {
    path: PathBuf,
    /// It stands for the directory a git call or an unnamed edit changes.
    whole_dir: bool,
    confined_only: bool,
}

/// Every place the command changes, or a doubt when one is not known.
fn targets_of(reading: &Reading, changes: &GitChanges, cwd: &Path) -> Result<Vec<Target>, Doubt> {
    let place = |dir: &DirState| match dir {
        DirState::Unknown => Err("doubt_directory"),
        DirState::Current => Ok(cwd.to_path_buf()),
        DirState::Known(dir) if climbs(dir) => Err("doubt_directory"),
        DirState::Known(dir) => Ok(resolve_lexical(&cwd.join(dir))),
    };
    let mut targets = Vec::new();
    for write in &reading.writes {
        let (path, whole_dir) = match &write.file {
            Some(file) if file.starts_with('/') => (PathBuf::from(file), false),
            Some(file) => (place(&write.dir)?.join(file), false),
            None => (place(&write.dir)?, true),
        };
        targets.push(Target {
            path,
            whole_dir,
            confined_only: write.confined_only,
        });
    }
    for dir in &changes.dirs {
        targets.push(Target {
            path: place(dir)?,
            whole_dir: true,
            confined_only: false,
        });
    }
    Ok(targets)
}

/// No file is one that only Workit or the user writes, wherever the command may stand.
fn guarded(reading: &Reading, cwd: &Path, dirs: &HookDirs) -> Result<(), Doubt> {
    let mut stands = vec![cwd.to_path_buf()];
    for dir in &reading.dirs {
        if dir.is_empty() {
            continue;
        }
        let more: Vec<PathBuf> = stands.iter().map(|from| from.join(dir)).collect();
        for place in more {
            if !stands.contains(&place) {
                stands.push(place);
            }
        }
        if stands.len() > 64 {
            return Err("doubt_moves");
        }
    }
    let files = reading
        .writes
        .iter()
        .filter_map(|write| write.file.as_deref());
    for file in files {
        if climbs(file) {
            return Err("doubt_climbs");
        }
        // A pattern may match a guarded name: only its directory is read, and it must be far from one.
        let (file, pattern) = match file.find(['*', '?', '[']) {
            None => (file, false),
            Some(at) => {
                let fixed = file.get(..at).unwrap_or("");
                let (dir, name) = match fixed.rfind('/') {
                    None => (".", fixed),
                    Some(end) => fixed.split_at(end + 1),
                };
                if name.starts_with('.') {
                    return Err("doubt_pattern");
                }
                (dir, true)
            }
        };
        let from: &[PathBuf] = if file.starts_with('/') {
            stands.get(..1).unwrap_or(&[])
        } else {
            &stands
        };
        for place in from {
            if pattern && near_guarded(&place.join(file), dirs) {
                return Err("doubt_pattern");
            }
            if file_reaches(file, place, dirs) {
                return Err("write_reach");
            }
        }
    }
    Ok(())
}

/// Whether `dir` holds, or is in, a guarded dir or a git dir.
fn near_guarded(dir: &Path, dirs: &HookDirs) -> bool {
    let real = canon(dir);
    dirs.configs_canon
        .iter()
        .chain([&dirs.state_canon])
        .any(|guarded| within(&real, guarded) || real == *guarded)
        || real.components().any(|part| part.as_os_str() == ".git")
        || ["folders", "issued"]
            .iter()
            .any(|name| within(&dirs.state_canon.join(name), &real))
}

// --- confinement --------------------------------------------------------------

/// Written by `workit fanout worktree create` into git's admin dir for the worktree.
const FANOUT_TOKEN_FILE: &str = "workit-fanout-token";
const SCRATCH: &str = ".workit-scratch";

fn confined(
    command: &str,
    reading: &Reading,
    changes: &GitChanges,
    targets: &[Target],
    cwd: &Path,
    dirs: &HookDirs,
    caller: &Caller<'_>,
) -> Result<(), Doubt> {
    if changes.lead_owned {
        return Err("confined_lead_owned");
    }
    if let Some(doubt) = reading.confined_doubt {
        return Err(doubt);
    }
    let judge = caller.role != Role::Implementer;
    // An unquoted heredoc runs the commands in its body.
    if judge && command.contains("<<") && (command.contains("$(") || command.contains('`')) {
        return Err("confined_heredoc");
    }
    if targets.is_empty() {
        return Ok(());
    }
    match caller.role {
        Role::Implementer => implementer(targets, cwd, dirs, caller),
        Role::Judge => judged(targets, cwd, caller),
        Role::Free | Role::Untold => Err("confined"),
    }
}

/// Every change in a checkout is in the worktree the agent is bound to already.
fn implementer(
    targets: &[Target],
    cwd: &Path,
    dirs: &HookDirs,
    caller: &Caller<'_>,
) -> Result<(), Doubt> {
    // The host's own isolation has its own rule.
    if canon(cwd).to_string_lossy().contains("/.claude/worktrees/") {
        return Err("confined_host");
    }
    let bindings = canon(&dirs.state.join("worktree-bind"));
    let session = caller.session.unwrap_or("");
    let agent = caller.agent.unwrap_or("");
    let digest = sha256::hex(format!("{session}\0{agent}").as_bytes());
    let file = bindings.join(format!("{}.json", digest.get(..32).unwrap_or(&digest)));
    let bound = read_json(&file)
        .and_then(|value| value.get("worktree")?.as_str().map(PathBuf::from))
        .filter(|root| {
            checkout_root(root).as_deref() == Some(root.as_path()) && made_by_fanout(root)
        });
    for target in targets {
        let real = real_path(&target.path);
        if within(&bindings, &canon(&target.path)) {
            return Err("confined");
        }
        if checkout_root(&real).is_some() && !bound.as_ref().is_some_and(|root| within(root, &real))
        {
            return Err("confined");
        }
    }
    Ok(())
}

/// Every file is in the scratch dir of the judged repository, or in the session's own temp dir.
fn judged(targets: &[Target], cwd: &Path, caller: &Caller<'_>) -> Result<(), Doubt> {
    let repository = checkout_root(cwd).and_then(|root| common_dir(&root));
    for target in targets {
        let real = real_path(&target.path);
        let in_git = canon(&target.path)
            .components()
            .any(|part| part.as_os_str() == ".git");
        if target.whole_dir
            || in_git
            || !(in_scratch(&real, repository.as_deref()) || in_session_temp(&real, caller))
        {
            return Err("confined");
        }
    }
    Ok(())
}

fn in_scratch(real: &Path, repository: Option<&Path>) -> bool {
    real.ancestors()
        .filter(|dir| dir.file_name().is_some_and(|name| name == SCRATCH))
        .filter_map(Path::parent)
        .any(|root| {
            checkout_root(root).as_deref() == Some(root)
                && (repository.is_none()
                    || made_by_fanout(root)
                    || common_dir(root).as_deref() == repository)
        })
}

/// Claude Code's session scratchpad: `/tmp/claude-<uid>/<project>/<session>/`.
fn in_session_temp(real: &Path, caller: &Caller<'_>) -> bool {
    let Ok(below) = real.strip_prefix(real_path(Path::new("/tmp"))) else {
        return false;
    };
    let mut steps = below.components().filter_map(|part| match part {
        Component::Normal(name) => name.to_str(),
        _ => None,
    });
    let host = steps.next().and_then(|name| name.strip_prefix("claude-"));
    host.is_some_and(|uid| !uid.is_empty() && uid.bytes().all(|b| b.is_ascii_digit()))
        && caller.session.is_some()
        && steps.nth(1) == caller.session
}

/// The nearest directory at or above `file` with a `.git`.
fn checkout_root(file: &Path) -> Option<PathBuf> {
    real_path(file)
        .ancestors()
        .find(|dir| dir.join(".git").exists())
        .map(Path::to_path_buf)
}

/// The checkout's own git dir: its `.git`, or the one its `.git` file names.
fn git_dir(root: &Path) -> Option<PathBuf> {
    let dot_git = root.join(".git");
    if dot_git.is_dir() {
        return Some(real_path(&dot_git));
    }
    let text = fs::read_to_string(&dot_git).ok()?;
    let named = text.lines().find_map(|line| line.strip_prefix("gitdir:"))?;
    let named = named.trim();
    (!named.is_empty()).then(|| real_path(&root.join(named)))
}

fn common_dir(root: &Path) -> Option<PathBuf> {
    let git = git_dir(root)?;
    Some(match fs::read_to_string(git.join("commondir")) {
        Ok(shared) => real_path(&git.join(shared.trim())),
        Err(_) => git,
    })
}

fn made_by_fanout(root: &Path) -> bool {
    root.join(".git").is_file()
        && git_dir(root).is_some_and(|git| git.join(FANOUT_TOKEN_FILE).exists())
}

// --- the live-session marker ----------------------------------------------------

/// A change outside every checkout, in Workit's own work folders, or in a checkout this
/// session marked as its own a moment ago needs no note and no new marker.
fn live(target: &Path, dirs: &HookDirs, caller: &Caller<'_>) -> Result<(), Doubt> {
    let Some(session) = [caller.agent, caller.session]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|id| !id.is_empty())
    else {
        return Ok(());
    };
    if DISCOVERY_ENV
        .iter()
        .any(|name| env::var_os(name).is_some_and(|value| !value.is_empty()))
    {
        return Err("doubt_git_env");
    }
    let real = real_path(target);
    if in_work_folder(&real) {
        return Ok(());
    }
    // Inside a `.git` dir: the checkout it belongs to.
    let outer = real
        .ancestors()
        .filter(|dir| dir.file_name().is_some_and(|name| name == ".git"))
        .last()
        .and_then(Path::parent)
        .unwrap_or(&real);
    let Some(top) = checkout_root(outer) else {
        return Ok(());
    };
    if within(&top.join(SCRATCH), &real) {
        return Ok(());
    }
    let digest = sha256::hex(top.to_str().ok_or("doubt_directory")?.as_bytes());
    let file = dirs
        .state
        .join("live-sessions")
        .join(format!("{}.json", digest.get(..32).unwrap_or(&digest)));
    let marker = read_json(&file).ok_or("live_claim")?;
    let leads: Vec<String> = [Some(session), caller.session]
        .into_iter()
        .flatten()
        .map(|id| lead_of(&session_safe(id.trim())))
        .collect();
    if is_fresh(&marker, &session_safe(session), &leads) {
        Ok(())
    } else {
        Err("live_claim")
    }
}

/// `<git common dir>/workit/{notes,handoffs,plans,retros}`: never another session's working tree.
fn in_work_folder(real: &Path) -> bool {
    real.ancestors().any(|dir| {
        dir.file_name().is_some_and(|name| {
            ["notes", "handoffs", "plans", "retros"]
                .iter()
                .any(|kind| name == *kind)
        }) && dir.parent().is_some_and(|store| {
            store.file_name().is_some_and(|name| name == "workit")
                && store
                    .parent()
                    .and_then(Path::file_name)
                    .is_some_and(|name| name == ".git")
        })
    })
}

/// A session's lead: the part before `:`, minus a fanout `-w-<slice>` tail.
fn lead_of(session: &str) -> String {
    let head = session.split(':').next().unwrap_or(session);
    let lead = head.split("-w-").next().unwrap_or(head);
    if lead.is_empty() { session } else { lead }.to_owned()
}

/// Whether `marker` is this session's own, still running and younger than its heartbeat.
fn is_fresh(marker: &Value, session: &str, leads: &[String]) -> bool {
    let text = |key: &str| marker.get(key).and_then(Value::as_str);
    if marker.get("version").and_then(Value::as_u64) != Some(1)
        || marker.get("endedAt").is_some()
        || text("host").is_none()
    {
        return false;
    }
    let Some(owner) = text("session") else {
        return false;
    };
    let listed = marker.get("leads").and_then(Value::as_array);
    let own = owner == session
        || leads.iter().any(|lead| {
            lead == owner
                || listed.is_some_and(|all| all.iter().any(|item| item.as_str() == Some(lead)))
        });
    let Some(beat) = text("heartbeatAt").and_then(utc_ms) else {
        return false;
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|age| i64::try_from(age.as_millis()).ok());
    own && now.is_some_and(|now| (0..HEARTBEAT_MS).contains(&(now - beat)))
}

/// `2026-12-30T21:05:59.123Z`, as `Date.toISOString` writes it, in epoch milliseconds.
fn utc_ms(text: &str) -> Option<i64> {
    let digits = text.strip_suffix('Z')?;
    let (date, time) = digits.split_once('T')?;
    let number = |part: Option<&str>| part?.parse::<i64>().ok();
    let mut date = date.split('-');
    let (year, month, day) = (
        number(date.next())?,
        number(date.next())?,
        number(date.next())?,
    );
    let (clock, millis) = time.split_once('.')?;
    let mut clock = clock.split(':');
    let (hour, minute, second) = (
        number(clock.next())?,
        number(clock.next())?,
        number(clock.next())?,
    );
    // Days since 1970-01-01 of a civil date (years start in March).
    let (year, month) = if month > 2 {
        (year, month - 3)
    } else {
        (year - 1, month + 9)
    };
    let days =
        365 * year + year / 4 - year / 100 + year / 400 + (153 * month + 2) / 5 + day - 1 - 719_468;
    (millis.len() == 3).then_some(())?;
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + number(Some(millis))?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn given_an_iso_date_when_read_then_it_is_the_epoch_time() {
        assert_eq!(utc_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(utc_ms("2024-02-29T12:00:00.250Z"), Some(1_709_208_000_250));
        assert_eq!(utc_ms("2024-02-29 12:00"), None);
    }

    #[test]
    fn given_a_marker_when_it_is_old_ended_or_another_s_then_it_is_not_fresh() {
        let marker = |session: &str, at: &str| json!({"version": 1, "session": session, "leads": [], "host": "claude_code", "heartbeatAt": at});
        let leads = ["lead".to_owned()];
        assert!(!is_fresh(
            &marker("lead", "2024-02-29T12:00:00.250Z"),
            "lead",
            &leads
        ));
        assert!(!is_fresh(
            &marker("other", "2024-02-29T12:00:00.250Z"),
            "lead",
            &leads
        ));
        assert_eq!(lead_of("lead-w-slice:agent"), "lead");
    }
}
