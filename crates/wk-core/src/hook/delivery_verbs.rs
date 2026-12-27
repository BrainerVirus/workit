//! Pure delivery-verb, bypass-flag, user-only, and asked-verb rules (#1254).
//!
//! Mirrors `packages/workit-core/src/hooks/delivery-verbs.ts` on top of
//! `shell_words` and `shell_wrappers`, with zero I/O and zero dependencies.

use crate::hook::prefilter::{has_ascii_word, may_run_user_only};
use crate::hook::shell_words::{SegmentOptions, ShellDialect, segments_of};
use crate::hook::shell_wrappers::MAX_SCRIPT_DEPTH;

pub const WORKIT_ALLOWED_VERBS: &[&str] = &[
    "git",
    "pr",
    "ci",
    "stack",
    "release",
    "task",
    "ledger",
    "finding",
    "decision",
    "worker",
    "verify-delivery",
    "doctor",
    "help",
    "ps",
    "stop",
    "away",
];

pub const WORKIT_BYPASS_FLAGS: &[&str] = &["--unverified", "--overwrite-unintegrated"];

pub const WORKIT_USER_ONLY: &[&[&str]] = &[
    &["release", "notes", "approve"],
    &["grant", "set"],
    &["grant", "raise"],
    &["ledger", "void"],
    &["approve"],
    &["setup"],
    &["uninstall"],
    &["install"],
    &["workspace", "seal"],
];

pub const WORKIT_ASKED_VERBS: &[&str] = &["feedback"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScriptDepthError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AskedCall {
    pub verb: &'static str,
    pub plain: bool,
}

#[must_use]
pub fn is_workit_word(word: &str) -> bool {
    if let Some(after_pkg) = word.strip_prefix("@workit-dev/cli") {
        if after_pkg.is_empty() {
            return true;
        }
        if let Some(ver) = after_pkg.strip_prefix('@') {
            return !ver.is_empty()
                && ver
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
        }
        return false;
    }
    matches!(
        word.rsplit(['/', '\\']).next(),
        Some("workit" | "workit-cli")
    )
}

#[must_use]
pub fn unwrapped(words: &[String]) -> &[String] {
    let mut at = 0usize;
    loop {
        let Some(word) = words.get(at) else {
            return &[];
        };
        if is_simple_assignment(word) {
            at += 1;
            continue;
        }
        let name = word.rsplit('/').next().unwrap_or("");
        if matches!(
            name,
            "env" | "sudo" | "nohup" | "command" | "timeout" | "nice" | "exec"
        ) {
            at += 1;
            while let Some(opt) = words.get(at)
                && opt.starts_with('-')
            {
                at += if is_valued_wrapper_opt(opt) { 2 } else { 1 };
            }
            if name == "timeout" && words.get(at).is_some() {
                at += 1;
            }
        } else {
            return words.get(at..).unwrap_or(&[]);
        }
    }
}

#[must_use]
pub fn shell_script(all: &[String]) -> Option<String> {
    let words = unwrapped(all);
    let name = words.first()?.rsplit('/').next().unwrap_or("");
    if name == "eval" {
        let joined = words.get(1..).unwrap_or(&[]).join(" ");
        return (!joined.is_empty()).then_some(joined);
    }
    if !matches!(name, "sh" | "bash" | "zsh" | "dash" | "ksh") {
        return None;
    }
    let flag = words
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, w)| is_shell_c_flag(w))
        .map(|(i, _)| i)?;
    let target_idx = if words.get(flag + 1).map(String::as_str) == Some("--") {
        flag + 2
    } else {
        flag + 1
    };
    words.get(target_idx).cloned()
}

#[must_use]
pub fn is_allowed_workit_call(words: &[String], expands: &[usize]) -> bool {
    if words.first().map(String::as_str) != Some("workit") {
        return false;
    }
    let mut at = 1usize;
    loop {
        match words.get(at).map(String::as_str) {
            Some("--json") => at += 1,
            Some("--cwd") => at += 2,
            Some(w) if w.starts_with("--cwd=") => at += 1,
            _ => break,
        }
    }
    let Some(verb) = words.get(at).map(String::as_str) else {
        return false;
    };
    if verb == "--version" {
        return at + 1 == words.len();
    }
    if !WORKIT_ALLOWED_VERBS.contains(&verb) {
        return false;
    }
    let limit = words.iter().position(|w| w == "--").unwrap_or(words.len());
    let call = words.get(at..limit).unwrap_or(&[]);
    if WORKIT_USER_ONLY
        .iter()
        .any(|needle| has_words_in_order(call, needle))
    {
        return false;
    }
    let prefix = words.get(..limit).unwrap_or(&[]);
    !prefix.iter().any(|w| is_bypass(w)) && !expands.iter().any(|&idx| idx < limit)
}

#[must_use]
pub fn workit_bypass_flag(command: &str, dialect: ShellDialect) -> Option<String> {
    for segment in segments_of(command, dialect, SegmentOptions::default()) {
        if segment.unanalyzable.is_some() {
            let text: String = command
                .chars()
                .filter(|c| !matches!(c, '\'' | '"' | '\\' | '`'))
                .collect();
            if !has_ascii_word(&text, "workit", false) {
                return None;
            }
            let found = WORKIT_BYPASS_FLAGS
                .iter()
                .copied()
                .find(|flag| text.contains(flag))?;
            return Some(bypass_reason(found));
        }
        let Some(start) = segment.words.iter().position(|w| is_workit_word(w)) else {
            continue;
        };
        let words = segment.words.get(start + 1..).unwrap_or(&[]);
        let end = words.iter().position(|w| w == "--").unwrap_or(words.len());
        let before = words.get(..end).unwrap_or(&[]);
        if let Some(flag) = before.iter().find(|w| is_bypass(w)) {
            let base = flag.split('=').next().unwrap_or(flag);
            return Some(bypass_reason(base));
        }
    }
    None
}

#[must_use]
pub fn user_only_workit_call(
    command: &str,
    dialect: ShellDialect,
) -> Option<&'static [&'static str]> {
    if !may_run_user_only(command) {
        return None;
    }
    for segment in segments_of(command, dialect, SegmentOptions::default()) {
        if segment.unanalyzable.is_some() {
            continue;
        }
        let Some(start) = segment.words.iter().position(|w| is_workit_word(w)) else {
            continue;
        };
        let words = segment.words.get(start + 1..).unwrap_or(&[]);
        let end = words.iter().position(|w| w == "--").unwrap_or(words.len());
        let args = words.get(..end).unwrap_or(&[]);
        let at = verb_at(args);
        let call = args.get(at..).unwrap_or(&[]);
        let Some(first) = call.first().map(String::as_str) else {
            continue;
        };
        let found = WORKIT_USER_ONLY.iter().copied().find(|needle| {
            needle.first().copied() == Some(first) && has_words_in_order(call, needle)
        });
        if let Some(needle) = found
            && !help_only(call, needle)
        {
            return Some(needle);
        }
    }
    None
}

/// Returns the asked verb (`WORKIT_ASKED_VERBS`) a Workit call runs, following
/// nested `bash -c`, `eval`, and command substitutions up to `MAX_SCRIPT_DEPTH`.
///
/// # Errors
/// Returns [`ScriptDepthError`] when nested scripts exceed `MAX_SCRIPT_DEPTH`.
pub fn asked_workit_call(
    command: &str,
    dialect: ShellDialect,
) -> Result<Option<AskedCall>, ScriptDepthError> {
    asked_workit_call_at(command, dialect, 0)
}

fn asked_workit_call_at(
    command: &str,
    dialect: ShellDialect,
    depth: usize,
) -> Result<Option<AskedCall>, ScriptDepthError> {
    if !may_run_user_only(command) {
        return Ok(None);
    }
    for segment in segments_of(command, dialect, SegmentOptions::default()) {
        if segment.unanalyzable.is_some() {
            continue;
        }
        let script = shell_script(&segment.words);
        let has_inners = script.is_some() || !segment.subs.is_empty();
        if has_inners && depth >= MAX_SCRIPT_DEPTH {
            return Err(ScriptDepthError);
        }
        if let Some(inner) = script
            && let Some(found) = asked_workit_call_at(&inner, ShellDialect::Posix, depth + 1)?
        {
            return Ok(Some(AskedCall {
                verb: found.verb,
                plain: false,
            }));
        }
        for inner in &segment.subs {
            if let Some(found) = asked_workit_call_at(inner, ShellDialect::Posix, depth + 1)? {
                return Ok(Some(AskedCall {
                    verb: found.verb,
                    plain: false,
                }));
            }
        }
        let Some(start) = segment.words.iter().position(|w| is_workit_word(w)) else {
            continue;
        };
        let words = segment.words.get(start + 1..).unwrap_or(&[]);
        let at = verb_at(words);
        let Some(word) = words.get(at).map(String::as_str) else {
            continue;
        };
        if let Some(&verb) = WORKIT_ASKED_VERBS.iter().find(|&&name| name == word)
            && !help_only(words.get(at..).unwrap_or(&[]), &[verb])
        {
            return Ok(Some(AskedCall {
                verb,
                plain: at == 0
                    && start == 0
                    && segment.words.first().map(String::as_str) == Some("workit"),
            }));
        }
    }
    Ok(None)
}

#[must_use]
pub fn is_allowed_workit_command(command: &str) -> bool {
    let segments = segments_of(command, ShellDialect::Posix, SegmentOptions::default());
    !segments.is_empty()
        && segments.iter().all(|s| {
            s.unanalyzable.is_none()
                && s.group.is_none()
                && s.subs.is_empty()
                && s.stdin.is_empty()
                && s.redirects.is_empty()
                && is_allowed_workit_call(&s.words, &s.expands)
        })
}

fn bypass_reason(flag: &str) -> String {
    format!(
        "Workit: `{flag}` overrides a Workit gate, so the user decides this call (no allow rule covers it)."
    )
}

fn is_bypass(word: &str) -> bool {
    WORKIT_BYPASS_FLAGS
        .iter()
        .any(|flag| word == *flag || word.strip_prefix(flag).is_some_and(|r| r.starts_with('=')))
}

fn has_words_in_order(words: &[String], needle: &[&str]) -> bool {
    let mut at = 0usize;
    for word in words {
        if needle.get(at).is_some_and(|expected| word == expected) {
            at += 1;
            if at == needle.len() {
                return true;
            }
        }
    }
    false
}

fn verb_at(words: &[String]) -> usize {
    let mut at = 0usize;
    loop {
        match words.get(at).map(String::as_str) {
            Some("--json") => at += 1,
            Some("--cwd" | "--session") => at += 2,
            Some(w) if w.starts_with("--cwd=") || w.starts_with("--session=") => at += 1,
            _ => return at,
        }
    }
}

fn help_only(call: &[String], needle: &[&str]) -> bool {
    if call.len() <= needle.len() {
        return false;
    }
    let prefix_ok = needle
        .iter()
        .enumerate()
        .all(|(i, expected)| call.get(i).is_some_and(|w| w == expected));
    prefix_ok
        && call
            .get(needle.len()..)
            .unwrap_or(&[])
            .iter()
            .all(|w| w == "--help" || w == "-h")
}

fn is_simple_assignment(word: &str) -> bool {
    let Some(eq) = word.find('=') else {
        return false;
    };
    let name = word.get(..eq).unwrap_or("");
    let Some(first) = name.as_bytes().first().copied() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn is_valued_wrapper_opt(opt: &str) -> bool {
    matches!(
        opt,
        "-u" | "-g"
            | "-n"
            | "-s"
            | "-k"
            | "-C"
            | "-p"
            | "-D"
            | "--user"
            | "--group"
            | "--signal"
            | "--kill-after"
            | "--unset"
            | "--chdir"
    )
}

fn is_shell_c_flag(word: &str) -> bool {
    let Some(rest) = word.strip_prefix('-') else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase()) && rest.contains('c')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn given_allowed_bypass_user_only_and_asked_commands_when_judged_then_rules_hold() {
        assert!(is_allowed_workit_command(
            "workit git status && workit pr status --json"
        ));
        assert!(!is_allowed_workit_command("workit pr merge --unverified"));
        assert!(!is_allowed_workit_command("workit setup"));
        assert!(!is_allowed_workit_command(
            "workit --session other pr status"
        ));

        assert!(
            workit_bypass_flag("workit pr merge '--unverif'ied", ShellDialect::Posix).is_some()
        );
        assert_eq!(
            user_only_workit_call(
                "workit --cwd /tmp release notes approve",
                ShellDialect::Posix
            ),
            Some(["release", "notes", "approve"].as_slice())
        );
        assert_eq!(
            user_only_workit_call("workit install --help", ShellDialect::Posix),
            None
        );
        assert_eq!(
            asked_workit_call("workit feedback bug", ShellDialect::Posix),
            Ok(Some(AskedCall {
                verb: "feedback",
                plain: true
            }))
        );
        assert_eq!(
            asked_workit_call(
                "eval eval eval eval workit feedback bug",
                ShellDialect::Posix
            ),
            Ok(Some(AskedCall {
                verb: "feedback",
                plain: false
            }))
        );
        assert_eq!(
            asked_workit_call(
                "eval eval eval eval eval workit feedback bug",
                ShellDialect::Posix
            ),
            Err(ScriptDepthError)
        );
    }
}
