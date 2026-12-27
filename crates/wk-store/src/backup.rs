//! Live store backup via `VACUUM INTO` (docs/specs/store.md, #1254).

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;

use crate::{Store, StoreError, Why};

pub(crate) fn vacuum_into(db: &Connection, dest: &Path) -> Result<(), Why> {
    match fs::symlink_metadata(dest) {
        Ok(meta) => {
            if !meta.is_file() {
                return Err(Why::NotAFile(dest.to_path_buf()));
            }
            return Err(Why::Io(std::io::Error::new(
                ErrorKind::AlreadyExists,
                format!("backup target already exists: {}", dest.display()),
            )));
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }
    if let Some(parent) = dest.parent()
        && !parent.as_os_str().is_empty()
    {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(parent)?;
    }
    let dest_str = dest.to_str().ok_or_else(|| {
        Why::Io(std::io::Error::new(
            ErrorKind::InvalidInput,
            format!("backup path is not valid UTF-8: {}", dest.display()),
        ))
    })?;
    db.execute("VACUUM INTO ?1", [dest_str])?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dest, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

/// Writes a pre-migration backup of `db` (currently at `from_schema`) inside
/// `<dir>/backups/` before upgrading.
pub(crate) fn pre_migration_backup(
    db: &Connection,
    dir: &Path,
    from_schema: usize,
) -> Result<PathBuf, Why> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let backups = dir.join("backups");
    let base = format!("workit.v{from_schema}.{stamp}");
    let mut attempt = 0u32;
    loop {
        let file_name = if attempt == 0 {
            format!("{base}.db")
        } else {
            format!("{base}.{attempt}.db")
        };
        let dest = backups.join(file_name);
        match vacuum_into(db, &dest) {
            Ok(()) => return Ok(dest),
            Err(Why::Io(err)) if err.kind() == ErrorKind::AlreadyExists && attempt < 100 => {
                attempt += 1;
            }
            Err(err) => return Err(err),
        }
    }
}

impl Store {
    /// Copies the live database cleanly to `dest` via `VACUUM INTO` without
    /// needing `-wal` or `-shm`. Refuses to overwrite an existing file or follow
    /// a symlink.
    ///
    /// # Errors
    /// Returns [`StoreError`] when `dest` exists, is a symlink, cannot be
    /// created, or `VACUUM INTO` fails.
    pub fn backup_to(&self, dest: &Path) -> Result<(), StoreError> {
        vacuum_into(self.connection(), dest).map_err(|why| StoreError {
            path: dest.to_path_buf(),
            why,
        })
    }
}
