//! Looks at the store and changes nothing: no byte of its files, and no file
//! made or removed beside them, whatever state it is in.

use std::fs::{self, File};
use std::io::{self, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};
use wk_core::filesystem::FileSystem;
use wk_core::sqlite;

use crate::open::{WAIT, beside, check_file, keep_wal};
use crate::schema::{MIGRATIONS, Versions};
use crate::{Store, Why, filesystem};

/// The first bytes of every SQLite database.
const MAGIC: &[u8] = b"SQLite format 3\0";
/// How many lines of `integrity_check` are kept.
const FINDINGS: usize = 5;
/// Between two looks at what seems damaged.
const PAUSE: Duration = Duration::from_millis(250);

/// One of the store's files, or its directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub path: PathBuf,
    pub bytes: u64,
    /// The permission bits. Windows has none.
    pub mode: Option<u32>,
}

/// How the database file says it is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JournalMode {
    Wal,
    /// The older way: `DELETE`, `TRUNCATE` or `PERSIST`.
    Rollback,
}

/// What is there and what is wrong with it.
#[derive(Debug, Default)]
pub struct Inspection {
    /// The store's directory, when it exists.
    pub dir: Option<Found>,
    /// The database, `-wal` and `-shm`, in this order, as far as they exist.
    pub files: Vec<Found>,
    /// Of the directory, or of the nearest one above it that exists.
    pub file_system: Option<FileSystem>,
    pub versions: Option<Versions>,
    pub journal_mode: Option<JournalMode>,
    /// Whether SQLite read the whole database. What it found wrong is a
    /// [`Why::Damaged`].
    pub checked: bool,
    /// Each reason why this build cannot use the store, the worst first.
    pub problems: Vec<Why>,
}

impl Inspection {
    /// No store yet: nothing was ever written, or nothing but an empty file.
    #[must_use]
    pub fn is_missing(&self) -> bool {
        self.problems.is_empty() && self.versions.is_none_or(|found| found.schema == 0)
    }
}

/// Inspects the store in `dir`, an absolute path.
#[must_use]
pub fn inspect(dir: &Path) -> Inspection {
    let path = Store::path_in(dir);
    let [wal, shm] = beside(&path);
    let mut seen = Inspection {
        // It may be a link, which the store follows; its files may not.
        dir: fs::metadata(dir).ok().map(|is| found(dir, &is)),
        files: [&path, &wal, &shm]
            .into_iter()
            .filter_map(|file| Some(found(file, &fs::symlink_metadata(file).ok()?)))
            .collect(),
        file_system: dir
            .ancestors()
            .find(|dir| dir.exists())
            .and_then(|dir| filesystem::of(dir).ok()),
        ..Inspection::default()
    };
    if let Err(why) = look(&mut seen, &path) {
        seen.problems.push(why);
    }
    if !sqlite::may_write_store(rusqlite::version_number()) {
        seen.problems.push(Why::OldSqlite);
    }
    seen
}

fn found(path: &Path, is: &fs::Metadata) -> Found {
    #[cfg(unix)]
    let mode = Some(std::os::unix::fs::PermissionsExt::mode(&is.permissions()) & 0o777);
    #[cfg(windows)]
    let mode = None;
    Found {
        path: path.to_owned(),
        bytes: is.len(),
        mode,
    }
}

/// Fills `seen` up to the first thing that makes the rest unreadable.
fn look(seen: &mut Inspection, path: &Path) -> Result<(), Why> {
    // Not even read there: SQLite's locks may not hold.
    if let Some(on) = seen.file_system.as_ref().filter(|on| on.network) {
        return Err(Why::Network(on.name.clone()));
    }
    let journal_mode = match check_file(path) {
        Err(Why::Io(error)) if error.kind() == ErrorKind::NotFound => None,
        // An empty one has nothing beside it: the next open makes a store of it.
        checked => checked.and_then(|()| read_header(path))?,
    };
    if let Some(mode) = journal_mode {
        seen.journal_mode = Some(mode);
        // Damaged or foreign is what the file is first; that it cannot be
        // written comes second.
        if let Err(why) = read_database(seen, path, mode) {
            seen.problems.push(why);
        }
    }
    let written = can_write(path);
    if written.is_err() {
        // The next open does not settle it then.
        seen.problems.retain(|why| !matches!(why, Why::Unread));
    }
    written
}

/// The journal mode; `None` for an empty file.
fn read_header(path: &Path) -> Result<Option<JournalMode>, Why> {
    // As it is: that it cannot be read says nothing about writing.
    let mut header = Vec::new();
    File::open(path)
        .and_then(|file| file.take(100).read_to_end(&mut header))
        .map_err(Why::Io)?;
    if header.is_empty() {
        return Ok(None);
    }
    if !header.starts_with(MAGIC) {
        return Err(Why::NotADatabase);
    }
    // <https://sqlite.org/fileformat2.html>: the version needed to read it.
    match header.get(19) {
        Some(2) => Ok(Some(JournalMode::Wal)),
        Some(1) => Ok(Some(JournalMode::Rollback)),
        _ => Err(Why::Damaged(vec!["its header is cut or wrong".to_owned()])),
    }
}

/// Says "damaged" only when a second look says so too: it sends a person to
/// their backup, and a file can be read just as somebody else changes it.
fn read_database(seen: &mut Inspection, path: &Path, mode: JournalMode) -> Result<(), Why> {
    match read_once(seen, path, mode) {
        Err(Why::Damaged(_)) => {
            thread::sleep(PAUSE);
            read_once(seen, path, mode)
        }
        read => read,
    }
}

fn read_once(seen: &mut Inspection, path: &Path, mode: JournalMode) -> Result<(), Why> {
    let [wal, shm] = beside(path);
    let there = (wal.exists(), shm.exists());
    let has_changes = fs::metadata(&wal).is_ok_and(|wal| wal.len() > 0);
    let how = match (mode, there) {
        (JournalMode::Rollback, _) => "",
        // With SQLite's locks, and without its marks in the -shm file.
        (JournalMode::Wal, (true, true)) => "&readonly_shm=1",
        // SQLite would make the missing file.
        (JournalMode::Wal, _) if has_changes => return Err(Why::Unread),
        // All of it is in the database itself, and nobody has it open.
        (JournalMode::Wal, _) => "&immutable=1",
    };
    let read = check(seen, &format!("{}?mode=ro{how}", uri(path)));
    if mode == JournalMode::Wal && (wal.exists(), shm.exists()) != there {
        // Somebody opened it meanwhile, and that way of reading takes no lock.
        seen.versions = None;
        seen.checked = false;
        return Err(Why::Busy);
    }
    match (read, mode) {
        // It is about reading here. The journal of a dead process: the next
        // open undoes its change.
        (Err(Why::ReadOnly), JournalMode::Rollback) => Err(Why::Unread),
        // Another process makes the -shm file's content just now.
        (Err(Why::ReadOnly), JournalMode::Wal) => Err(Why::Busy),
        (read, _) => read,
    }
}

fn check(seen: &mut Inspection, uri: &str) -> Result<(), Why> {
    let db = Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(WAIT)?;
    keep_wal(&db)?;
    let versions = Versions::read(&db).map_err(damage)?.ok_or(Why::NotWorkit)?;
    seen.versions = Some(versions);
    let findings: Vec<String> = db
        .prepare(&format!("PRAGMA integrity_check({FINDINGS})"))
        .and_then(|mut check| check.query_map([], |row| row.get(0))?.collect())
        .map_err(damage)?;
    if findings != ["ok"] {
        return Err(Why::Damaged(findings));
    }
    seen.checked = true;
    if versions.usable_by(MIGRATIONS.len()) {
        Ok(())
    } else {
        Err(Why::Newer {
            found: versions.schema,
            known: MIGRATIONS.len(),
        })
    }
}

/// The header was right, so a file SQLite cannot read is a damaged one.
fn damage(error: rusqlite::Error) -> Why {
    let text = error.to_string();
    match error.into() {
        Why::NotADatabase => Why::Damaged(vec![text]),
        why => why,
    }
}

/// Opens each file for writing and writes nothing: unlike the permission bits,
/// that also shows a sandbox and a read-only mount.
fn can_write(path: &Path) -> Result<(), Why> {
    let mut all = true;
    for file in [path.to_owned()].into_iter().chain(beside(path)) {
        match fs::OpenOptions::new().write(true).open(file) {
            Err(error) if error.kind() == ErrorKind::NotFound => all = false,
            opened => drop(opened?),
        }
    }
    // SQLite makes the missing ones, in this directory or in one to be made.
    match path.ancestors().skip(1).find(|dir| dir.exists()) {
        Some(dir) if !all => Ok(can_add_to(dir)?),
        _ => Ok(()),
    }
}

#[cfg(unix)]
fn can_add_to(dir: &Path) -> io::Result<()> {
    use rustix::fs::{Access, access};
    Ok(access(dir, Access::WRITE_OK | Access::EXEC_OK)?)
}

/// Asks for the right to add a file and adds none.
#[cfg(windows)]
fn can_add_to(dir: &Path) -> io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_ADD_FILE, FILE_FLAG_BACKUP_SEMANTICS};
    fs::OpenOptions::new()
        .access_mode(FILE_ADD_FILE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(dir)
        .map(drop)
}

/// `path` as SQLite reads a file name with parameters
/// (<https://sqlite.org/uri.html>).
fn uri(path: &Path) -> String {
    let mut uri = String::from("file:");
    if cfg!(windows) {
        uri.push_str("///");
    }
    for byte in path.as_os_str().as_encoded_bytes() {
        match byte {
            b'\\' if cfg!(windows) => uri.push('/'),
            b'/' | b':' | b'-' | b'_' | b'.' => uri.push(char::from(*byte)),
            byte if byte.is_ascii_alphanumeric() => uri.push(char::from(*byte)),
            byte => uri.push_str(&format!("%{byte:02X}")),
        }
    }
    uri
}
