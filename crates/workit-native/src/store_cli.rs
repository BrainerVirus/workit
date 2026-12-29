//! CLI subcommands for `workit-native store` (`import`, `backup`, `journal`,
//! `ledger`, `verdicts`, `stats`) (#1253, #1254).

use std::ffi::OsString;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use serde_json::{Map, Value, json};
use wk_store::import::{ImportReport, SourceKind, SourceSpec, import_checkout, import_file};
use wk_store::journal::{read_journal, resolve_target};
use wk_store::query::{
    DEFAULT_LIMIT, LedgerQuery, VerdictQuery, query_ledger, query_verdicts, resolve_repo_target,
    store_stats,
};
use wk_store::schema::Versions;
use wk_store::{Store, StoreError, Why, open_read_only};

use crate::{Failure, doctor};

const BAD_USAGE: u8 = 2;
const MISSING: u8 = 3;

const IMPORT_USAGE: &str = "usage: workit-native store import [--repo <dir>] [--scope <name>] [--json]\n       workit-native store import --file <path> --kind ledger|mirror|sets --place <id> [--repo-id <id>] [--json]";
const BACKUP_USAGE: &str = "usage: workit-native store backup <dest> [--json]";
const JOURNAL_USAGE: &str = "usage: workit-native store journal [--json]";
const LEDGER_USAGE: &str = "usage: workit-native store ledger [list] [--repo <dir>] [--all] [--kind <k>] [--branch <b>] [--pr <n>] [--last <n>] [--json]";
const VERDICTS_USAGE: &str = "usage: workit-native store verdicts [--repo <dir>] [--all] [--head <sha>] [--pr <n>] [--last <n>] [--json]";
const STATS_USAGE: &str = "usage: workit-native store stats [--json]";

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

struct LedgerOptions {
    repo: Option<String>,
    all: bool,
    kind: Option<String>,
    branch: Option<String>,
    pr: Option<i64>,
    limit: usize,
    as_json: bool,
}

struct VerdictsOptions {
    repo: Option<String>,
    all: bool,
    head: Option<String>,
    pr: Option<i64>,
    limit: usize,
    as_json: bool,
}

fn open_store_ro(dir: &Path) -> Result<Option<rusqlite::Connection>, Failure> {
    let db = match open_read_only(dir) {
        Ok(db) => db,
        Err(err) if matches!(&err.why, Why::Io(io) if io.kind() == ErrorKind::NotFound) => {
            return Ok(None);
        }
        Err(err) => return Err(Box::new(err)),
    };
    let path = Store::path_in(dir);
    match Versions::read(&db).map_err(|err| StoreError {
        path: path.clone(),
        why: err.into(),
    })? {
        None => Err(Box::new(StoreError {
            path,
            why: Why::NotWorkit,
        })),
        Some(versions) if versions.schema == 0 => Ok(None),
        Some(_) => Ok(Some(db)),
    }
}

pub fn run_ledger(args: &[OsString]) -> Result<ExitCode, Failure> {
    let Some(opts) = parse_ledger_options(args) else {
        eprintln!("{LEDGER_USAGE}");
        return Ok(ExitCode::from(BAD_USAGE));
    };
    let dir = doctor::store_dir()?;
    let store_path = Store::path_in(&dir);
    let Some(db) = open_store_ro(&dir)? else {
        if opts.as_json {
            println!(
                "{}",
                json!({
                    "exists": false,
                    "store": store_path.to_string_lossy(),
                    "repo": Value::Null,
                    "rows": [],
                })
            );
        } else {
            println!("store        {} (missing)", store_path.display());
        }
        return Ok(ExitCode::from(MISSING));
    };

    let repo_id = if opts.all {
        None
    } else {
        let target = opts.repo.as_deref().unwrap_or(".");
        let Some(resolved) = resolve_repo_target(&db, target)? else {
            if opts.as_json {
                println!(
                    "{}",
                    json!({
                        "exists": true,
                        "store": store_path.to_string_lossy(),
                        "repo": Value::Null,
                        "rows": [],
                    })
                );
            } else {
                println!("no indexed ledger rows for {target}");
            }
            return Ok(ExitCode::SUCCESS);
        };
        Some(resolved)
    };

    let rows = query_ledger(
        &db,
        &LedgerQuery {
            repo: repo_id.as_deref(),
            kind: opts.kind.as_deref(),
            branch: opts.branch.as_deref(),
            pr: opts.pr,
            limit: opts.limit,
        },
    )?;

    if opts.as_json {
        let items: Vec<Value> = rows
            .iter()
            .map(|r| {
                json!({
                    "seq": r.seq,
                    "id": r.id,
                    "repo": r.repo,
                    "repoName": r.repo_name,
                    "branch": r.branch,
                    "kind": r.kind,
                    "atMs": r.at_ms,
                    "head": r.head,
                    "pr": r.pr,
                    "fanout": r.fanout,
                    "mirrored": r.mirrored,
                    "line": r.line,
                })
            })
            .collect();
        println!(
            "{}",
            json!({
                "exists": true,
                "store": store_path.to_string_lossy(),
                "repo": repo_id,
                "all": opts.all,
                "count": items.len(),
                "rows": items,
            })
        );
    } else if rows.is_empty() {
        println!("no matching ledger rows");
    } else {
        println!(
            "{:<8} {:<18} {:<16} {:<14} {:<10} ID",
            "SEQ", "KIND", "REPO", "BRANCH", "HEAD"
        );
        for row in &rows {
            let kind = row.kind.as_deref().unwrap_or("-");
            let repo = row
                .repo_name
                .as_deref()
                .or(row.repo.as_deref())
                .unwrap_or("-");
            let branch = row.branch.as_deref().unwrap_or("-");
            let head = row.head.as_deref().map_or("-", |h| h.get(..8).unwrap_or(h));
            let id = row.id.as_deref().unwrap_or("-");
            println!(
                "{:<8} {:<18} {:<16} {:<14} {:<10} {}",
                row.seq, kind, repo, branch, head, id
            );
        }
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_verdicts(args: &[OsString]) -> Result<ExitCode, Failure> {
    let Some(opts) = parse_verdicts_options(args) else {
        eprintln!("{VERDICTS_USAGE}");
        return Ok(ExitCode::from(BAD_USAGE));
    };
    let dir = doctor::store_dir()?;
    let store_path = Store::path_in(&dir);
    let Some(db) = open_store_ro(&dir)? else {
        if opts.as_json {
            println!(
                "{}",
                json!({
                    "exists": false,
                    "store": store_path.to_string_lossy(),
                    "repo": Value::Null,
                    "verdicts": [],
                    "journal": Value::Null,
                })
            );
        } else {
            println!("store        {} (missing)", store_path.display());
        }
        return Ok(ExitCode::from(MISSING));
    };

    let journal_target = resolve_target();
    let journal_state = match &journal_target {
        Some(target) => read_journal(&target.dir).ok(),
        None => None,
    };

    let repo_id = if opts.all {
        None
    } else {
        let target = opts.repo.as_deref().unwrap_or(".");
        let Some(resolved) = resolve_repo_target(&db, target)? else {
            if opts.as_json {
                println!(
                    "{}",
                    json!({
                        "exists": true,
                        "store": store_path.to_string_lossy(),
                        "repo": Value::Null,
                        "count": 0,
                        "verdicts": [],
                        "journal": journal_meta_json(journal_target.as_ref(), journal_state.as_ref()),
                    })
                );
            } else {
                println!("no indexed verdicts for {target}");
            }
            return Ok(ExitCode::SUCCESS);
        };
        Some(resolved)
    };

    let report = query_verdicts(
        &db,
        &VerdictQuery {
            repo: repo_id.as_deref(),
            head: opts.head.as_deref(),
            pr: opts.pr,
            limit: opts.limit,
        },
        journal_state.as_ref(),
    )?;

    if opts.as_json {
        let items: Vec<Value> = report
            .verdicts
            .iter()
            .map(|v| {
                json!({
                    "eventSeq": v.event_seq,
                    "id": v.id,
                    "repo": v.repo,
                    "repoName": v.repo_name,
                    "branch": v.branch,
                    "head": v.head,
                    "patchId": v.patch_id,
                    "pr": v.pr,
                    "atMs": v.at_ms,
                    "result": v.result,
                    "lane": v.lane,
                    "tier": v.tier,
                    "model": v.model,
                    "verifier": v.verifier,
                    "voided": v.voided_by.is_some(),
                    "voidedBy": v.voided_by,
                    "journalMatch": v.journal_match,
                })
            })
            .collect();
        println!(
            "{}",
            json!({
                "exists": true,
                "store": store_path.to_string_lossy(),
                "repo": repo_id,
                "all": opts.all,
                "count": items.len(),
                "verdicts": items,
                "journal": journal_meta_json(journal_target.as_ref(), journal_state.as_ref()),
            })
        );
    } else if report.verdicts.is_empty() {
        println!("no matching verdicts");
    } else {
        let counted = journal_target.as_ref().is_some_and(|t| t.counted_by_gate);
        println!(
            "{:<8} {:<12} {:<10} {:<10} {:<8} {:<18} ID",
            "SEQ", "RESULT", "HEAD", "LANE", "VOIDED", "JOURNAL"
        );
        for v in &report.verdicts {
            let head = v.head.get(..8).unwrap_or(&v.head);
            let lane = v.lane.as_deref().unwrap_or("-");
            let voided = if v.voided_by.is_some() { "yes" } else { "no" };
            let journal = if !v.journal_match {
                "no"
            } else if counted {
                "match"
            } else {
                "match (uncounted)"
            };
            let id = v.id.as_deref().unwrap_or("-");
            println!(
                "{:<8} {:<12} {:<10} {:<10} {:<8} {:<18} {}",
                v.event_seq, v.result, head, lane, voided, journal, id
            );
        }
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_stats(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut as_json = false;
    for raw in args {
        if raw == "--json" {
            as_json = true;
        } else {
            eprintln!("{STATS_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        }
    }
    let dir = doctor::store_dir()?;
    let store_path = Store::path_in(&dir);
    let Some(db) = open_store_ro(&dir)? else {
        if as_json {
            println!(
                "{}",
                json!({
                    "exists": false,
                    "store": store_path.to_string_lossy(),
                })
            );
        } else {
            println!("store        {} (missing)", store_path.display());
        }
        return Ok(ExitCode::from(MISSING));
    };

    let stats = store_stats(&db, &dir)?;
    if as_json {
        let mut by_kind = Map::new();
        for (kind, count) in &stats.rows_by_kind {
            by_kind.insert(kind.clone(), json!(count));
        }
        println!(
            "{}",
            json!({
                "exists": true,
                "store": stats.store_path.to_string_lossy(),
                "schemaVersion": stats.schema_version,
                "compatVersion": stats.compat_version,
                "files": {
                    "dbBytes": stats.db_bytes,
                    "walBytes": stats.wal_bytes,
                    "shmBytes": stats.shm_bytes,
                    "totalBytes": stats.total_bytes,
                },
                "reposIndexed": stats.repos_indexed,
                "sourcesIndexed": stats.sources_indexed,
                "totalEvents": stats.total_events,
                "faultEvents": stats.fault_events,
                "rowsByKind": by_kind,
                "projections": {
                    "verdicts": stats.verdicts_total,
                    "activeVerdicts": stats.verdicts_active,
                    "checkRuns": stats.check_runs_total,
                    "decisions": stats.decisions_total,
                    "activeDecisions": stats.decisions_active,
                },
                "latestSeq": stats.latest_seq,
                "latestAtMs": stats.latest_at_ms,
            })
        );
    } else {
        println!("store        {}", stats.store_path.display());
        println!(
            "schema       {}",
            stats
                .schema_version
                .map_or_else(|| "unknown".to_owned(), |v| v.to_string())
        );
        println!(
            "size         {} bytes (db {}, wal {}, shm {})",
            stats.total_bytes, stats.db_bytes, stats.wal_bytes, stats.shm_bytes
        );
        println!(
            "repos        {} ({} source(s))",
            stats.repos_indexed, stats.sources_indexed
        );
        println!(
            "events       {} ({} fault)",
            stats.total_events, stats.fault_events
        );
        println!(
            "projections  {} verdicts ({} active), {} checks, {} decisions ({} active)",
            stats.verdicts_total,
            stats.verdicts_active,
            stats.check_runs_total,
            stats.decisions_total,
            stats.decisions_active
        );
        if let Some(seq) = stats.latest_seq {
            println!(
                "latest       seq {seq} (at_ms {})",
                stats
                    .latest_at_ms
                    .map_or_else(|| "none".to_owned(), |at| at.to_string())
            );
        }
        for (kind, count) in &stats.rows_by_kind {
            println!("kind         {kind:<20} {count}");
        }
    }
    Ok(ExitCode::SUCCESS)
}

fn journal_meta_json(
    target: Option<&wk_store::journal::JournalTarget>,
    state: Option<&wk_store::journal::JournalState>,
) -> Value {
    match (target, state) {
        (Some(t), Some(s)) => json!({
            "path": t.file_path().to_string_lossy(),
            "countedByGate": t.counted_by_gate,
            "chainOk": s.chain_ok,
            "entries": s.entries.len(),
            "damagedLines": s.damaged_lines,
        }),
        (Some(t), None) => json!({
            "path": t.file_path().to_string_lossy(),
            "countedByGate": t.counted_by_gate,
            "chainOk": false,
            "entries": 0,
            "damagedLines": 0,
        }),
        (None, _) => Value::Null,
    }
}

fn parse_ledger_options(args: &[OsString]) -> Option<LedgerOptions> {
    let mut as_json = false;
    let mut all = false;
    let mut repo: Option<String> = None;
    let mut kind: Option<String> = None;
    let mut branch: Option<String> = None;
    let mut pr: Option<i64> = None;
    let mut limit = DEFAULT_LIMIT;

    let mut i = if args.first().and_then(|s| s.to_str()) == Some("list") {
        1
    } else {
        0
    };
    while let Some(raw) = args.get(i) {
        let arg = raw.to_str()?;
        match arg {
            "--json" => as_json = true,
            "--all" => all = true,
            "--repo" => {
                i += 1;
                repo = Some(args.get(i)?.to_str()?.to_owned());
            }
            "--kind" | "--type" => {
                i += 1;
                kind = Some(args.get(i)?.to_str()?.to_owned());
            }
            "--branch" => {
                i += 1;
                branch = Some(args.get(i)?.to_str()?.to_owned());
            }
            "--pr" => {
                i += 1;
                let parsed: i64 = args.get(i)?.to_str()?.parse().ok()?;
                if parsed <= 0 {
                    return None;
                }
                pr = Some(parsed);
            }
            "--last" => {
                i += 1;
                let parsed: usize = args.get(i)?.to_str()?.parse().ok()?;
                if parsed == 0 {
                    return None;
                }
                limit = parsed;
            }
            _ => return None,
        }
        i += 1;
    }

    if all && repo.is_some() {
        return None;
    }

    Some(LedgerOptions {
        repo,
        all,
        kind,
        branch,
        pr,
        limit,
        as_json,
    })
}

fn parse_verdicts_options(args: &[OsString]) -> Option<VerdictsOptions> {
    let mut as_json = false;
    let mut all = false;
    let mut repo: Option<String> = None;
    let mut head: Option<String> = None;
    let mut pr: Option<i64> = None;
    let mut limit = DEFAULT_LIMIT;

    let mut i = 0;
    while let Some(raw) = args.get(i) {
        let arg = raw.to_str()?;
        match arg {
            "--json" => as_json = true,
            "--all" => all = true,
            "--repo" => {
                i += 1;
                repo = Some(args.get(i)?.to_str()?.to_owned());
            }
            "--head" => {
                i += 1;
                head = Some(args.get(i)?.to_str()?.to_owned());
            }
            "--pr" => {
                i += 1;
                let parsed: i64 = args.get(i)?.to_str()?.parse().ok()?;
                if parsed <= 0 {
                    return None;
                }
                pr = Some(parsed);
            }
            "--last" => {
                i += 1;
                let parsed: usize = args.get(i)?.to_str()?.parse().ok()?;
                if parsed == 0 {
                    return None;
                }
                limit = parsed;
            }
            _ => return None,
        }
        i += 1;
    }

    if all && repo.is_some() {
        return None;
    }

    Some(VerdictsOptions {
        repo,
        all,
        head,
        pr,
        limit,
        as_json,
    })
}
