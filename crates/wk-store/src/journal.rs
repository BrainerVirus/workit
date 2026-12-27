//! Append-only gate journal under `gate_dir` (docs/specs/store.md, #1254).
//!
//! When `WORKIT_STORE_DIR` is unset, entries are always appended under the OS
//! account record's default store directory (`gate_dir`), ignoring `HOME`,
//! `USERPROFILE`, `XDG_DATA_HOME`, and `LOCALAPPDATA`. When `WORKIT_STORE_DIR`
//! is set, the journal stays inside that directory and `counted_by_gate` is
//! `false` so tests and throwaway containers never write into the user's real
//! gate record.

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use wk_core::sha256;
use wk_core::store_dir::{Platform, gate_dir};

use crate::account_home::account_home;
use crate::{StoreError, Why};

/// Filename inside the store/gate directory.
pub const JOURNAL_FILE: &str = "gate-journal.jsonl";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalTarget {
    pub dir: PathBuf,
    pub counted_by_gate: bool,
}

impl JournalTarget {
    #[must_use]
    pub fn file_path(&self) -> PathBuf {
        self.dir.join(JOURNAL_FILE)
    }
}

#[must_use]
pub fn resolve_target_with(
    platform: Platform,
    env: impl Fn(&str) -> Option<OsString>,
    account_home_dir: Option<&Path>,
) -> Option<JournalTarget> {
    if let Some(dir) = env("WORKIT_STORE_DIR").filter(|v| !v.is_empty()) {
        return Some(JournalTarget {
            dir: PathBuf::from(dir),
            counted_by_gate: false,
        });
    }
    let home = account_home_dir?;
    let dir = gate_dir(platform, home)?;
    Some(JournalTarget {
        dir,
        counted_by_gate: true,
    })
}

#[must_use]
pub fn resolve_target() -> Option<JournalTarget> {
    let home = account_home();
    resolve_target_with(Platform::CURRENT, |k| std::env::var_os(k), home.as_deref())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateRecord {
    pub kind: String,
    pub id: String,
    pub at: String,
    pub repo: Option<String>,
    pub head: Option<String>,
    pub result: Option<String>,
    pub target: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GateEntry {
    pub seq: u64,
    pub record: GateRecord,
    pub prev_hash: Option<String>,
    pub row_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppendReceipt {
    pub path: PathBuf,
    pub seq: u64,
    pub row_hash: String,
    pub counted_by_gate: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalState {
    pub entries: Vec<GateEntry>,
    pub chain_ok: bool,
    pub damaged_lines: usize,
}

impl JournalState {
    #[must_use]
    pub fn active_verdict(&self, repo: &str, head: &str) -> Option<&GateEntry> {
        if !self.chain_ok {
            return None;
        }
        let voided: HashSet<&str> = self
            .entries
            .iter()
            .filter(|e| e.record.kind == "verdict.voided")
            .filter_map(|e| e.record.target.as_deref())
            .collect();
        self.entries.iter().rev().find(|e| {
            e.record.kind == "verdict"
                && e.record.repo.as_deref() == Some(repo)
                && e.record.head.as_deref() == Some(head)
                && !voided.contains(e.record.id.as_str())
        })
    }
}

/// Appends one hash-chained entry to `target`'s journal file under an
/// exclusive file lock.
///
/// # Errors
/// Fails when the directory/file is exposed, a symlink, unreadable, or cannot
/// be written or synced.
pub fn append_entry(
    target: &JournalTarget,
    record: &GateRecord,
) -> Result<AppendReceipt, StoreError> {
    let path = target.file_path();
    let run = || -> Result<AppendReceipt, Why> {
        create_private_dir(&target.dir)?;
        check_private_if_exists(&path)?;
        let mut file = open_private_rw(&path)?;
        file.lock()?;

        let mut existing = Vec::new();
        file.read_to_end(&mut existing)?;
        let (last_seq, prev_hash) = tail_anchor(&existing);
        let seq = last_seq + 1;
        let payload = canonical_payload(seq, record, prev_hash.as_deref());
        let row_hash = sha256::hex(payload.as_bytes());
        let line_value = json!({
            "v": 1,
            "seq": seq,
            "kind": record.kind,
            "id": record.id,
            "at": record.at,
            "repo": record.repo,
            "head": record.head,
            "result": record.result,
            "target": record.target,
            "prevHash": prev_hash,
            "rowHash": row_hash,
        });
        let mut line = line_value.to_string();
        line.push('\n');
        file.write_all(line.as_bytes())?;
        file.sync_data()?;
        Ok(AppendReceipt {
            path: path.clone(),
            seq,
            row_hash,
            counted_by_gate: target.counted_by_gate,
        })
    };
    run().map_err(|why| StoreError { path, why })
}

/// Reads and verifies the gate journal inside `dir`. A missing file returns an
/// empty, intact journal.
///
/// # Errors
/// Fails when the file is a symlink, exposed, or unreadable.
pub fn read_journal(dir: &Path) -> Result<JournalState, StoreError> {
    let path = dir.join(JOURNAL_FILE);
    let run = || -> Result<JournalState, Why> {
        if !check_private_if_exists(&path)? {
            return Ok(JournalState {
                entries: Vec::new(),
                chain_ok: true,
                damaged_lines: 0,
            });
        }
        let bytes = fs::read(&path)?;
        Ok(parse_and_verify(&bytes))
    };
    run().map_err(|why| StoreError { path, why })
}

fn canonical_payload(seq: u64, record: &GateRecord, prev_hash: Option<&str>) -> String {
    json!({
        "v": 1,
        "seq": seq,
        "kind": record.kind,
        "id": record.id,
        "at": record.at,
        "repo": record.repo,
        "head": record.head,
        "result": record.result,
        "target": record.target,
        "prevHash": prev_hash,
    })
    .to_string()
}

fn tail_anchor(bytes: &[u8]) -> (u64, Option<String>) {
    let mut last_seq = 0u64;
    let mut last_hash = None;
    for raw in bytes.split(|&b| b == b'\n') {
        let line = raw.strip_suffix(b"\r").unwrap_or(raw);
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        last_hash = Some(sha256::hex(line));
        if let Ok(val) = serde_json::from_slice::<Value>(line)
            && let Some(seq) = val.get("seq").and_then(Value::as_u64)
        {
            last_seq = seq;
        } else {
            last_seq += 1;
        }
    }
    (last_seq, last_hash)
}

fn parse_and_verify(bytes: &[u8]) -> JournalState {
    let mut entries = Vec::new();
    let mut expected_prev: Option<String> = None;
    let mut chain_ok = true;
    let mut damaged_lines = 0usize;

    for raw in bytes.split(|&b| b == b'\n') {
        let line = raw.strip_suffix(b"\r").unwrap_or(raw);
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let line_digest = sha256::hex(line);
        let parsed: Result<Value, _> = serde_json::from_slice(line);
        let Ok(val) = parsed else {
            chain_ok = false;
            damaged_lines += 1;
            expected_prev = Some(line_digest);
            continue;
        };
        let (Some(seq), Some(kind), Some(id), Some(at), Some(row_hash)) = (
            val.get("seq").and_then(Value::as_u64),
            val.get("kind").and_then(Value::as_str),
            val.get("id").and_then(Value::as_str),
            val.get("at").and_then(Value::as_str),
            val.get("rowHash").and_then(Value::as_str),
        ) else {
            chain_ok = false;
            damaged_lines += 1;
            expected_prev = Some(line_digest);
            continue;
        };
        let prev_hash = val
            .get("prevHash")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let record = GateRecord {
            kind: kind.to_owned(),
            id: id.to_owned(),
            at: at.to_owned(),
            repo: val
                .get("repo")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            head: val
                .get("head")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            result: val
                .get("result")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            target: val
                .get("target")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
        };
        let expected_row =
            sha256::hex(canonical_payload(seq, &record, prev_hash.as_deref()).as_bytes());
        if prev_hash != expected_prev || row_hash != expected_row {
            chain_ok = false;
        }
        entries.push(GateEntry {
            seq,
            record,
            prev_hash,
            row_hash: row_hash.to_owned(),
        });
        expected_prev = Some(line_digest);
    }

    JournalState {
        entries,
        chain_ok,
        damaged_lines,
    }
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

fn check_private_if_exists(path: &Path) -> Result<bool, Why> {
    let meta = match fs::symlink_metadata(path) {
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(false),
        other => other?,
    };
    if !meta.is_file() {
        return Err(Why::NotAFile(path.to_path_buf()));
    }
    #[cfg(unix)]
    {
        let mode = std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o777;
        if mode & 0o077 != 0 {
            return Err(Why::Exposed(path.to_path_buf(), mode));
        }
    }
    Ok(true)
}

fn open_private_rw(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true).append(true).create(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    opts.open(path)
}
