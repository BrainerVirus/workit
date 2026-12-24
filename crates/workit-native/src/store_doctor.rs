//! The state of the user's store, for a person or, as JSON, for a script. It
//! never makes or changes one.

use std::process::ExitCode;

use serde_json::{Map, Value, json};
use wk_store::inspect::{Found, Inspection, JournalMode, inspect};
use wk_store::schema::MIGRATIONS;
use wk_store::{Store, StoreError};

use crate::{Failure, doctor};

/// There is no store yet, which is no fault.
const MISSING: u8 = 3;

/// Prints the report. 0: this build can use the store; 1: it cannot, or not
/// all of it could be checked; 3: there is none.
pub fn run(as_json: bool) -> Result<ExitCode, Failure> {
    let dir = doctor::store_dir()?;
    let path = Store::path_in(&dir);
    let mut seen = inspect(&dir);
    let missing = seen.is_missing();
    let problems: Vec<(&str, String)> = std::mem::take(&mut seen.problems)
        .into_iter()
        .map(|why| {
            let path = path.clone();
            (why.name(), StoreError { path, why }.to_string())
        })
        .collect();
    let state = match problems.first() {
        Some((name, _)) => name,
        None if missing => "missing",
        None => "healthy",
    };
    let notes = notes(&seen);
    let integrity = if seen.checked {
        "ok"
    } else if problems.iter().any(|(name, _)| *name == "damaged") {
        "damaged"
    } else {
        "not checked"
    };

    if as_json {
        let named = |found: &Found| {
            let name = found.path.file_name().unwrap_or_default();
            name.to_string_lossy().into_owned()
        };
        let files: Map<String, Value> = seen
            .files
            .iter()
            .map(|file| (named(file), facts(file)))
            .collect();
        let problems: Vec<Value> = problems
            .iter()
            .map(|(name, message)| json!({ "name": name, "message": message }))
            .collect();
        let report = json!({
            "state": state,
            "path": path.to_string_lossy(),
            "directory": seen.dir.as_ref().map(|dir| json!({ "mode": dir.mode.map(octal) })),
            "files": files,
            "schema": seen.versions.map(|found| json!({
                "version": found.schema,
                "compatible_from": found.compat,
            })),
            "known_schema": MIGRATIONS.len(),
            "sqlite": rusqlite::version(),
            "journal_mode": seen.journal_mode.map(journal),
            "file_system": seen.file_system.as_ref().map(|on| json!({
                "name": on.name,
                "network": on.network,
            })),
            "integrity": integrity,
            "problems": problems,
            "notes": notes,
        });
        println!("{report:#}");
    } else {
        println!("store        {}", path.display());
        println!("state        {state}");
        let known = MIGRATIONS.len();
        match seen.versions {
            Some(found) => println!(
                "schema       {} (usable from {}; this build knows {known})",
                found.schema, found.compat
            ),
            None => println!("schema       none read (this build knows {known})"),
        }
        println!("sqlite       {}", rusqlite::version());
        if let Some(mode) = seen.journal_mode {
            println!("journal      {}", journal(mode));
        }
        match &seen.file_system {
            Some(on) if on.network => println!("file system  {} (network)", on.name),
            Some(on) => println!("file system  {}", on.name),
            None => println!("file system  unknown"),
        }
        for found in seen.dir.iter().chain(&seen.files) {
            let mode = found.mode.map_or("inherited".to_owned(), octal);
            let size = if Some(found) == seen.dir.as_ref() {
                "directory".to_owned()
            } else {
                format!("{} bytes", found.bytes)
            };
            println!(
                "file         {} ({size}, mode {mode})",
                found.path.display()
            );
        }
        println!("integrity    {integrity}");
        for (_, message) in &problems {
            println!("problem      {message}");
        }
        for note in &notes {
            println!("note         {note}");
        }
    }

    Ok(match state {
        "healthy" => ExitCode::SUCCESS,
        "missing" => ExitCode::from(MISSING),
        _ => ExitCode::FAILURE,
    })
}

/// What is no fault but good to know.
fn notes(seen: &Inspection) -> Vec<String> {
    let known = MIGRATIONS.len();
    let mut notes = Vec::new();
    match seen.versions {
        Some(found) if found.schema > known && found.usable_by(known) => notes.push(format!(
            "a newer Workit made additions (schema {}); this one can go on using the store",
            found.schema
        )),
        Some(found) if (1..known).contains(&found.schema) => notes.push(format!(
            "the next command that opens the store brings it to schema {known}"
        )),
        _ => {}
    }
    if seen.versions.is_some_and(|found| found.schema > 0)
        && seen.journal_mode == Some(JournalMode::Rollback)
    {
        notes.push("the store is not in WAL mode, as Workit makes it".to_owned());
    }
    notes
}

fn facts(file: &Found) -> Value {
    json!({ "bytes": file.bytes, "mode": file.mode.map(octal) })
}

fn octal(mode: u32) -> String {
    format!("{mode:04o}")
}

fn journal(mode: JournalMode) -> &'static str {
    match mode {
        JournalMode::Wal => "wal",
        JournalMode::Rollback => "rollback",
    }
}
