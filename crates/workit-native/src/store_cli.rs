//! CLI subcommands for `workit-native store import`, `store backup`, and
//! `store journal` (#1254 Slice 4).

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use serde_json::json;
use wk_store::Store;
use wk_store::import::{ImportReport, SourceKind, SourceSpec, import_checkout, import_file};
use wk_store::journal::{read_journal, resolve_target};

use crate::{Failure, doctor};

const BAD_USAGE: u8 = 2;

const IMPORT_USAGE: &str = "usage: workit-native store import [--repo <dir>] [--scope <name>] [--json]\n       workit-native store import --file <path> --kind ledger|mirror|sets --place <id> [--repo-id <id>] [--json]";
const BACKUP_USAGE: &str = "usage: workit-native store backup <dest> [--json]";
const JOURNAL_USAGE: &str = "usage: workit-native store journal [--json]";

enum ImportMode {
    Checkout {
        repo: PathBuf,
        scope: String,
    },
    File {
        file: PathBuf,
        kind: SourceKind,
        place: String,
        repo_id: Option<String>,
    },
}

struct ImportOptions {
    mode: ImportMode,
    as_json: bool,
}

pub fn run_import(args: &[OsString]) -> Result<ExitCode, Failure> {
    let Some(opts) = parse_import_options(args) else {
        eprintln!("{IMPORT_USAGE}");
        return Ok(ExitCode::from(BAD_USAGE));
    };
    let dir = doctor::store_dir()?;
    let mut store = Store::open(&dir)?;
    match opts.mode {
        ImportMode::Checkout { repo, scope } => {
            let result = import_checkout(&mut store, &repo, &scope)?;
            if opts.as_json {
                println!(
                    "{}",
                    json!({
                        "mode": "checkout",
                        "store": Store::path_in(&dir).to_string_lossy(),
                        "repo": result.identity.repo,
                        "clone": result.identity.clone,
                        "ledgerPath": result.ledger_path.to_string_lossy(),
                        "ledgerFound": result.ledger_found,
                        "import": report_json(&result.import),
                    })
                );
            } else {
                println!("repo         {}", result.identity.repo);
                println!("clone        {}", result.identity.clone);
                println!("ledger       {}", result.ledger_path.display());
                if !result.ledger_found {
                    println!("status       no ledger file");
                } else if result.import.skipped_foreign_ledger {
                    println!("status       skipped (ledger belongs to another repository)");
                } else if result.import.unchanged {
                    println!(
                        "status       unchanged ({} bytes)",
                        result.import.bytes_after
                    );
                } else {
                    println!(
                        "imported     {} event(s) ({} verdicts, {} checks, {} decisions)",
                        result.import.events_inserted,
                        result.import.verdicts_projected,
                        result.import.checks_projected,
                        result.import.decisions_projected
                    );
                }
            }
        }
        ImportMode::File {
            file,
            kind,
            place,
            repo_id,
        } => {
            let spec = SourceSpec {
                kind,
                place: &place,
                repo: repo_id.as_deref(),
                clone: None,
            };
            let report = import_file(&mut store, spec, &file)?;
            if opts.as_json {
                println!(
                    "{}",
                    json!({
                        "mode": "file",
                        "store": Store::path_in(&dir).to_string_lossy(),
                        "kind": kind.as_str(),
                        "place": place,
                        "repo": repo_id,
                        "file": file.to_string_lossy(),
                        "import": report_json(&report),
                    })
                );
            } else if report.skipped_foreign_ledger {
                println!("status       skipped (foreign ledger)");
            } else if report.unchanged {
                println!("status       unchanged ({} bytes)", report.bytes_after);
            } else {
                println!(
                    "imported     {} event(s) from {}",
                    report.events_inserted,
                    file.display()
                );
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_backup(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut dest: Option<PathBuf> = None;
    let mut as_json = false;
    for raw in args {
        if raw == "--json" {
            as_json = true;
        } else if raw.to_str().is_some_and(|s| s.starts_with('-')) {
            eprintln!("{BACKUP_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        } else if dest.is_none() {
            dest = Some(PathBuf::from(raw));
        } else {
            eprintln!("{BACKUP_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        }
    }
    let Some(dest) = dest else {
        eprintln!("{BACKUP_USAGE}");
        return Ok(ExitCode::from(BAD_USAGE));
    };
    let dir = doctor::store_dir()?;
    let store = Store::open(&dir)?;
    store.backup_to(&dest)?;
    let bytes = std::fs::metadata(&dest).map_or(0, |m| m.len());
    if as_json {
        println!(
            "{}",
            json!({
                "source": Store::path_in(&dir).to_string_lossy(),
                "destination": dest.to_string_lossy(),
                "bytes": bytes,
            })
        );
    } else {
        println!("backup       {} ({bytes} bytes)", dest.display());
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_journal(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut as_json = false;
    for raw in args {
        if raw == "--json" {
            as_json = true;
        } else {
            eprintln!("{JOURNAL_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        }
    }
    let Some(target) = resolve_target() else {
        return Err("cannot determine OS account home for gate journal".into());
    };
    let state = read_journal(&target.dir)?;
    if as_json {
        println!(
            "{}",
            json!({
                "path": target.file_path().to_string_lossy(),
                "countedByGate": target.counted_by_gate,
                "chainOk": state.chain_ok,
                "entries": state.entries.len(),
                "damagedLines": state.damaged_lines,
            })
        );
    } else {
        println!("journal      {}", target.file_path().display());
        println!("counted      {}", target.counted_by_gate);
        println!(
            "chain        {}",
            if state.chain_ok { "ok" } else { "broken" }
        );
        println!("entries      {}", state.entries.len());
        if state.damaged_lines > 0 {
            println!("damaged      {}", state.damaged_lines);
        }
    }
    Ok(if state.chain_ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}

fn report_json(r: &ImportReport) -> serde_json::Value {
    json!({
        "sourceId": r.source_id,
        "linesRead": r.lines_read,
        "eventsInserted": r.events_inserted,
        "faultDamaged": r.fault_damaged,
        "faultRepeated": r.fault_repeated,
        "verdictsProjected": r.verdicts_projected,
        "verdictsVoided": r.verdicts_voided,
        "checksProjected": r.checks_projected,
        "decisionsProjected": r.decisions_projected,
        "decisionsSuperseded": r.decisions_superseded,
        "bytesBefore": r.bytes_before,
        "bytesAfter": r.bytes_after,
        "unchanged": r.unchanged,
        "skippedForeignLedger": r.skipped_foreign_ledger,
    })
}

fn parse_import_options(args: &[OsString]) -> Option<ImportOptions> {
    let mut as_json = false;
    let mut repo: Option<PathBuf> = None;
    let mut scope: Option<String> = None;
    let mut file: Option<PathBuf> = None;
    let mut kind: Option<SourceKind> = None;
    let mut place: Option<String> = None;
    let mut repo_id: Option<String> = None;

    let mut i = 0;
    while let Some(raw) = args.get(i) {
        let arg = raw.to_str()?;
        match arg {
            "--json" => as_json = true,
            "--repo" => {
                i += 1;
                repo = Some(PathBuf::from(args.get(i)?));
            }
            "--scope" => {
                i += 1;
                scope = Some(args.get(i)?.to_str()?.to_owned());
            }
            "--file" => {
                i += 1;
                file = Some(PathBuf::from(args.get(i)?));
            }
            "--kind" => {
                i += 1;
                kind = Some(SourceKind::parse(args.get(i)?.to_str()?)?);
            }
            "--place" => {
                i += 1;
                place = Some(args.get(i)?.to_str()?.to_owned());
            }
            "--repo-id" => {
                i += 1;
                repo_id = Some(args.get(i)?.to_str()?.to_owned());
            }
            _ => return None,
        }
        i += 1;
    }

    if let Some(file_path) = file {
        if repo.is_some() || scope.is_some() {
            return None;
        }
        let kind = kind?;
        let place = place.filter(|p| !p.is_empty())?;
        return Some(ImportOptions {
            mode: ImportMode::File {
                file: file_path,
                kind,
                place,
                repo_id,
            },
            as_json,
        });
    }
    if kind.is_some() || place.is_some() || repo_id.is_some() {
        return None;
    }
    let repo_dir = repo.unwrap_or_else(|| Path::new(".").to_path_buf());
    let scope_name = scope.unwrap_or_else(|| "default".to_owned());
    Some(ImportOptions {
        mode: ImportMode::Checkout {
            repo: repo_dir,
            scope: scope_name,
        },
        as_json,
    })
}
