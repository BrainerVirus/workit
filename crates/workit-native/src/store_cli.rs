//! CLI subcommands for `workit-native store`: `import`, `repos`, `list`,
//! `verdicts`, `checks`, `decisions`, `search`, `prune`, `backup`, and
//! `journal` (#1253 / #1254).

use std::ffi::OsString;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value as Json, json};
use wk_store::identity;
use wk_store::import::{ImportReport, SourceKind, SourceSpec, import_checkout, import_file};
use wk_store::journal::{JournalState, JournalTarget, read_journal, resolve_target};
use wk_store::query::{
    CheckFilter, DecisionFilter, EventFilter, SearchFilter, VerdictFilter, decode_hex, list_checks,
    list_decisions, list_events, list_repos, list_verdicts, preview_prune_old_checks,
    prune_old_checks, search_store, store_stats, verdict_matches_journal,
};
use wk_store::schema::Versions;
use wk_store::{Store, StoreError, Why, open_read_only};

use crate::{Failure, doctor};

const BAD_USAGE: u8 = 2;
const MISSING_STORE: u8 = 3;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

const IMPORT_USAGE: &str = "usage: workit-native store import [--repo <dir>] [--scope <name>] [--json]\n       workit-native store import --file <path> --kind ledger|mirror|sets --place <id> [--repo-id <id>] [--json]";
const REPOS_USAGE: &str = "usage: workit-native store repos [--json]";
const LIST_USAGE: &str = "usage: workit-native store list [--repo <dir> | --repo-id <id>] [--branch <name>] [--type <t>] [--pr <n>] [--fanout <id>] [--head <hex>] [--all] [--limit <n>] [--json]";
const VERDICTS_USAGE: &str = "usage: workit-native store verdicts [--repo <dir> | --repo-id <id>] [--head <hex>] [--patch-id <hex>] [--include-voided] [--limit <n>] [--json]";
const CHECKS_USAGE: &str = "usage: workit-native store checks [--repo <dir> | --repo-id <id>] [--tree <hex>] [--head <hex>] [--name <n>] [--limit <n>] [--json]";
const DECISIONS_USAGE: &str = "usage: workit-native store decisions [--repo <dir> | --repo-id <id>] [--kind decision|ruling] [--include-superseded] [--limit <n>] [--json]";
const SEARCH_USAGE: &str = "usage: workit-native store search <query> [--repo <dir> | --repo-id <id>] [--kind <k>] [--fts] [--limit <n>] [--json]";
const PRUNE_USAGE: &str = "usage: workit-native store prune --before-days <n> [--repo <dir> | --repo-id <id>] [--dry-run] [--json]";
const STATS_USAGE: &str = "usage: workit-native store stats [--json]";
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

#[derive(Default)]
enum RepoSelector {
    #[default]
    CurrentDir,
    Dir(PathBuf),
    Id(String),
}

enum ReadOpen {
    Opened {
        path: PathBuf,
        db: rusqlite::Connection,
    },
    Missing,
}

fn open_ro_or_missing(dir: &Path) -> Result<ReadOpen, Failure> {
    let path = Store::path_in(dir);
    let db = match open_read_only(dir) {
        Ok(db) => db,
        Err(err) => match &err.why {
            Why::Io(io_err) if io_err.kind() == ErrorKind::NotFound => {
                return Ok(ReadOpen::Missing);
            }
            _ => return Err(err.into()),
        },
    };
    match Versions::read(&db).map_err(|err| StoreError {
        path: path.clone(),
        why: err.into(),
    })? {
        None => Err(Box::new(StoreError {
            path,
            why: Why::NotWorkit,
        })),
        Some(versions) if versions.schema == 0 => Ok(ReadOpen::Missing),
        Some(_) => Ok(ReadOpen::Opened { path, db }),
    }
}

fn print_missing_store(path: &Path, as_json: bool) -> ExitCode {
    if as_json {
        println!(
            "{}",
            json!({
                "error": "missing",
                "store": path.to_string_lossy(),
                "message": "no store database yet; run `workit-native store import` first",
            })
        );
    } else {
        eprintln!(
            "workit-native: no store database at {} (run `workit-native store import` first)",
            path.display()
        );
    }
    ExitCode::from(MISSING_STORE)
}

fn resolve_repo_selector(
    db: &rusqlite::Connection,
    selector: &RepoSelector,
) -> Result<Option<String>, Failure> {
    match selector {
        RepoSelector::Id(id) => Ok(Some(id.clone())),
        RepoSelector::Dir(dir) => identity::find_repo(db, dir),
        RepoSelector::CurrentDir => identity::find_repo(db, Path::new(".")),
    }
}

fn parse_repo_flag(
    args: &[OsString],
    i: &mut usize,
    selector: &mut RepoSelector,
    explicit: &mut bool,
) -> Option<bool> {
    let arg = args.get(*i)?.to_str()?;
    match arg {
        "--repo" => {
            if *explicit {
                return None;
            }
            *i += 1;
            *selector = RepoSelector::Dir(PathBuf::from(args.get(*i)?));
            *explicit = true;
            Some(true)
        }
        "--repo-id" => {
            if *explicit {
                return None;
            }
            *i += 1;
            let id = args.get(*i)?.to_str()?;
            if id.is_empty() {
                return None;
            }
            *selector = RepoSelector::Id(id.to_owned());
            *explicit = true;
            Some(true)
        }
        _ => Some(false),
    }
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

pub fn run_repos(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut as_json = false;
    for raw in args {
        if raw == "--json" {
            as_json = true;
        } else {
            eprintln!("{REPOS_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        }
    }
    let dir = doctor::store_dir()?;
    let ReadOpen::Opened { path, db } = open_ro_or_missing(&dir)? else {
        return Ok(print_missing_store(&Store::path_in(&dir), as_json));
    };
    let repos = list_repos(&db)?;
    if as_json {
        let items: Vec<Json> = repos
            .iter()
            .map(|r| {
                json!({
                    "id": r.id,
                    "name": r.name,
                    "scope": r.scope,
                    "createdAt": r.created_at,
                    "goneAt": r.gone_at,
                    "remotes": r.remotes,
                    "activeClones": r.active_clones,
                    "events": r.events,
                })
            })
            .collect();
        println!(
            "{}",
            json!({
                "store": path.to_string_lossy(),
                "repos": items,
            })
        );
    } else if repos.is_empty() {
        println!("no repositories in store");
    } else {
        for r in &repos {
            println!(
                "{}  {}  scope={}  clones={}  events={}",
                r.id, r.name, r.scope, r.active_clones, r.events
            );
        }
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_list(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut selector = RepoSelector::CurrentDir;
    let mut explicit_repo = false;
    let mut branch: Option<String> = None;
    let mut event_type: Option<String> = None;
    let mut pr: Option<i64> = None;
    let mut fanout: Option<String> = None;
    let mut head: Option<Vec<u8>> = None;
    let mut include_hidden = false;
    let mut limit: Option<usize> = None;
    let mut as_json = false;

    let mut i = 0;
    while i < args.len() {
        let Some(consumed) = parse_repo_flag(args, &mut i, &mut selector, &mut explicit_repo)
        else {
            eprintln!("{LIST_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        if consumed {
            i += 1;
            continue;
        }
        let Some(arg) = args.get(i).and_then(|v| v.to_str()) else {
            eprintln!("{LIST_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        match arg {
            "--json" => as_json = true,
            "--all" => include_hidden = true,
            "--branch" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|v| v.to_str()) else {
                    eprintln!("{LIST_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                branch = Some(val.to_owned());
            }
            "--type" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|v| v.to_str()) else {
                    eprintln!("{LIST_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                event_type = Some(val.to_owned());
            }
            "--pr" => {
                i += 1;
                let Some(val) = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .and_then(|s| s.parse::<i64>().ok())
                else {
                    eprintln!("{LIST_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                pr = Some(val);
            }
            "--fanout" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|v| v.to_str()) else {
                    eprintln!("{LIST_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                fanout = Some(val.to_owned());
            }
            "--head" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|v| v.to_str()).and_then(decode_hex) else {
                    eprintln!("{LIST_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                head = Some(val);
            }
            "--limit" => {
                i += 1;
                let Some(val) = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .and_then(|s| s.parse::<usize>().ok())
                    .filter(|&n| n > 0)
                else {
                    eprintln!("{LIST_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                limit = Some(val);
            }
            _ => {
                eprintln!("{LIST_USAGE}");
                return Ok(ExitCode::from(BAD_USAGE));
            }
        }
        i += 1;
    }

    let dir = doctor::store_dir()?;
    let ReadOpen::Opened { path, db } = open_ro_or_missing(&dir)? else {
        return Ok(print_missing_store(&Store::path_in(&dir), as_json));
    };
    let Some(repo_id) = resolve_repo_selector(&db, &selector)? else {
        if as_json {
            println!(
                "{}",
                json!({ "store": path.to_string_lossy(), "repo": null, "events": [] })
            );
        } else {
            println!("repository not found in store");
        }
        return Ok(ExitCode::SUCCESS);
    };

    let events = list_events(
        &db,
        &EventFilter {
            repo: &repo_id,
            branch: branch.as_deref(),
            event_type: event_type.as_deref(),
            pr,
            fanout: fanout.as_deref(),
            head: head.as_deref(),
            include_hidden,
            limit,
        },
    )?;

    if as_json {
        let items: Vec<Json> = events
            .iter()
            .map(|e| {
                let parsed: Json = e
                    .line
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Json>(raw).ok())
                    .unwrap_or(Json::Null);
                json!({
                    "seq": e.seq,
                    "id": e.id,
                    "repo": e.repo,
                    "branch": e.branch,
                    "type": e.event_type,
                    "at": e.at,
                    "head": e.head,
                    "pr": e.pr,
                    "fanout": e.fanout,
                    "mirrored": e.mirrored,
                    "pruned": e.pruned,
                    "event": parsed,
                })
            })
            .collect();
        println!(
            "{}",
            json!({
                "store": path.to_string_lossy(),
                "repo": repo_id,
                "events": items,
            })
        );
    } else if events.is_empty() {
        println!("no matching events");
    } else {
        for e in &events {
            let branch_label = e.branch.as_deref().unwrap_or("-");
            let pr_label = e.pr.map_or_else(|| "-".to_owned(), |n| format!("#{n}"));
            let pruned_tag = if e.pruned { " [pruned]" } else { "" };
            println!(
                "#{}  {}  {}  {}  {}{}",
                e.seq, e.event_type, e.id, branch_label, pr_label, pruned_tag
            );
        }
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_verdicts(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut selector = RepoSelector::CurrentDir;
    let mut explicit_repo = false;
    let mut head: Option<Vec<u8>> = None;
    let mut patch_id: Option<Vec<u8>> = None;
    let mut include_voided = false;
    let mut limit: Option<usize> = None;
    let mut as_json = false;

    let mut i = 0;
    while i < args.len() {
        let Some(consumed) = parse_repo_flag(args, &mut i, &mut selector, &mut explicit_repo)
        else {
            eprintln!("{VERDICTS_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        if consumed {
            i += 1;
            continue;
        }
        let Some(arg) = args.get(i).and_then(|v| v.to_str()) else {
            eprintln!("{VERDICTS_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        match arg {
            "--json" => as_json = true,
            "--include-voided" => include_voided = true,
            "--head" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|v| v.to_str()).and_then(decode_hex) else {
                    eprintln!("{VERDICTS_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                head = Some(val);
            }
            "--patch-id" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|v| v.to_str()).and_then(decode_hex) else {
                    eprintln!("{VERDICTS_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                patch_id = Some(val);
            }
            "--limit" => {
                i += 1;
                let Some(val) = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .and_then(|s| s.parse::<usize>().ok())
                    .filter(|&n| n > 0)
                else {
                    eprintln!("{VERDICTS_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                limit = Some(val);
            }
            _ => {
                eprintln!("{VERDICTS_USAGE}");
                return Ok(ExitCode::from(BAD_USAGE));
            }
        }
        i += 1;
    }

    let dir = doctor::store_dir()?;
    let ReadOpen::Opened { path, db } = open_ro_or_missing(&dir)? else {
        return Ok(print_missing_store(&Store::path_in(&dir), as_json));
    };
    let journal_target = resolve_target();
    let journal_state = match &journal_target {
        Some(target) => read_journal(&target.dir).ok(),
        None => None,
    };

    let Some(repo_id) = resolve_repo_selector(&db, &selector)? else {
        if as_json {
            println!(
                "{}",
                json!({
                    "store": path.to_string_lossy(),
                    "repo": null,
                    "verdicts": [],
                    "journal": journal_meta_json(journal_target.as_ref(), journal_state.as_ref()),
                })
            );
        } else {
            println!("repository not found in store");
        }
        return Ok(ExitCode::SUCCESS);
    };

    let verdicts = list_verdicts(
        &db,
        &VerdictFilter {
            repo: &repo_id,
            head: head.as_deref(),
            patch_id: patch_id.as_deref(),
            include_voided,
            limit,
        },
    )?;

    if as_json {
        let items: Vec<Json> = verdicts
            .iter()
            .map(|v| {
                json!({
                    "eventSeq": v.event_seq,
                    "id": v.id,
                    "repo": v.repo,
                    "at": v.at,
                    "branch": v.branch,
                    "pr": v.pr,
                    "head": v.head,
                    "patchId": v.patch_id,
                    "result": v.result,
                    "lane": v.lane,
                    "tier": v.tier,
                    "model": v.model,
                    "verifier": v.verifier,
                    "voidedBy": v.voided_by,
                    "journalMatch": verdict_matches_journal(v, journal_state.as_ref()),
                })
            })
            .collect();
        println!(
            "{}",
            json!({
                "store": path.to_string_lossy(),
                "repo": repo_id,
                "verdicts": items,
                "journal": journal_meta_json(journal_target.as_ref(), journal_state.as_ref()),
            })
        );
    } else if verdicts.is_empty() {
        println!("no matching verdicts");
    } else {
        let counted = journal_target.as_ref().is_some_and(|t| t.counted_by_gate);
        for v in &verdicts {
            let short_head = v.head.get(..12).unwrap_or(&v.head);
            let voided = if v.voided_by.is_some() {
                " [voided]"
            } else {
                ""
            };
            let journal_tag = if !verdict_matches_journal(v, journal_state.as_ref()) {
                ""
            } else if counted {
                " [journal]"
            } else {
                " [journal uncounted]"
            };
            println!(
                "{}  {}  {}  {}{}{}",
                v.id,
                v.result,
                short_head,
                v.lane.as_deref().unwrap_or("-"),
                voided,
                journal_tag
            );
        }
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_checks(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut selector = RepoSelector::CurrentDir;
    let mut explicit_repo = false;
    let mut tree: Option<Vec<u8>> = None;
    let mut head: Option<Vec<u8>> = None;
    let mut name: Option<String> = None;
    let mut limit: Option<usize> = None;
    let mut as_json = false;

    let mut i = 0;
    while i < args.len() {
        let Some(consumed) = parse_repo_flag(args, &mut i, &mut selector, &mut explicit_repo)
        else {
            eprintln!("{CHECKS_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        if consumed {
            i += 1;
            continue;
        }
        let Some(arg) = args.get(i).and_then(|v| v.to_str()) else {
            eprintln!("{CHECKS_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        match arg {
            "--json" => as_json = true,
            "--tree" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|v| v.to_str()).and_then(decode_hex) else {
                    eprintln!("{CHECKS_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                tree = Some(val);
            }
            "--head" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|v| v.to_str()).and_then(decode_hex) else {
                    eprintln!("{CHECKS_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                head = Some(val);
            }
            "--name" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|v| v.to_str()) else {
                    eprintln!("{CHECKS_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                name = Some(val.to_owned());
            }
            "--limit" => {
                i += 1;
                let Some(val) = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .and_then(|s| s.parse::<usize>().ok())
                    .filter(|&n| n > 0)
                else {
                    eprintln!("{CHECKS_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                limit = Some(val);
            }
            _ => {
                eprintln!("{CHECKS_USAGE}");
                return Ok(ExitCode::from(BAD_USAGE));
            }
        }
        i += 1;
    }

    let dir = doctor::store_dir()?;
    let ReadOpen::Opened { path, db } = open_ro_or_missing(&dir)? else {
        return Ok(print_missing_store(&Store::path_in(&dir), as_json));
    };
    let Some(repo_id) = resolve_repo_selector(&db, &selector)? else {
        if as_json {
            println!(
                "{}",
                json!({ "store": path.to_string_lossy(), "repo": null, "checks": [] })
            );
        } else {
            println!("repository not found in store");
        }
        return Ok(ExitCode::SUCCESS);
    };

    let checks = list_checks(
        &db,
        &CheckFilter {
            repo: &repo_id,
            tree: tree.as_deref(),
            head: head.as_deref(),
            name: name.as_deref(),
            limit,
        },
    )?;

    if as_json {
        let items: Vec<Json> = checks
            .iter()
            .map(|c| {
                json!({
                    "eventSeq": c.event_seq,
                    "id": c.id,
                    "repo": c.repo,
                    "at": c.at,
                    "branch": c.branch,
                    "head": c.head,
                    "tree": c.tree,
                    "name": c.name,
                    "exit": c.exit,
                    "durationMs": c.duration_ms,
                    "logDigest": c.log_digest,
                })
            })
            .collect();
        println!(
            "{}",
            json!({
                "store": path.to_string_lossy(),
                "repo": repo_id,
                "checks": items,
            })
        );
    } else if checks.is_empty() {
        println!("no matching check runs");
    } else {
        for c in &checks {
            let exit_label = c
                .exit
                .map_or_else(|| "-".to_owned(), |code| format!("exit={code}"));
            let dur_label = c
                .duration_ms
                .map_or_else(|| "-".to_owned(), |ms| format!("{ms}ms"));
            println!("{}  {}  {}  {}", c.id, c.name, exit_label, dur_label);
        }
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_decisions(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut selector = RepoSelector::CurrentDir;
    let mut explicit_repo = false;
    let mut kind: Option<String> = None;
    let mut include_superseded = false;
    let mut limit: Option<usize> = None;
    let mut as_json = false;

    let mut i = 0;
    while i < args.len() {
        let Some(consumed) = parse_repo_flag(args, &mut i, &mut selector, &mut explicit_repo)
        else {
            eprintln!("{DECISIONS_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        if consumed {
            i += 1;
            continue;
        }
        let Some(arg) = args.get(i).and_then(|v| v.to_str()) else {
            eprintln!("{DECISIONS_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        match arg {
            "--json" => as_json = true,
            "--include-superseded" => include_superseded = true,
            "--kind" => {
                i += 1;
                let Some(val) = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .filter(|s| matches!(*s, "decision" | "ruling"))
                else {
                    eprintln!("{DECISIONS_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                kind = Some(val.to_owned());
            }
            "--limit" => {
                i += 1;
                let Some(val) = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .and_then(|s| s.parse::<usize>().ok())
                    .filter(|&n| n > 0)
                else {
                    eprintln!("{DECISIONS_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                limit = Some(val);
            }
            _ => {
                eprintln!("{DECISIONS_USAGE}");
                return Ok(ExitCode::from(BAD_USAGE));
            }
        }
        i += 1;
    }

    let dir = doctor::store_dir()?;
    let ReadOpen::Opened { path, db } = open_ro_or_missing(&dir)? else {
        return Ok(print_missing_store(&Store::path_in(&dir), as_json));
    };
    let Some(repo_id) = resolve_repo_selector(&db, &selector)? else {
        if as_json {
            println!(
                "{}",
                json!({ "store": path.to_string_lossy(), "repo": null, "decisions": [] })
            );
        } else {
            println!("repository not found in store");
        }
        return Ok(ExitCode::SUCCESS);
    };

    let decisions = list_decisions(
        &db,
        &DecisionFilter {
            repo: &repo_id,
            kind: kind.as_deref(),
            include_superseded,
            limit,
        },
    )?;

    if as_json {
        let items: Vec<Json> = decisions
            .iter()
            .map(|d| {
                json!({
                    "eventSeq": d.event_seq,
                    "id": d.id,
                    "repo": d.repo,
                    "at": d.at,
                    "branch": d.branch,
                    "thread": d.thread,
                    "kind": d.kind,
                    "text": d.text,
                    "supersededBy": d.superseded_by,
                })
            })
            .collect();
        println!(
            "{}",
            json!({
                "store": path.to_string_lossy(),
                "repo": repo_id,
                "decisions": items,
            })
        );
    } else if decisions.is_empty() {
        println!("no matching decisions");
    } else {
        for d in &decisions {
            let sup = if d.superseded_by.is_some() {
                " [superseded]"
            } else {
                ""
            };
            println!("{}  [{}]{}  {}", d.id, d.kind, sup, d.text);
        }
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_search(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut query: Option<String> = None;
    let mut selector = RepoSelector::CurrentDir;
    let mut explicit_repo = false;
    let mut kind: Option<String> = None;
    let mut raw_fts = false;
    let mut limit: Option<usize> = None;
    let mut as_json = false;

    let mut i = 0;
    while i < args.len() {
        let Some(consumed) = parse_repo_flag(args, &mut i, &mut selector, &mut explicit_repo)
        else {
            eprintln!("{SEARCH_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        if consumed {
            i += 1;
            continue;
        }
        let Some(arg) = args.get(i).and_then(|v| v.to_str()) else {
            eprintln!("{SEARCH_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        match arg {
            "--json" => as_json = true,
            "--fts" => raw_fts = true,
            "--kind" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|v| v.to_str()) else {
                    eprintln!("{SEARCH_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                kind = Some(val.to_owned());
            }
            "--limit" => {
                i += 1;
                let Some(val) = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .and_then(|s| s.parse::<usize>().ok())
                    .filter(|&n| n > 0)
                else {
                    eprintln!("{SEARCH_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                limit = Some(val);
            }
            other if !other.starts_with('-') && query.is_none() => {
                query = Some(other.to_owned());
            }
            _ => {
                eprintln!("{SEARCH_USAGE}");
                return Ok(ExitCode::from(BAD_USAGE));
            }
        }
        i += 1;
    }

    let Some(query) = query else {
        eprintln!("{SEARCH_USAGE}");
        return Ok(ExitCode::from(BAD_USAGE));
    };

    let dir = doctor::store_dir()?;
    let ReadOpen::Opened { path, db } = open_ro_or_missing(&dir)? else {
        return Ok(print_missing_store(&Store::path_in(&dir), as_json));
    };
    let repo_filter = if explicit_repo {
        let Some(repo_id) = resolve_repo_selector(&db, &selector)? else {
            if as_json {
                println!(
                    "{}",
                    json!({ "store": path.to_string_lossy(), "query": query, "repo": null, "hits": [] })
                );
            } else {
                println!("repository not found in store");
            }
            return Ok(ExitCode::SUCCESS);
        };
        Some(repo_id)
    } else {
        None
    };

    let hits = search_store(
        &db,
        &SearchFilter {
            query: &query,
            repo: repo_filter.as_deref(),
            kind: kind.as_deref(),
            raw_fts,
            limit,
        },
    )?;

    if as_json {
        let items: Vec<Json> = hits
            .iter()
            .map(|h| {
                json!({
                    "repo": h.repo,
                    "thread": h.thread,
                    "kind": h.kind,
                    "ref": h.reference,
                    "score": h.score,
                    "text": h.text,
                    "eventId": h.event_id,
                    "at": h.at,
                    "supersededBy": h.superseded_by,
                })
            })
            .collect();
        println!(
            "{}",
            json!({
                "store": path.to_string_lossy(),
                "query": query,
                "repo": repo_filter,
                "hits": items,
            })
        );
    } else if hits.is_empty() {
        println!("no search hits");
    } else {
        for h in &hits {
            let label = h.event_id.as_deref().unwrap_or(&h.reference);
            let body = h.text.as_deref().unwrap_or("");
            println!("{label}  [{}]  {body}", h.kind);
        }
    }
    Ok(ExitCode::SUCCESS)
}

pub fn run_prune(args: &[OsString]) -> Result<ExitCode, Failure> {
    let mut before_days: Option<u64> = None;
    let mut selector = RepoSelector::CurrentDir;
    let mut explicit_repo = false;
    let mut dry_run = false;
    let mut as_json = false;

    let mut i = 0;
    while i < args.len() {
        let Some(consumed) = parse_repo_flag(args, &mut i, &mut selector, &mut explicit_repo)
        else {
            eprintln!("{PRUNE_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        if consumed {
            i += 1;
            continue;
        }
        let Some(arg) = args.get(i).and_then(|v| v.to_str()) else {
            eprintln!("{PRUNE_USAGE}");
            return Ok(ExitCode::from(BAD_USAGE));
        };
        match arg {
            "--json" => as_json = true,
            "--dry-run" => dry_run = true,
            "--before-days" => {
                i += 1;
                let Some(val) = args
                    .get(i)
                    .and_then(|v| v.to_str())
                    .and_then(|s| s.parse::<u64>().ok())
                else {
                    eprintln!("{PRUNE_USAGE}");
                    return Ok(ExitCode::from(BAD_USAGE));
                };
                before_days = Some(val);
            }
            _ => {
                eprintln!("{PRUNE_USAGE}");
                return Ok(ExitCode::from(BAD_USAGE));
            }
        }
        i += 1;
    }

    let Some(days) = before_days else {
        eprintln!("{PRUNE_USAGE}");
        return Ok(ExitCode::from(BAD_USAGE));
    };
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0);
    let offset_ms = i64::try_from(days)
        .unwrap_or(i64::MAX)
        .saturating_mul(DAY_MS);
    let cutoff_ms = now_ms.saturating_sub(offset_ms);

    let dir = doctor::store_dir()?;
    if dry_run {
        let ReadOpen::Opened { path, db } = open_ro_or_missing(&dir)? else {
            return Ok(print_missing_store(&Store::path_in(&dir), as_json));
        };
        let repo_filter = if explicit_repo {
            let Some(id) = resolve_repo_selector(&db, &selector)? else {
                if as_json {
                    println!(
                        "{}",
                        json!({
                            "store": path.to_string_lossy(),
                            "repo": null,
                            "dryRun": true,
                            "beforeDays": days,
                            "cutoffMs": cutoff_ms,
                            "matchedRows": 0,
                            "bytesReclaimed": 0,
                        })
                    );
                } else {
                    println!("repository not found in store");
                }
                return Ok(ExitCode::SUCCESS);
            };
            Some(id)
        } else {
            None
        };
        let report = preview_prune_old_checks(&db, repo_filter.as_deref(), cutoff_ms)?;
        print_prune_report(
            &path,
            repo_filter.as_deref(),
            days,
            cutoff_ms,
            report,
            as_json,
        );
        return Ok(ExitCode::SUCCESS);
    }

    let mut store = Store::open(&dir)?;
    let repo_filter = if explicit_repo {
        let Some(id) = resolve_repo_selector(store.connection(), &selector)? else {
            if as_json {
                println!(
                    "{}",
                    json!({
                        "store": store.path().to_string_lossy(),
                        "repo": null,
                        "dryRun": false,
                        "beforeDays": days,
                        "cutoffMs": cutoff_ms,
                        "matchedRows": 0,
                        "bytesReclaimed": 0,
                    })
                );
            } else {
                println!("repository not found in store");
            }
            return Ok(ExitCode::SUCCESS);
        };
        Some(id)
    } else {
        None
    };
    let report = prune_old_checks(&mut store, repo_filter.as_deref(), cutoff_ms, false)?;
    print_prune_report(
        store.path(),
        repo_filter.as_deref(),
        days,
        cutoff_ms,
        report,
        as_json,
    );
    Ok(ExitCode::SUCCESS)
}

fn print_prune_report(
    path: &Path,
    repo: Option<&str>,
    days: u64,
    cutoff_ms: i64,
    report: wk_store::query::PruneReport,
    as_json: bool,
) {
    if as_json {
        println!(
            "{}",
            json!({
                "store": path.to_string_lossy(),
                "repo": repo,
                "dryRun": report.dry_run,
                "beforeDays": days,
                "cutoffMs": cutoff_ms,
                "matchedRows": report.matched_rows,
                "bytesReclaimed": report.bytes_reclaimed,
            })
        );
    } else if report.dry_run {
        println!(
            "dry-run      {} check row(s) ({} bytes) older than {} day(s)",
            report.matched_rows, report.bytes_reclaimed, days
        );
    } else {
        println!(
            "pruned       {} check row(s) ({} bytes) older than {} day(s)",
            report.matched_rows, report.bytes_reclaimed, days
        );
    }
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
    let ReadOpen::Opened { db, .. } = open_ro_or_missing(&dir)? else {
        return Ok(print_missing_store(&Store::path_in(&dir), as_json));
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

fn journal_meta_json(target: Option<&JournalTarget>, state: Option<&JournalState>) -> Json {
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
        (None, _) => Json::Null,
    }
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
