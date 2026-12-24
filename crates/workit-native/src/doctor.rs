//! What this system would give the store.

use std::env;
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use wk_core::sqlite;
use wk_core::store_dir::{self, Platform};
use wk_store::filesystem;

use crate::Failure;

/// The store's directory for this process, whether it exists or not.
pub fn store_dir() -> Result<PathBuf, Failure> {
    let home = env::home_dir();
    let dir = store_dir::store_dir(Platform::CURRENT, |name| env::var_os(name), home.as_deref())
        .ok_or("no home directory: set HOME or WORKIT_STORE_DIR")?;
    Ok(std::path::absolute(dir)?)
}

/// Prints the report; `false` when the store could not work here.
pub fn run() -> Result<bool, Failure> {
    let store = store_dir()?;
    // The store is not created here, so its nearest existing parent answers.
    let existing = store
        .ancestors()
        .find(|dir| dir.exists())
        .ok_or_else(|| format!("no parent of {} exists", store.display()))?;
    let written = write_and_remove(existing);
    let on = filesystem::of(existing);
    let sqlite_ok = sqlite::may_write_store(rusqlite::version_number());

    let state = if existing == store {
        "exists"
    } else {
        "not created yet"
    };
    println!("version      {}", env!("CARGO_PKG_VERSION"));
    println!("os           {}", env::consts::OS);
    println!("arch         {} (of this binary)", env::consts::ARCH);
    println!("store        {} ({state})", store.display());
    match &written {
        Ok(()) => println!("writable     yes (tried in {})", existing.display()),
        Err(error) => println!("writable     no (tried in {}): {error}", existing.display()),
    }
    match &on {
        Ok(on) if on.network => {
            println!(
                "file system  {} (network: SQLite's WAL does not work there)",
                on.name
            );
        }
        Ok(on) => println!("file system  {}", on.name),
        Err(error) => println!("file system  unknown: {error}"),
    }
    let verdict = if sqlite_ok {
        ""
    } else {
        " (too old to write the store)"
    };
    println!("sqlite       {}{verdict}", rusqlite::version());

    Ok(written.is_ok() && sqlite_ok && !on.is_ok_and(|on| on.network))
}

/// Permission bits do not show a sandbox or a read-only mount; a write does.
fn write_and_remove(dir: &Path) -> io::Result<()> {
    let file = dir.join(format!(".workit-doctor-{}", std::process::id()));
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file)?;
    fs::remove_file(&file)
}
