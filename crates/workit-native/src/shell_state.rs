//! What a shell command that is known in full meets on this disk (#1254).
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
use wk_core::hook::shell_read::{Doubt, Setting, read_shell};
use wk_core::sha256;

use crate::hook_state::{
    HookDirs, canon, file_reaches, fold_case, read_json, real_path, session_safe, within,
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
}

pub struct Caller<'a> {
    pub session: &'a str,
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
    heavy: &[&str],
) -> Result<(), Doubt> {
    // A skill read by its file is recorded.
    if command.contains("SKILL.md") {
        return Err("skill_read");
    }
    let enter = |from: &str, to: &str| {
        let elsewhere = env::var_os("CDPATH").is_some() && !to.starts_with(['/', '.']);
        let dir = placed(Path::new(from), to).filter(|dir| dir.is_dir() && !elsewhere)?;
        dir.to_str().map(str::to_owned)
    };
    let setting = Setting {
        cwd: cwd.to_str().ok_or("doubt_directory")?,
        home: dirs.home.to_str().ok_or("doubt_directory")?,
        heavy,
        enter: &enter,
    };
    let mut files = Vec::new();
    for write in read_shell(command, &setting)? {
        let dir = write.dir.as_deref().unwrap_or("/");
        let file = placed(Path::new(dir), &write.file).ok_or("doubt_climbs")?;
        // A link is written through, and removed itself.
        let real = real_path(&file);
        if let (Some(parent), Some(name)) = (file.parent(), file.file_name()) {
            let link = real_path(parent).join(name);
            if link != real {
                files.push(link);
            }
        }
        files.push(real);
    }
    for file in &files {
        guarded(file, dirs)?;
        match caller.role {
            Role::Implementer => implementer(file, cwd, dirs, caller)?,
            Role::Judge => judged(file, cwd, caller)?,
            Role::Free => {}
        }
        if caller.role != Role::Judge {
            live(file, dirs, caller)?;
        }
    }
    Ok(())
}

/// `to` as the system opens it from `from`; `None` after a `..` whose step before may be a
/// link: the shell and the system climb from it to different places.
fn placed(from: &Path, to: &str) -> Option<PathBuf> {
    let mut at = from.to_path_buf();
    for step in Path::new(to).components() {
        match step {
            Component::Normal(name) => at.push(name),
            Component::RootDir => at = PathBuf::from("/"),
            Component::CurDir => {}
            Component::ParentDir if fs::canonicalize(&at).ok()? == at => {
                at.pop();
            }
            Component::ParentDir | Component::Prefix(_) => return None,
        }
    }
    Some(at)
}

/// Nothing that only Workit or the user writes is at, in or above `file`. In the state
/// dir only what is in a worktree or a scratch folder is known to be neither.
fn guarded(file: &Path, dirs: &HookDirs) -> Result<(), Doubt> {
    let real = fold_case(file.to_path_buf());
    if in_work_folder(&real) {
        return Ok(());
    }
    let own = |below: &Path| {
        let mut steps = below.components().map(Component::as_os_str);
        steps
            .next()
            .is_some_and(|kind| kind == "worktrees" || kind == "scratch")
            && steps.next().is_some()
    };
    let in_state = match real.strip_prefix(&dirs.state_canon) {
        Ok(below) => !own(below),
        Err(_) => within(&real, &dirs.state_canon),
    };
    let above_config = dirs
        .configs_canon
        .iter()
        .any(|config| within(&real, config));
    let in_git = real.components().any(|part| part.as_os_str() == ".git");
    if in_state || above_config || in_git || real.join(".git").exists() {
        return Err("write_reach");
    }
    // The config itself, and a git dir by another name.
    if file_reaches(&real.to_string_lossy(), Path::new("/"), dirs) {
        return Err("write_reach");
    }
    Ok(())
}

/// `<checkout>/.git/workit/{notes,handoffs,plans,retros}/…`: files the sessions write by hand.
fn in_work_folder(real: &Path) -> bool {
    let steps: Vec<_> = real.components().map(Component::as_os_str).collect();
    let at = steps.iter().position(|step| *step == ".git");
    at.and_then(|at| steps.get(at + 1..)).is_some_and(|below| {
        below.len() > 2
            && below.first().is_some_and(|step| *step == "workit")
            && below.get(1).is_some_and(|step| {
                ["notes", "handoffs", "plans", "retros"]
                    .iter()
                    .any(|kind| step == kind)
            })
    })
}

// --- confinement --------------------------------------------------------------

/// Written by `workit fanout worktree create` into git's admin dir for the worktree.
const FANOUT_TOKEN_FILE: &str = "workit-fanout-token";
const SCRATCH: &str = ".workit-scratch";

/// A change in a checkout is in the worktree the agent is bound to already.
fn implementer(file: &Path, cwd: &Path, dirs: &HookDirs, caller: &Caller<'_>) -> Result<(), Doubt> {
    // The host's own isolation has its own rule.
    if canon(cwd).to_string_lossy().contains("/.claude/worktrees/") {
        return Err("confined_host");
    }
    if checkout_root(file).is_none() {
        return Ok(());
    }
    let agent = caller.agent.unwrap_or("");
    let digest = sha256::hex(format!("{}\0{agent}", caller.session).as_bytes());
    let binding = dirs
        .state
        .join("worktree-bind")
        .join(format!("{}.json", digest.get(..32).unwrap_or(&digest)));
    let bound = read_json(&binding)
        .and_then(|value| value.get("worktree")?.as_str().map(PathBuf::from))
        .filter(|root| {
            checkout_root(&real_path(root)).as_deref() == Some(root) && made_by_fanout(root)
        });
    if bound.is_some_and(|root| within(&root, file)) {
        Ok(())
    } else {
        Err("confined")
    }
}

/// A file is in the scratch dir of the judged repository, or in the session's own temp dir.
fn judged(file: &Path, cwd: &Path, caller: &Caller<'_>) -> Result<(), Doubt> {
    let repository = checkout_root(&real_path(cwd)).and_then(|root| common_dir(&root));
    if in_scratch(file, repository.as_deref()) || in_session_temp(file, caller) {
        Ok(())
    } else {
        Err("confined")
    }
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
        && steps.nth(1) == Some(caller.session)
}

/// The nearest directory at or above `real` with a `.git`; a link at its end stays one.
fn checkout_root(real: &Path) -> Option<PathBuf> {
    real.ancestors()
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

/// A change outside every checkout, or in one this session marked as its own a moment
/// ago, needs no note and no new marker.
fn live(file: &Path, dirs: &HookDirs, caller: &Caller<'_>) -> Result<(), Doubt> {
    let session = caller.agent.unwrap_or(caller.session);
    if DISCOVERY_ENV
        .iter()
        .any(|name| env::var_os(name).is_some_and(|value| !value.is_empty()))
    {
        return Err("doubt_git_env");
    }
    let Some(top) = checkout_root(file).filter(|_| !in_work_folder(file)) else {
        return Ok(());
    };
    if within(&top.join(SCRATCH), file) {
        return Ok(());
    }
    let digest = sha256::hex(top.to_str().ok_or("doubt_directory")?.as_bytes());
    let marker = dirs
        .state
        .join("live-sessions")
        .join(format!("{}.json", digest.get(..32).unwrap_or(&digest)));
    let marker = read_json(&marker).ok_or("live_claim")?;
    let leads: Vec<String> = [session, caller.session]
        .into_iter()
        .map(|id| lead_of(&session_safe(id.trim())))
        .collect();
    if is_fresh(&marker, &session_safe(session), &leads) {
        Ok(())
    } else {
        Err("live_claim")
    }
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
