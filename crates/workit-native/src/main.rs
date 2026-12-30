//! `workit-native`: answers the hook calls no gate can care about, and holds
//! the per-user store and the operational verbs (docs/agents/native.md).

mod check_cli;
mod doctor;
mod forge_cli;
mod gc_cli;
mod hook;
mod hook_state;
mod procs_cli;
mod shell_state;
mod store_cli;
mod store_doctor;
mod store_probe;

use std::ffi::OsString;
use std::path::Path;
use std::process::ExitCode;

type Failure = Box<dyn std::error::Error>;

const USAGE: &str = "usage: workit-native --version
       workit-native doctor             this system, and where the store would be
       workit-native hook prefilter [--host claude-code|codex|antigravity] [--json] [--late]
                                        input-capped pure pre-filter: 0 fast-allow, 4 runtime, 5 late-deny
       workit-native hook run [--host claude-code|codex|antigravity] [--check-only] [--json] [-- <fallback...>]
                                        full fast-path hook launcher with optional runtime handoff
       workit-native hook words [--dialect posix|powershell] [--spans] [--budget N] [--max-bytes N]
                                        tokenize a shell command on stdin and print JSON segments
       workit-native hook judge [--dialect posix|powershell] [--max-bytes N]
                                        evaluate pure delivery-verb, bypass, user-only and prefilter judges
       workit-native store doctor [--json]
                                        the user's store: 0 healthy, 1 a problem, 3 none yet
       workit-native store import [--repo <dir>] [--scope <name>] [--json]
                                        incrementally import a checkout or ledger file into the store
       workit-native store repos [--json]
                                        list repositories known to the store
       workit-native store list [--repo <dir> | --repo-id <id>] [--branch <name>] [--type <t>] [--pr <n>] [--fanout <id>] [--head <hex>] [--all] [--limit <n>] [--json]
                                        query indexed ledger events newest first
       workit-native store verdicts [--repo <dir> | --repo-id <id>] [--head <hex>] [--patch-id <hex>] [--include-voided] [--limit <n>] [--json]
                                        query projected verdicts newest first (with gate-journal match)
       workit-native store checks [--repo <dir> | --repo-id <id>] [--tree <hex>] [--head <hex>] [--name <n>] [--limit <n>] [--json]
                                        query projected check runs newest first
       workit-native store decisions [--repo <dir> | --repo-id <id>] [--kind decision|ruling] [--include-superseded] [--limit <n>] [--json]
                                        query projected decisions and rulings newest first
       workit-native store search <query> [--repo <dir> | --repo-id <id>] [--kind <k>] [--fts] [--limit <n>] [--json]
                                        full-text search indexed decisions and rulings
       workit-native store prune --before-days <n> [--repo <dir> | --repo-id <id>] [--dry-run] [--json]
                                        null out old check event payloads while preserving hash chains
       workit-native store stats [--json]
                                        report indexed counts, file sizes, and latest imported row
       workit-native store backup <dest> [--json]
                                        copy the live store via VACUUM INTO without -wal/-shm
       workit-native store journal [--json]
                                        inspect and verify the append-only gate journal
       workit-native ps [--all] [--json]
                                        list and settle registered background processes from threads.db
       workit-native stop <id>... | --session <s> | --within <dir> [--reason <why>] [--grace-ms <n>] [--json]
                                        stop registered non-docker background processes (exit 4 for docker/--orphans/--idle)
       workit-native gc --store|--markers [--apply | --dry-run] [--repo <dir>] [--now-ms <ms>] [--json]
                                        prune per-clone store.db blobs/tasks or expired per-user/hook markers
       workit-native check --list [--cwd <dir>] [--json]
       workit-native check <name> | [--name <n>] [--shell] [--no-lease --reason <why>] [--timeout <s>] [--no-record] [--full] [--json] -- <cmd...>
                                        load check config or run light/ad-hoc checks (exit 4 for a heavy lease, or without --no-record: only the runtime records)
       workit-native pr status [--pr <n> | --branch <b>] [--cwd <dir>] [--repo <owner/name>] [--no-behind] [--json]
                                        query GitHub PR status, checks, threads, blockers, next, and babysit (exit 4 for non-GitHub)
       workit-native ci wait [--pr <n> | --branch <b> | --ref <b>] [--head <sha>] [--timeout <dur>] [--interval <dur>] [--grace <dur>] [--json]
                                        poll GitHub PR or branch checks with deterministic backoff (0 pass, 1 fail, 3 blocked, 4 pending/runtime)
       workit-native store-probe <dir>  write a throwaway SQLite store in <dir>, print times as JSON";

const fn resolve_version(
    override_ver: Option<&'static str>,
    pkg_ver: &'static str,
) -> &'static str {
    match override_ver {
        Some(value) if !value.is_empty() => value,
        _ => pkg_ver,
    }
}

pub(crate) const fn version() -> &'static str {
    resolve_version(
        option_env!("WORKIT_NATIVE_VERSION"),
        env!("CARGO_PKG_VERSION"),
    )
}

fn main() -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let words: Vec<&str> = args
        .iter()
        .map(|arg| arg.to_str().unwrap_or_default())
        .collect();
    let done = match (words.as_slice(), args.get(1)) {
        (["--version"], _) => {
            println!("workit-native {}", version());
            Ok(ExitCode::SUCCESS)
        }
        (["doctor"], _) => doctor::run().map(code),
        (["hook", "prefilter", rest @ ..], _) => hook::run_prefilter(rest),
        (["hook", "run", ..], _) => hook::run_launcher(args.get(2..).unwrap_or_default()),
        (["hook", "words", rest @ ..], _) => hook::run_words(rest),
        (["hook", "judge", rest @ ..], _) => hook::run_judge(rest),
        (["store", "doctor"], _) => store_doctor::run(false),
        (["store", "doctor", "--json"], _) => store_doctor::run(true),
        (["store", "import", ..], _) => store_cli::run_import(args.get(2..).unwrap_or_default()),
        (["store", "repos", ..], _) => store_cli::run_repos(args.get(2..).unwrap_or_default()),
        (["store", "list", ..], _) => store_cli::run_list(args.get(2..).unwrap_or_default()),
        (["store", "verdicts", ..], _) => {
            store_cli::run_verdicts(args.get(2..).unwrap_or_default())
        }
        (["store", "checks", ..], _) => store_cli::run_checks(args.get(2..).unwrap_or_default()),
        (["store", "decisions", ..], _) => {
            store_cli::run_decisions(args.get(2..).unwrap_or_default())
        }
        (["store", "search", ..], _) => store_cli::run_search(args.get(2..).unwrap_or_default()),
        (["store", "prune", ..], _) => store_cli::run_prune(args.get(2..).unwrap_or_default()),
        (["store", "stats", ..], _) => store_cli::run_stats(args.get(2..).unwrap_or_default()),
        (["store", "backup", ..], _) => store_cli::run_backup(args.get(2..).unwrap_or_default()),
        (["store", "journal", ..], _) => store_cli::run_journal(args.get(2..).unwrap_or_default()),
        (["ps", ..], _) => procs_cli::run_ps(args.get(1..).unwrap_or_default()),
        (["stop", ..], _) => procs_cli::run_stop(args.get(1..).unwrap_or_default()),
        (["gc", ..], _) => gc_cli::run(args.get(1..).unwrap_or_default()),
        (["check", ..], _) => check_cli::run(args.get(1..).unwrap_or_default()),
        (["pr", "status", ..], _) => forge_cli::run_pr_status(args.get(2..).unwrap_or_default()),
        (["ci", "wait", ..], _) => forge_cli::run_ci_wait(args.get(2..).unwrap_or_default()),
        (["store-probe", _], Some(dir)) => store_probe::run(Path::new(dir)).map(code),
        ([store_probe::WRITER, _], Some(database)) => {
            store_probe::write_until_killed(Path::new(database)).map(|()| ExitCode::SUCCESS)
        }
        _ => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    done.unwrap_or_else(|error| {
        eprintln!("workit-native: {error}");
        ExitCode::FAILURE
    })
}

fn code(healthy: bool) -> ExitCode {
    if healthy {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::resolve_version;

    #[test]
    fn release_version_env_overrides_cargo_pkg_version() {
        assert_eq!(resolve_version(Some("5.0.1"), "0.0.0"), "5.0.1");
        assert_eq!(resolve_version(Some(""), "0.0.0"), "0.0.0");
        assert_eq!(resolve_version(None, "0.0.0"), "0.0.0");
    }
}
