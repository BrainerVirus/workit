//! Why the store does not open. Every message says what to do, and no case
//! repairs, replaces or empties a file.

use std::fmt;
use std::path::PathBuf;

/// What is wrong with the store at `path`.
#[derive(Debug)]
pub struct StoreError {
    pub path: PathBuf,
    pub why: Why,
}

#[derive(Debug)]
pub enum Why {
    /// The linked SQLite has the WAL-reset bug.
    OldSqlite,
    /// WAL needs shared memory, which a network file system has not.
    Network(String),
    /// A sandbox, a read-only mount or the file's own permissions.
    ReadOnly,
    /// A link, a directory or a device where a file belongs.
    NotAFile(PathBuf),
    /// Other users may read or write it: the mode.
    Exposed(PathBuf, u32),
    /// No SQLite file, or one too damaged to read.
    NotADatabase,
    /// A SQLite file with wrong content: what SQLite found, the first few.
    Damaged(Vec<String>),
    /// Its last changes are in a file beside it, and only a process that
    /// writes can bring them in or undo them.
    Unread,
    /// A SQLite file with somebody else's tables.
    NotWorkit,
    /// The database is empty or missing, but a file beside it shows there was
    /// one.
    Lost,
    /// Changed by a newer Workit in a way this one cannot follow.
    Newer {
        found: usize,
        known: usize,
    },
    /// A migration would leave rows that point at nothing: the table.
    Dangling(String),
    /// Another process kept the write lock.
    Busy,
    Sqlite(rusqlite::Error),
    Io(std::io::Error),
}

impl Why {
    /// One word for a script; the message is for a person.
    #[must_use]
    pub fn name(&self) -> &'static str {
        match self {
            Self::OldSqlite => "old-sqlite",
            Self::Network(_) => "network",
            Self::ReadOnly => "read-only",
            Self::NotAFile(_) => "not-a-file",
            Self::Exposed(..) => "exposed",
            Self::NotADatabase => "not-a-database",
            Self::Damaged(_) => "damaged",
            Self::Unread => "unread",
            Self::NotWorkit => "foreign",
            Self::Lost => "lost",
            Self::Newer { .. } => "newer",
            Self::Dangling(_) => "dangling",
            Self::Busy => "busy",
            Self::Sqlite(_) | Self::Io(_) => "error",
        }
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let store = self.path.display();
        match &self.why {
            Why::OldSqlite => write!(
                f,
                "SQLite {} is too old to write {store}: it can corrupt it",
                rusqlite::version()
            ),
            Why::Network(name) => write!(
                f,
                "{store} is on a network file system ({name}), where SQLite's WAL does not work: \
                 set WORKIT_STORE_DIR to a directory on a local disk"
            ),
            Why::ReadOnly => write!(
                f,
                "{store} cannot be written, so nothing was recorded: \
                 in a sandbox, allow writes to its directory; else check its permissions"
            ),
            Why::NotAFile(file) => write!(
                f,
                "{} is a link or no regular file, and Workit does not follow it: move it aside",
                file.display()
            ),
            Why::Exposed(file, mode) => write!(
                f,
                "{} is open to other users (mode {mode:04o}): run chmod go= on it",
                file.display()
            ),
            Why::NotADatabase => write!(
                f,
                "{store} is no SQLite database, or it is damaged; it was left as it is: \
                 move it aside and restore a backup"
            ),
            Why::Damaged(findings) => write!(
                f,
                "{store} is damaged ({}); it was left as it is: \
                 move it aside, with its -wal and -shm, and restore a backup",
                findings.join("; ")
            ),
            Why::Unread => write!(
                f,
                "{store} was not checked: a process ended in the middle of a change, or its -shm \
                 file is missing, and that cannot be settled without writing. The next command \
                 that opens the store does it"
            ),
            Why::NotWorkit => write!(
                f,
                "{store} is a database, but not Workit's; it was left as it is: move it aside"
            ),
            Why::Lost => write!(
                f,
                "{store} is missing or empty, but its -wal or -shm file shows that there was a store: \
                 restore a backup, or move those files aside to start a new one"
            ),
            Why::Newer { found, known } => write!(
                f,
                "{store} has schema {found} and this Workit knows up to {known}: \
                 upgrade Workit; nothing was written"
            ),
            Why::Dangling(table) => write!(
                f,
                "{store} cannot be brought to this version: rows of {table} would point at \
                 nothing; it was left as it is. Report this as a bug in Workit"
            ),
            Why::Busy => write!(
                f,
                "{store} is busy: another process held its lock too long; run the command again"
            ),
            Why::Sqlite(error) => write!(f, "{store}: {error}"),
            Why::Io(error) => write!(f, "{store}: {error}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<std::io::Error> for Why {
    fn from(error: std::io::Error) -> Self {
        use std::io::ErrorKind::{PermissionDenied, ReadOnlyFilesystem};
        match error.kind() {
            PermissionDenied | ReadOnlyFilesystem => Self::ReadOnly,
            _ => Self::Io(error),
        }
    }
}

impl From<rusqlite::Error> for Why {
    fn from(error: rusqlite::Error) -> Self {
        use rusqlite::ErrorCode;
        match error.sqlite_error_code() {
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => Self::Busy,
            Some(ErrorCode::NotADatabase | ErrorCode::DatabaseCorrupt) => Self::NotADatabase,
            Some(ErrorCode::ReadOnly) => Self::ReadOnly,
            _ => Self::Sqlite(error),
        }
    }
}
