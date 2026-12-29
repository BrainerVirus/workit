//! Opens the store: refuses first, writes after.

use std::fs::{self, TryLockError};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use rusqlite::{
    Connection, FileControl, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
use wk_core::sqlite;

use crate::backup;
use crate::filesystem;
use crate::schema::{MIGRATIONS, Migration, Versions, migrate};
use crate::{StoreError, Why};

/// The database's name in the store's directory.
const DATABASE: &str = "workit.db";
/// Held while the database is created or migrated. The system drops the lock
/// with its process, so a killed one leaves nothing to clean up.
const LOCK: &str = "workit.db.lock";
/// How long a writer waits for another one.
pub(crate) const WAIT: Duration = Duration::from_secs(5);

/// The open store, at a version this build may write.
#[derive(Debug)]
pub struct Store {
    path: PathBuf,
    db: Connection,
}

impl Store {
    /// The database's path for a store in `dir`.
    #[must_use]
    pub fn path_in(dir: &Path) -> PathBuf {
        dir.join(DATABASE)
    }

    /// Opens the store in `dir`, creating and migrating it when needed.
    ///
    /// # Errors
    /// See [`Why`]; the file is then as it was.
    pub fn open(dir: &Path) -> Result<Self, StoreError> {
        Self::open_with(dir, MIGRATIONS)
    }

    /// [`Store::open`] for a build that knows `migrations`; tests play an
    /// older or newer one.
    ///
    /// # Errors
    /// As [`Store::open`].
    pub fn open_with(dir: &Path, migrations: &[Migration]) -> Result<Self, StoreError> {
        let path = Self::path_in(dir);
        match connect(dir, &path, migrations) {
            Ok(db) => Ok(Self { path, db }),
            Err(why) => Err(StoreError { path, why }),
        }
    }

    #[must_use]
    pub fn connection(&self) -> &Connection {
        &self.db
    }

    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Runs `body` in one write transaction: all of it, or nothing.
    ///
    /// # Errors
    /// What `body` or SQLite says.
    pub fn write<T>(
        &mut self,
        body: impl FnOnce(&Transaction<'_>) -> rusqlite::Result<T>,
    ) -> Result<T, StoreError> {
        let run = || -> rusqlite::Result<T> {
            let change = self
                .db
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            let done = body(&change)?;
            change.commit()?;
            Ok(done)
        };
        run().map_err(|error| StoreError {
            path: self.path.clone(),
            why: error.into(),
        })
    }
}

/// Looks into the store without creating, migrating or changing it, so a
/// build that is too old and a process that may not write can still do it.
///
/// # Errors
/// When there is no readable database.
pub fn open_read_only(dir: &Path) -> Result<Connection, StoreError> {
    let path = Store::path_in(dir);
    let look = || -> Result<Connection, Why> {
        check_file(&path)?;
        let db = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.busy_timeout(WAIT)?;
        keep_wal(&db)?;
        Ok(db)
    };
    look().map_err(|why| StoreError { path, why })
}

fn connect(dir: &Path, path: &Path, migrations: &[Migration]) -> Result<Connection, Why> {
    if !sqlite::may_write_store(rusqlite::version_number()) {
        return Err(Why::OldSqlite);
    }
    create_dir(dir)?;
    // Not knowing the file system is no reason to refuse; doctor shows it.
    if let Ok(on) = filesystem::of(dir)
        && on.network
    {
        return Err(Why::Network(on.name));
    }
    create_file(path)?;
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(WAIT)?;
    // Before the first read: closing must not remove the WAL of a refused file.
    keep_wal(&db)?;
    let deadline = Instant::now() + WAIT;
    loop {
        match settle(&db, dir, migrations) {
            // Another process creates or migrates it, or looks at it just when
            // this one switches it to WAL: SQLite does not wait for that.
            Err(Why::Busy) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(5));
            }
            settled => return settled.map(|()| db),
        }
    }
}

/// Brings the file to WAL and to the newest version, or refuses it unchanged.
fn settle(db: &Connection, dir: &Path, migrations: &[Migration]) -> Result<(), Why> {
    // SQLite opens a file it may not write read-only and says so only at the
    // first write.
    if db.is_readonly("main")? {
        return Err(Why::ReadOnly);
    }
    if usable(db, migrations)?.schema < migrations.len() {
        let lock = private_file().create(true).open(dir.join(LOCK))?;
        lock.try_lock().map_err(|error| match error {
            TryLockError::WouldBlock => Why::Busy,
            TryLockError::Error(error) => error.into(),
        })?;
        advance(db, dir, migrations)?;
    }
    db.execute_batch(
        "PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;",
    )?;
    let _: i64 = db.query_row("PRAGMA journal_size_limit = 16777216", [], |row| row.get(0))?;
    Ok(())
}

/// Runs the missing migrations, under the lock.
fn advance(db: &Connection, dir: &Path, migrations: &[Migration]) -> Result<(), Why> {
    let found = usable(db, migrations)?;
    if found.schema == 0 {
        // Both count only before the first page is written.
        db.execute_batch("PRAGMA page_size = 4096; PRAGMA auto_vacuum = INCREMENTAL;")?;
        let mode: String = db.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
        if mode != "wal" {
            return Err(Why::Busy);
        }
    } else if found.schema < migrations.len() {
        backup::pre_migration_backup(db, dir, found.schema)?;
    }
    // A table that is made anew must not take the rows that point at it along;
    // this has no effect inside a transaction, and `settle` turns it on again.
    db.execute_batch("PRAGMA foreign_keys = OFF")?;
    let change = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    // Again: another process may have been first.
    migrate(&change, usable(&change, migrations)?, migrations)?;
    let dangling: Option<String> = change
        .query_row("PRAGMA foreign_key_check", [], |row| row.get(0))
        .optional()?;
    if let Some(table) = dangling {
        return Err(Why::Dangling(table));
    }
    change.commit()?;
    // Into the database itself, so a copy made without the -wal file is an
    // older store and never an empty one.
    let _: i64 = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
    Ok(())
}

fn usable(db: &Connection, migrations: &[Migration]) -> Result<Versions, Why> {
    let found = Versions::read(db)?.ok_or(Why::NotWorkit)?;
    if found.usable_by(migrations.len()) {
        Ok(found)
    } else {
        Err(Why::Newer {
            found: found.schema,
            known: migrations.len(),
        })
    }
}

/// Keeps `-wal` and `-shm` on disk after the last close: without them a
/// process that may only read cannot open the database at all.
pub(crate) fn keep_wal(db: &Connection) -> rusqlite::Result<()> {
    db.file_control(None::<&str>, FileControl::PersistWal(&mut 1))
}

fn create_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

fn private_file() -> fs::OpenOptions {
    let mut options = fs::OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
}

/// Leaves a private file at `path`, new or as it was.
fn create_file(path: &Path) -> Result<(), Why> {
    match check_file(path) {
        Err(Why::Io(error)) if error.kind() == ErrorKind::NotFound => {}
        checked => return checked,
    }
    match private_file().create_new(true).open(path) {
        Ok(_) => Ok(()),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => check_file(path),
        Err(error) => Err(error.into()),
    }
}

/// The database and the two files SQLite keeps beside it.
pub(crate) fn beside(path: &Path) -> [PathBuf; 2] {
    ["-wal", "-shm"].map(|suffix| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        PathBuf::from(name)
    })
}

/// Refuses a file that SQLite would follow, share or start afresh.
pub(crate) fn check_file(path: &Path) -> Result<(), Why> {
    let [wal, shm] = beside(path);
    // These first: SQLite makes them only once the database has a page. So an
    // empty database beside one is a lost one, and SQLite would delete the WAL
    // and start again.
    let had_store = check_one(&wal)?.is_some() | check_one(&shm)?.is_some();
    match check_one(path)? {
        None | Some(0) if had_store => Err(Why::Lost),
        None => Err(Why::Io(ErrorKind::NotFound.into())),
        Some(_) => Ok(()),
    }
}

/// The size of a private, regular file; `None` when there is none.
fn check_one(file: &Path) -> Result<Option<u64>, Why> {
    let found = match fs::symlink_metadata(file) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        found => found?,
    };
    if !found.is_file() {
        return Err(Why::NotAFile(file.to_owned()));
    }
    // Another user's private file does not open at all. Windows has no mode;
    // the file inherits the access list of the user's profile.
    #[cfg(unix)]
    {
        let mode = std::os::unix::fs::PermissionsExt::mode(&found.permissions()) & 0o777;
        if mode & 0o077 != 0 {
            return Err(Why::Exposed(file.to_owned(), mode));
        }
    }
    Ok(Some(found.len()))
}
