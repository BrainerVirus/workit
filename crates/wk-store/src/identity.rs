//! Which repository a checkout is (docs/specs/store.md#identity). A
//! repository is a minted id; its folder, remote and name only point at it.

use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, params};
use wk_core::remote;

use crate::{Failure, Store};

/// Written into the git common dir, so it moves with the folder.
const POINTER: &str = "workit/clone-id";

/// What told the repository, in the order it is asked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    /// The clone's id in its git dir.
    CloneId,
    /// The folder, where the id is missing.
    Place,
    /// `origin`: a new clone of a known repository.
    Remote,
    /// Nothing: this checkout made a new repository.
    New,
}

/// A checkout's place in the store.
#[derive(Debug)]
pub struct Identity {
    pub repo: String,
    pub clone: String,
    pub by: By,
    /// The clone's id could not be written into the git dir (a sandbox, say).
    /// Its folder tells it until it is moved.
    pub pointer: io::Result<()>,
}

/// Finds the repository of `checkout`, or adds it with the workspace `scope`.
/// An existing repository keeps its scope.
///
/// # Errors
/// When `checkout` is in no git repository, or the store cannot be written.
pub fn resolve(store: &mut Store, checkout: &Path, scope: &str) -> Result<Identity, Failure> {
    let seen = Checkout::read(checkout)?;
    let (repo, clone, by) = store.write(|db| seen.find_or_add(db, scope))?;
    if by == By::New {
        // A hint for the person who links two repositories, never a reason to
        // merge them: forks and templates share it. Outside the transaction,
        // since git reads the whole history for it.
        let roots = seen.root_commits();
        store.write(|db| {
            for root in &roots {
                add_alias(db, &repo, "root_commit", root)?;
            }
            Ok(())
        })?;
    }
    let pointer = if seen.clone_id.as_ref() == Some(&clone) {
        Ok(())
    } else {
        write_pointer(&seen.common_dir, &clone)
    };
    Ok(Identity {
        repo,
        clone,
        by,
        pointer,
    })
}

/// What git and the folder say.
struct Checkout {
    /// Resolved: one spelling per folder.
    common_dir: PathBuf,
    /// The same, as the store keeps it.
    place: String,
    clone_id: Option<String>,
    remote: Option<String>,
}

impl Checkout {
    fn read(checkout: &Path) -> Result<Self, Failure> {
        let common_dir = git(
            checkout,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )?
        .map_err(|error| format!("{}: {error}", checkout.display()))?;
        let common_dir = Path::new(&common_dir).canonicalize()?;
        let place = common_dir
            .to_str()
            .ok_or_else(|| format!("{} is not Unicode", common_dir.display()))?
            .to_owned();
        Ok(Self {
            clone_id: read_pointer(&common_dir),
            remote: remote_of(checkout, true)?,
            place,
            common_dir,
        })
    }

    /// The repository, the clone, and what told them.
    fn find_or_add(&self, db: &Connection, scope: &str) -> rusqlite::Result<(String, String, By)> {
        let machine: String =
            db.query_row("SELECT value FROM meta WHERE key = 'machine'", [], |row| {
                row.get(0)
            })?;
        let mut clone = self.clone_id.clone();
        let mut found = None;
        if let Some(id) = &clone {
            let known: Option<(String, String, String)> = db
                .query_row(
                    "SELECT repo, machine, common_dir FROM clone WHERE id = ?1",
                    [id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()?;
            if let Some((repo, on, place)) = known {
                if on == machine && !self.is_copy_of(id, Path::new(&place)) {
                    found = Some((repo, By::CloneId));
                } else {
                    clone = None;
                }
            }
        }
        // An id the store does not know came with the folder: whatever clone
        // was at this place before is another one.
        if clone.is_none()
            && let Some((id, repo)) = self.at_this_place(db, &machine)?
        {
            clone = Some(id);
            found = Some((repo, By::Place));
        }
        if found.is_none()
            && let Some(remote) = &self.remote
        {
            found = db
                .query_row(
                    "SELECT repo FROM repo_alias WHERE kind = 'remote' AND value = ?1",
                    [remote],
                    |row| Ok((row.get(0)?, By::Remote)),
                )
                .optional()?;
        }
        let now = now_ms();
        let (repo, by) = match found {
            Some(found) => found,
            None => {
                let id = uuid_v7(db, now)?;
                db.execute(
                    "INSERT INTO repo (id, name, scope, created_at) VALUES (?1, ?2, ?3, ?4)",
                    params![id, self.name(), scope, now],
                )?;
                (id, By::New)
            }
        };
        let clone = match clone {
            Some(clone) => clone,
            None => uuid_v7(db, now)?,
        };
        db.execute(
            "UPDATE clone SET gone_at = ?1
             WHERE machine = ?2 AND common_dir = ?3 AND id <> ?4 AND gone_at IS NULL",
            params![now, machine, self.place, clone],
        )?;
        db.execute(
            "INSERT INTO clone (id, repo, machine, common_dir, seen_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (id) DO UPDATE
             SET common_dir = excluded.common_dir, seen_at = excluded.seen_at, gone_at = NULL",
            params![clone, repo, machine, self.place, now],
        )?;
        if let Some(remote) = &self.remote {
            add_alias(db, &repo, "remote", remote)?;
        }
        Ok((repo, clone, by))
    }

    /// Whether the clone `id`, last seen at `place`, still lives there while
    /// this folder has its id too. A moved one left nothing behind.
    fn is_copy_of(&self, id: &str, place: &Path) -> bool {
        !same_dir(&self.common_dir, place) && read_pointer(place).as_deref() == Some(id)
    }

    /// The clone last seen in this folder, unless its repository's remotes say
    /// that another repository has taken the folder.
    fn at_this_place(
        &self,
        db: &Connection,
        machine: &str,
    ) -> rusqlite::Result<Option<(String, String)>> {
        db.query_row(
            "SELECT id, repo FROM clone
             WHERE machine = ?1 AND common_dir = ?2 AND gone_at IS NULL AND (
               EXISTS (SELECT 1 FROM repo_alias
                       WHERE repo = clone.repo AND kind = 'remote' AND value = ?3)
               OR NOT EXISTS (SELECT 1 FROM repo_alias
                              WHERE repo = clone.repo AND kind = 'remote'))",
            params![machine, self.place, self.remote],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
    }

    /// For people: the remote's last part, else the folder's name.
    fn name(&self) -> String {
        if let Some((_, name)) = self.remote.as_ref().and_then(|at| at.rsplit_once('/')) {
            return name.to_owned();
        }
        let folder = match self.common_dir.file_name() {
            Some(name) if name == ".git" => self.common_dir.parent().and_then(Path::file_name),
            name => name,
        };
        let name = folder.unwrap_or(OsStr::new("repository")).to_string_lossy();
        name.strip_suffix(".git").unwrap_or(&name).to_owned()
    }

    /// The commits without a parent; none in an empty or a shallow clone,
    /// whose oldest commits are not the repository's.
    fn root_commits(&self) -> Vec<String> {
        if self.common_dir.join("shallow").exists() {
            return Vec::new();
        }
        match git(&self.common_dir, &["rev-list", "--max-parents=0", "HEAD"]) {
            Ok(Ok(commits)) => commits.lines().map(str::to_owned).collect(),
            _ => Vec::new(),
        }
    }
}

fn add_alias(db: &Connection, repo: &str, kind: &str, value: &str) -> rusqlite::Result<()> {
    // A remote that already names another repository stays with that one.
    db.execute(
        "INSERT OR IGNORE INTO repo_alias (repo, kind, value) VALUES (?1, ?2, ?3)",
        (repo, kind, value),
    )
    .map(drop)
}

/// The identity of `origin`. A clone of a checkout on this machine has that
/// one's; `hop` stops after one step.
fn remote_of(checkout: &Path, hop: bool) -> Result<Option<String>, Failure> {
    let Ok(address) = git(checkout, &["remote", "get-url", "origin"])? else {
        return Ok(None);
    };
    if hop && remote::may_be_local(&address) {
        let source = checkout.join(&address);
        if source.exists() {
            return remote_of(&source, false);
        }
    }
    Ok(remote::identity(&address))
}

/// What git prints; the inner error is git's own answer.
fn git(dir: &Path, args: &[&str]) -> Result<Result<String, String>, Failure> {
    let mut command = Command::new("git");
    command.arg("-C").arg(dir).args(args).env("LC_ALL", "C");
    // A git hook sets these for its own repository; `dir` decides here.
    for name in ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_PREFIX"] {
        command.env_remove(name);
    }
    let done = command
        .output()
        .map_err(|error| format!("git does not start: {error}"))?;
    Ok(if done.status.success() {
        let text = String::from_utf8(done.stdout)?;
        Ok(text.trim_end_matches(['\n', '\r']).to_owned())
    } else {
        Err(String::from_utf8_lossy(&done.stderr).trim().to_owned())
    })
}

/// The id in a git common dir; `None` when there is none or it is no id.
fn read_pointer(common_dir: &Path) -> Option<String> {
    let text = fs::read_to_string(common_dir.join(POINTER)).ok()?;
    let id = text.trim();
    let is_id = id.len() == 36
        && id
            .bytes()
            .all(|byte| byte == b'-' || byte.is_ascii_hexdigit());
    is_id.then(|| id.to_owned())
}

/// Replaces the pointer in one step, so no reader sees half an id.
fn write_pointer(common_dir: &Path, id: &str) -> io::Result<()> {
    let pointer = common_dir.join(POINTER);
    let new = pointer.with_extension(format!("{}.new", std::process::id()));
    if let Some(dir) = pointer.parent() {
        fs::create_dir_all(dir)?;
    }
    let written = fs::write(&new, format!("{id}\n")).and_then(|()| fs::rename(&new, &pointer));
    if written.is_err() {
        let _ = fs::remove_file(&new);
    }
    written
}

/// Whether two paths are one folder, also through a bind mount.
fn same_dir(one: &Path, other: &Path) -> bool {
    if one == other {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let id = |dir: &Path| fs::metadata(dir).map(|found| (found.dev(), found.ino()));
        matches!((id(one), id(other)), (Ok(one), Ok(other)) if one == other)
    }
    #[cfg(not(unix))]
    {
        other.canonicalize().is_ok_and(|other| one == other)
    }
}

fn now_ms() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |since| {
        i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
    })
}

/// A UUIDv7 (RFC 9562): the time, then SQLite's random bytes.
fn uuid_v7(db: &Connection, now: i64) -> rusqlite::Result<String> {
    db.query_row(
        "SELECT printf('%s-%s-7%s-%s%s-%s',
                       substr(t, 1, 8), substr(t, 9, 4), substr(r, 1, 3),
                       substr('89ab', 1 + abs(random() % 4), 1), substr(r, 4, 3), substr(r, 7, 12))
         FROM (SELECT printf('%012x', ?1) AS t, lower(hex(randomblob(9))) AS r)",
        [now],
        |row| row.get(0),
    )
}
