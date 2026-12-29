//! `workit-native`: proves that a Rust binary with its own SQLite reaches and
//! runs on every system Workit supports. No product path calls it.

mod doctor;
mod hook;
mod hook_state;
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
       workit-native store backup <dest> [--json]
                                        copy the live store via VACUUM INTO without -wal/-shm
       workit-native store journal [--json]
                                        inspect and verify the append-only gate journal
       workit-native store ledger [list] [--repo <dir>] [--all] [--kind <k>] [--branch <b>] [--pr <n>] [--last <n>] [--json]
                                        query indexed ledger events newest-first
       workit-native store verdicts [--repo <dir>] [--all] [--head <sha>] [--pr <n>] [--last <n>] [--json]
                                        query projected verdicts and gate-journal matches
       workit-native store stats [--json]
                                        report indexed counts, file sizes, and latest imported row
       workit-native store-probe <dir>  write a throwaway SQLite store in <dir>, print times as JSON";

fn main() -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let words: Vec<&str> = args
        .iter()
        .map(|arg| arg.to_str().unwrap_or_default())
        .collect();
    let done = match (words.as_slice(), args.get(1)) {
        (["--version"], _) => {
            println!("workit-native {}", env!("CARGO_PKG_VERSION"));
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
        (["store", "backup", ..], _) => store_cli::run_backup(args.get(2..).unwrap_or_default()),
        (["store", "journal", ..], _) => store_cli::run_journal(args.get(2..).unwrap_or_default()),
        (["store", "ledger", ..], _) => store_cli::run_ledger(args.get(2..).unwrap_or_default()),
        (["store", "verdicts", ..], _) => {
            store_cli::run_verdicts(args.get(2..).unwrap_or_default())
        }
        (["store", "stats", ..], _) => store_cli::run_stats(args.get(2..).unwrap_or_default()),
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
