//! Which repository a checkout is (docs/specs/store.md#identity). A
//! repository is a minted id; its folder, remote and name only point at it.
//! In doubt two repositories stay two: they can be joined later, while a mix
//! of work and personal history cannot be taken apart.

use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, params};
use wk_core::remote::{self, Address};

use crate::{Failure, Store, folder};

/// Written into the git common dir, so it moves with the folder.
const POINTER: &str = "workit/clone-id";

/// What told the repository.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    /// The clone's id in its git dir.
    CloneId,
    /// The git dir is the one the store knows, though its id is missing.
    Folder,
    /// `origin`, and the clone is new to that repository.
    Remote,
    /// Nothing: this checkout made a new repository.
    New,
}

/// A checkout's place in the store.
#[derive(Debug)]
pub struct Identity {
    pub repo: String,
    pub clone: String,
    pub common_dir: PathBuf,
    pub by: By,
    /// The clone's id could not be written into the git dir (a sandbox, say).
    /// The directory itself tells it, until it is copied or restored.
    pub pointer: io::Result<()>,
}

/// Finds the repository id of `checkout` in `db` without creating rows or
/// writing `clone-id` pointers. Returns `Ok(None)` when `checkout` is a valid
/// git repository that has not been imported into the store yet.
///
/// # Errors
/// Fails when `checkout` is not inside a git repository or SQLite returns an
/// error.
pub fn resolve_readonly(db: &Connection, checkout: &Path) -> Result<Option<String>, Failure> {
    let mut seen = Checkout::read(checkout)?;
    if seen.origin_is_unknown(db)? {
        seen.roots = seen.root_commits();
    }
    let machine: String =
        db.query_row("SELECT value FROM meta WHERE key = 'machine'", [], |row| {
            row.get(0)
        })?;
    let named: Option<String> = match &seen.origin {
        Some(origin) => db
            .query_row(
                "SELECT repo FROM repo_alias WHERE kind = 'remote' AND value = ?1",
                [origin],
                |row| row.get(0),
            )
            .optional()?,
        None => None,
    };
    if let Some(repo) = named {
        return Ok(Some(repo));
    }
    let known = match &seen.clone_id {
        None => seen.known_folder(db, &machine)?,
        Some(id) => match seen.known_clone(db, &machine, id)? {
            Pointer::Unknown => None,
            Pointer::Known(known) => Some(known),
            Pointer::Copied => seen.known_folder(db, &machine)?,
        },
    };
    if let Some(known) = known
        && seen.is_still(db, &known.repo, None)?
    {
        return Ok(Some(known.repo));
    }
    let by_place: Option<String> = db
        .query_row(
            "SELECT repo FROM clone
             WHERE machine = ?1 AND common_dir = ?2 AND gone_at IS NULL
             ORDER BY seen_at DESC LIMIT 1",
            params![machine, seen.place],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(repo) = by_place
        && seen.is_still(db, &repo, None)?
    {
        return Ok(Some(repo));
    }
    Ok(None)
}

/// Finds the repository of `checkout`, or adds it with the workspace `scope`.
/// An existing repository keeps its scope.
///
/// # Errors
/// When `checkout` is in no git repository, or the store cannot be written.
pub fn resolve(store: &mut Store, checkout: &Path, scope: &str) -> Result<Identity, Failure> {
    let mut seen = Checkout::read(checkout)?;
    // git reads the whole history for the root commits, so that is outside
    // every transaction, and only where they are needed.
    if seen.origin_is_unknown(store.connection())? {
        seen.roots = seen.root_commits();
    }
    let (repo, clone, by) = store.write(|db| seen.find_or_add(db, scope))?;
    if !has_roots(store.connection(), &repo)? {
        if seen.roots.is_empty() {
            seen.roots = seen.root_commits();
        }
        store.write(|db| {
            for root in &seen.roots {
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
        common_dir: seen.common_dir,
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
    /// Which directory it is, whatever its path.
    folder: Option<String>,
    clone_id: Option<String>,
    /// The identity of `origin`.
    origin: Option<String>,
    /// The identities of all remotes.
    remotes: Vec<String>,
    /// The root commits of HEAD, once they are needed.
    roots: Vec<String>,
}

/// A clone the store has, and what told that this is it.
struct Known {
    clone: String,
    repo: String,
    by: By,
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
        let mut origin = None;
        let mut remotes = Vec::new();
        for (name, address) in remotes_of(checkout)? {
            let Some(identity) = identity_of(checkout, &address)? else {
                continue;
            };
            if name == "origin" && origin.is_none() {
                origin = Some(identity.clone());
            }
            remotes.push(identity);
        }
        Ok(Self {
            folder: folder::proof(&common_dir),
            clone_id: read_pointer(&common_dir),
            origin,
            remotes,
            roots: Vec::new(),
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
        let now = now_ms();
        // An id the store does not know came with the folder and stays.
        let (known, own_id) = match &self.clone_id {
            None => (self.known_folder(db, &machine)?, None),
            Some(id) => match self.known_clone(db, &machine, id)? {
                Pointer::Unknown => (None, Some(id.clone())),
                Pointer::Known(known) => (Some(known), None),
                Pointer::Copied => (self.known_folder(db, &machine)?, None),
            },
        };
        let named: Option<String> = db
            .query_row(
                "SELECT repo FROM repo_alias WHERE kind = 'remote' AND value = ?1",
                [&self.origin],
                |row| row.get(0),
            )
            .optional()?;
        // A repository that `origin` names wins over what the folder was.
        let known = match known {
            Some(known) if self.is_still(db, &known.repo, named.as_ref())? => Some(known),
            _ => None,
        };
        let (repo, clone, by) = match (known, named) {
            (Some(known), _) => (known.repo, known.clone, known.by),
            (None, named) => {
                // Not the old clone's id: that one's rows are of another
                // repository.
                let clone = match own_id {
                    Some(id) => id,
                    None => uuid_v7(db, now)?,
                };
                match named {
                    Some(repo) => (repo, clone, By::Remote),
                    None => (self.add_repo(db, scope, now)?, clone, By::New),
                }
            }
        };
        db.execute(
            "UPDATE clone SET gone_at = ?1
             WHERE machine = ?2 AND common_dir = ?3 AND id <> ?4 AND gone_at IS NULL",
            params![now, machine, self.place, clone],
        )?;
        db.execute(
            "INSERT INTO clone (id, repo, machine, common_dir, folder, seen_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (id) DO UPDATE
             SET common_dir = excluded.common_dir, folder = excluded.folder,
                 seen_at = excluded.seen_at, gone_at = NULL",
            params![clone, repo, machine, self.place, self.folder, now],
        )?;
        if let Some(origin) = &self.origin {
            add_alias(db, &repo, "remote", origin)?;
        }
        Ok((repo, clone, by))
    }

    fn add_repo(&self, db: &Connection, scope: &str, now: i64) -> rusqlite::Result<String> {
        let id = uuid_v7(db, now)?;
        db.execute(
            "INSERT INTO repo (id, name, scope, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![id, self.name(), scope, now],
        )?;
        Ok(id)
    }

    /// What the store knows of the clone id in the git dir.
    fn known_clone(&self, db: &Connection, machine: &str, id: &str) -> rusqlite::Result<Pointer> {
        let row: Option<(String, String, String)> = db
            .query_row(
                "SELECT repo, machine, common_dir FROM clone WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        Ok(match row {
            None => Pointer::Unknown,
            Some((repo, on, place)) if on == machine && !self.is_copy_of(id, Path::new(&place)) => {
                Pointer::Known(Known {
                    clone: id.to_owned(),
                    repo,
                    by: By::CloneId,
                })
            }
            Some(_) => Pointer::Copied,
        })
    }

    /// Whether the clone `id`, last seen at `place`, still lives there while
    /// this folder has its id too. A moved one left nothing behind.
    fn is_copy_of(&self, id: &str, place: &Path) -> bool {
        self.common_dir != place
            && read_pointer(place).as_deref() == Some(id)
            && !folder::same(&self.common_dir, place)
    }

    /// The clone whose git dir is this very directory. Its path proves
    /// nothing: another repository may have been made there since.
    fn known_folder(&self, db: &Connection, machine: &str) -> rusqlite::Result<Option<Known>> {
        db.query_row(
            "SELECT id, repo FROM clone
             WHERE machine = ?1 AND folder = ?2 AND gone_at IS NULL",
            params![machine, self.folder],
            |row| {
                Ok(Known {
                    clone: row.get(0)?,
                    repo: row.get(1)?,
                    by: By::Folder,
                })
            },
        )
        .optional()
    }

    /// Whether the clone is still one of `repo`, after a look at its remotes;
    /// `named` is the repository that has the address of `origin`.
    fn is_still(
        &self,
        db: &Connection,
        repo: &str,
        named: Option<&String>,
    ) -> rusqlite::Result<bool> {
        if let Some(named) = named {
            return Ok(named == repo);
        }
        if self.origin.is_none() {
            return Ok(true);
        }
        // A new address. With the old one under another remote this is a fork
        // (`gh repo fork` calls it `upstream`). Else the forge renamed it, if
        // the history is still the repository's.
        for remote in &self.remotes {
            if has_alias(db, repo, "remote", remote)? {
                return Ok(false);
            }
        }
        for root in &self.roots {
            if has_alias(db, repo, "root_commit", root)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn origin_is_unknown(&self, db: &Connection) -> rusqlite::Result<bool> {
        let Some(origin) = &self.origin else {
            return Ok(false);
        };
        db.query_row(
            "SELECT NOT EXISTS (SELECT 1 FROM repo_alias WHERE kind = 'remote' AND value = ?1)",
            [origin],
            |row| row.get(0),
        )
    }

    /// For people: the remote's last part, else the folder's name.
    fn name(&self) -> String {
        if let Some((_, name)) = self.origin.as_ref().and_then(|at| at.rsplit_once('/')) {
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

fn has_alias(db: &Connection, repo: &str, kind: &str, value: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS (SELECT 1 FROM repo_alias WHERE repo = ?1 AND kind = ?2 AND value = ?3)",
        (repo, kind, value),
        |row| row.get(0),
    )
}

/// False for a new repository, and for one that had no commit so far.
fn has_roots(db: &Connection, repo: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS (SELECT 1 FROM repo_alias WHERE repo = ?1 AND kind = 'root_commit')",
        [repo],
        |row| row.get(0),
    )
}

fn add_alias(db: &Connection, repo: &str, kind: &str, value: &str) -> rusqlite::Result<()> {
    // A remote that already names another repository stays with that one.
    db.execute(
        "INSERT OR IGNORE INTO repo_alias (repo, kind, value) VALUES (?1, ?2, ?3)",
        (repo, kind, value),
    )
    .map(drop)
}

/// The clone id in a git dir, against the store.
enum Pointer {
    Unknown,
    Known(Known),
    /// Its clone lives elsewhere, on this machine or another.
    Copied,
}

/// Each remote's name and address, for fetching and for pushing.
fn remotes_of(checkout: &Path) -> Result<Vec<(String, String)>, Failure> {
    let printed = git(checkout, &["remote", "-v"])??;
    Ok(printed
        .lines()
        .filter_map(|line| {
            let (name, rest) = line.split_once('\t')?;
            // `<address> (fetch)`, and a partial clone's filter after that.
            let (address, _) = rest.rsplit_once(" (")?;
            Some((name.to_owned(), address.to_owned()))
        })
        .collect())
}

/// The identity of a remote's address. A clone of a repository on this machine
/// has that one's `origin`, one step far.
fn identity_of(checkout: &Path, address: &str) -> Result<Option<String>, Failure> {
    if remote::may_be_local(address) {
        let source = checkout.join(address);
        if source.exists() {
            // git would answer for the repository around a plain folder.
            let own = source.join(".git").exists()
                || (source.join("HEAD").is_file() && source.join("objects").is_dir());
            if !own {
                return Ok(None);
            }
            let Ok(address) = git(&source, &["remote", "get-url", "origin"])? else {
                return Ok(None);
            };
            return Ok(across(&address));
        }
    }
    Ok(across(address))
}

fn across(address: &str) -> Option<String> {
    Address::parse(address).map(|address| address.identity())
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
