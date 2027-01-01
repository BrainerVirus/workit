//! Pure hook pre-filter and deadline-class predicates (#1254).
//!
//! Zero external dependencies and zero I/O. Every rule here mirrors its
//! TypeScript counterpart in `packages/workit-core/src/`:
//! - `names_ytrack` <-> `hooks/ytrack-word.ts`
//! - `may_run_user_only` <-> `hooks/delivery-verbs.ts`
//! - `maybe_heavy_word` / `HEAVY_WORDS` <-> `core/heavy-words.ts`
//! - `denied_unjudged` / `LATE_DENY_REASON` <-> `hooks/deadline-class.ts`
//!
//! `test/fixtures/hook-prefilter.json` holds both implementations to the exact
//! same answers.

/// Reason returned when a late tool call falls in the sole-gate class
/// (`hooks/deadline-class.ts` `LATE_DENY_REASON`).
pub const LATE_DENY_REASON: &str = "workit: host under load, this call was not judged. Retry once; if it repeats, stop and report (lead: run the workit verb, e.g. workit pr merge).";

/// Sorted catalog of heavy command words (`core/heavy-words.ts` `HEAVY_WORDS`).
/// Kept sorted for `binary_search`; `test/workit-core/hooks/hook-prefilter-fixture.test.ts`
/// holds this set equal to `HEAVY_WORDS` in TypeScript.
pub const HEAVY_WORDS: &[&str] = &[
    "ant",
    "astro",
    "ava",
    "bazel",
    "bazelisk",
    "buck2",
    "buildah",
    "bun",
    "bundle",
    "bunx",
    "c8",
    "cargo",
    "cmake",
    "composer",
    "corepack",
    "coverage",
    "ctest",
    "cypress",
    "dart",
    "deno",
    "docker",
    "docker-compose",
    "dotnet",
    "earthly",
    "eslint",
    "flutter",
    "gmake",
    "go",
    "golangci-lint",
    "gotestsum",
    "gradle",
    "gradlew",
    "hatch",
    "jasmine",
    "jest",
    "karma",
    "lerna",
    "make",
    "maturin",
    "meson",
    "mix",
    "mocha",
    "msbuild",
    "mvn",
    "mvnw",
    "mypy",
    "nerdctl",
    "next",
    "ng",
    "ninja",
    "nox",
    "npm",
    "npx",
    "nuxi",
    "nuxt",
    "nx",
    "nyc",
    "parcel",
    "pdm",
    "pest",
    "phpstan",
    "phpunit",
    "pip",
    "pip3",
    "pipenv",
    "playwright",
    "pnpm",
    "pnpx",
    "pod",
    "podman",
    "poetry",
    "psalm",
    "py",
    "py.test",
    "pylint",
    "pyright",
    "pytest",
    "python",
    "python3",
    "rails",
    "rake",
    "react-scripts",
    "rollup",
    "rspec",
    "rye",
    "sbt",
    "scons",
    "sonar-scanner",
    "sonarless",
    "sonarless-mcp",
    "staticcheck",
    "stylelint",
    "svelte-check",
    "swift",
    "tap",
    "testcafe",
    "tox",
    "tsc",
    "tslint",
    "tsup",
    "turbo",
    "uv",
    "vite",
    "vitest",
    "vue-tsc",
    "wdio",
    "webpack",
    "webpack-cli",
    "xcodebuild",
    "yarn",
];

const USER_ONLY_WORDS: &[&str] = &[
    "release",
    "grant",
    "ledger",
    "approve",
    "setup",
    "uninstall",
    "install",
    "workspace",
    "feedback",
];

const RAW_TOOL_WORDS: &[&str] = &["git", "gh", "glab"];

const MAYBE_GATED_WORDS: &[&str] = &[
    "git",
    "gh",
    "glab",
    "tee",
    "sponge",
    "touch",
    "mkdir",
    "rm",
    "rmdir",
    "mv",
    "cp",
    "truncate",
    "install",
    "ln",
    "patch",
    "dd",
    "sed",
    "perl",
    "set-content",
    "add-content",
    "out-file",
    "new-item",
    "ni",
    "remove-item",
    "del",
    "copy-item",
    "move-item",
];

const IMPLEMENTER_GATED_WORDS: &[&str] = &[
    "unlink", "chmod", "chown", "chgrp", "shred", "chattr", "setfacl", "rsync", "find", "xargs",
    "awk", "gawk", "node", "bun", "deno", "ruby", "php", "sh", "bash", "zsh", "dash", "ksh",
    "workit", "mkfifo", "wget", "tar", "unzip", "eval", "source",
];

const MAY_WRITE_WORDS: &[&str] = &[
    "git",
    "gh",
    "glab",
    "tee",
    "sponge",
    "touch",
    "mkdir",
    "rm",
    "rmdir",
    "mv",
    "cp",
    "truncate",
    "install",
    "ln",
    "patch",
    "dd",
    "sed",
    "perl",
    "set-content",
    "add-content",
    "out-file",
    "new-item",
    "ni",
    "remove-item",
    "del",
    "copy-item",
    "move-item",
    "unlink",
    "chmod",
    "chown",
    "chgrp",
    "shred",
    "chattr",
    "setfacl",
    "rsync",
    "find",
    "xargs",
    "awk",
    "gawk",
    "node",
    "bun",
    "bunx",
    "deno",
    "npx",
    "tsx",
    "ruby",
    "php",
    "sh",
    "bash",
    "zsh",
    "dash",
    "ksh",
    "pwsh",
    "powershell",
    "mkfifo",
    "wget",
    "curl",
    "tar",
    "unzip",
    "eval",
    "source",
    "exec",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallKind {
    Shell,
    Write,
    Tool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKind {
    ClaudeCode,
    Codex,
    Antigravity,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreFilterDecision {
    /// No pure rule matched; safe to skip the runtime (subject to host state probes).
    FastAllow,
    /// Must be evaluated by the full runtime.
    NeedsRuntime(&'static str),
}

#[derive(Debug, Clone, Copy)]
pub struct ShellContext<'a> {
    pub host: HostKind,
    pub command: &'a str,
    pub agent_id_present: bool,
    pub agent_type: Option<&'a str>,
    pub has_task_store: bool,
    pub has_youtrack_config: bool,
    pub is_windows: bool,
    pub is_powershell: bool,
    pub extra_heavy_patterns: &'a [&'a str],
}

#[must_use]
pub fn names_ytrack(text: &str) -> bool {
    let bare = unquoted(text);
    has_ytrack_word(&bare) || has_ytrack_word(&bare.replace('`', ""))
}

#[must_use]
pub fn may_run_user_only(text: &str) -> bool {
    let joined = strip_backslash_newlines(text);
    let has_dollar_quote = joined.contains("$'") || joined.contains("$\"");
    let bare = strip_quotes_and_backslashes(&joined);
    let no_backticks = bare.replace('`', "");
    [bare.as_str(), no_backticks.as_str()]
        .into_iter()
        .any(|all| {
            has_ascii_word(all, "workit", false)
                && (has_dollar_quote
                    || USER_ONLY_WORDS
                        .iter()
                        .any(|word| has_ascii_word(all, word, false)))
        })
}

#[must_use]
pub fn maybe_heavy_word(command: &str, extra_patterns: &[&str]) -> bool {
    let words: Vec<String> = words_of(command).collect();
    if words
        .iter()
        .any(|word| HEAVY_WORDS.binary_search(&word.as_str()).is_ok() || is_python_word(word))
    {
        return true;
    }
    for pattern in extra_patterns {
        let Some(first) = words_of(pattern).next() else {
            return true;
        };
        if first.contains('*') || words.iter().any(|word| word == &first) {
            return true;
        }
    }
    false
}

#[must_use]
pub fn denied_unjudged(kind: CallKind, text: &str, agent_type: Option<&str>) -> bool {
    let confined = agent_type.is_some_and(is_confined_agent);
    match kind {
        CallKind::Write => confined || mentions_registry(text) || sets_hooks(text),
        CallKind::Tool => false,
        CallKind::Shell => {
            let joined = strip_backslash_newlines(text);
            let bare = strip_quotes_and_backslashes(&joined);
            [blank_workit_segments(&joined), blank_workit_segments(&bare)]
                .into_iter()
                .any(|form| {
                    has_raw_merge(&form)
                        || has_raw_push(&form)
                        || has_forge_api_write(&form)
                        || has_raw_release(&form)
                        || has_find_delete(&form)
                        || sets_hooks(&form)
                        || has_ytrack_word(&form)
                        || has_ytrack_word(&form.replace('`', ""))
                        || mentions_registry(&form)
                        || (confined && may_write(&strip_fd_only_redirects(&form)))
                })
        }
    }
}

/// `text` in lower case with `/` between steps and no empty or `.` step.
#[must_use]
pub fn normalize_guarded_slashes(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch == '\\' || ch == '/' {
            if out.ends_with("/.") {
                out.pop();
            }
            if !out.ends_with('/') {
                out.push('/');
            }
        } else {
            out.push(ch.to_ascii_lowercase());
        }
    }
    out
}

/// `text` as the mention rules read it (`hooks/write-reach.ts` `guardedForms`):
/// as written and with quotes and backslashes gone, each also with a line
/// continued by a backslash joined, in JSON text too.
#[must_use]
pub fn guarded_forms(text: &str) -> [String; 4] {
    let forms = |form: &str| {
        [
            normalize_guarded_slashes(form),
            normalize_guarded_slashes(&strip_quotes_and_backslashes(form)),
        ]
    };
    let [flat, bare] = forms(text);
    let [joined_flat, joined_bare] = forms(&join_continued_lines(text));
    [flat, bare, joined_flat, joined_bare]
}

fn join_continued_lines(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('\\') {
        let (before, tail) = rest.split_at(at);
        out.push_str(before);
        rest = ["\\\n", "\\\r\n", r"\\\n", r"\\\r\n"]
            .into_iter()
            .find_map(|continued| tail.strip_prefix(continued))
            .unwrap_or_else(|| {
                out.push('\\');
                tail.get(1..).unwrap_or("")
            });
    }
    out.push_str(rest);
    out
}

#[must_use]
pub fn mentions_guarded_text(text: &str) -> bool {
    guarded_forms(text).iter().any(|all| {
        all.contains("issued")
            || all.contains("approvals")
            || all.contains("agent-stamps")
            || all.contains("workspaces.json")
            || all.contains(".config/workit")
            || all.contains("state/workit")
            || all.contains("workit_approval")
    })
}

#[must_use]
pub fn classify_post_tool_shell(host: HostKind, command: &str) -> PreFilterDecision {
    if host != HostKind::ClaudeCode && command.trim_matches(is_js_whitespace).is_empty() {
        return PreFilterDecision::NeedsRuntime("empty_command");
    }
    if has_ascii_word(command, "commit", false) {
        return PreFilterDecision::NeedsRuntime("post_commit");
    }
    if host == HostKind::ClaudeCode && is_workit_approve(command) {
        return PreFilterDecision::NeedsRuntime("workit_approve");
    }
    PreFilterDecision::FastAllow
}

/// A command word counts as written and as the shell reads it, unquoted.
fn in_both_forms(
    ctx: &ShellContext<'_>,
    rule: fn(&ShellContext<'_>) -> Option<&'static str>,
) -> Option<&'static str> {
    rule(ctx).or_else(|| {
        let bare = unquoted(ctx.command);
        (bare != ctx.command)
            .then(|| {
                rule(&ShellContext {
                    command: &bare,
                    ..*ctx
                })
            })
            .flatten()
    })
}

#[must_use]
pub fn classify_pre_tool_shell(ctx: &ShellContext<'_>) -> PreFilterDecision {
    in_both_forms(ctx, |ctx| runtime_rule(ctx).or_else(|| read_rule(ctx))).map_or(
        PreFilterDecision::FastAllow,
        PreFilterDecision::NeedsRuntime,
    )
}

/// Why only the TypeScript judge may answer `ctx`, however well the command is read; the
/// other reasons of `classify_pre_tool_shell` are settled by reading it (`hook/shell_read.rs`).
#[must_use]
pub fn only_runtime(ctx: &ShellContext<'_>) -> Option<&'static str> {
    in_both_forms(ctx, runtime_rule)
}

fn runtime_rule(ctx: &ShellContext<'_>) -> Option<&'static str> {
    let cmd = ctx.command;
    if cmd.trim().is_empty() {
        return Some("empty_command");
    }
    // Only the host names a ticket: the judge refuses a command that does, a read too.
    if cmd.contains("WORKIT_APPROVAL_") {
        return Some("approval_ticket");
    }
    if ctx.host == HostKind::Antigravity && ctx.agent_id_present {
        return Some("subagent");
    }
    if is_workit_delivery(cmd) {
        return Some("workit_delivery");
    }
    if is_workit_call(cmd) && (ctx.host != HostKind::ClaudeCode || ctx.agent_id_present) {
        return Some("workit_call");
    }
    if ctx.host == HostKind::ClaudeCode {
        if is_workit_reorder(cmd) {
            return Some("workit_reorder");
        }
        if is_workit_approve(cmd) {
            return Some("workit_approve");
        }
        if is_workit_inline_ask(cmd) {
            return Some("workit_inline_ask");
        }
        if may_ask_unreported(cmd) {
            return Some("unreported_ok");
        }
        if may_bypass(cmd) {
            return Some("bypass_flag");
        }
    }
    if ctx.has_youtrack_config && names_ytrack(cmd) {
        return Some("ytrack");
    }
    if may_run_user_only(cmd) {
        return Some("user_only");
    }
    None
}

/// What a cheap look finds in a command that a full reading then settles.
fn read_rule(ctx: &ShellContext<'_>) -> Option<&'static str> {
    let cmd = ctx.command;
    if mentions_guarded_text(cmd) {
        return Some("guarded_mention");
    }
    if maybe_heavy_word(cmd, ctx.extra_heavy_patterns) {
        return Some("heavy");
    }
    if RAW_TOOL_WORDS
        .iter()
        .any(|word| has_ascii_word(cmd, word, false))
    {
        return Some("raw_tools");
    }
    let confined = ctx.agent_type.is_some_and(|agent_type| match ctx.host {
        HostKind::ClaudeCode => matches!(
            agent_type,
            "workit:implementer" | "workit:verifier" | "workit:reviewer"
        ),
        HostKind::Codex => matches!(
            agent_type,
            "workit-implementer" | "workit-verifier" | "workit-reviewer"
        ),
        HostKind::Antigravity => matches!(
            agent_type,
            "workit-implementer"
                | "workit-verifier"
                | "workit-reviewer"
                | "workit:implementer"
                | "workit:verifier"
                | "workit:reviewer"
        ),
    });
    if confined
        && (ctx.host != HostKind::ClaudeCode || maybe_gated_raw(cmd) || is_implementer_gated(cmd))
    {
        return Some("confined");
    }
    if maybe_gated(cmd) && (ctx.is_windows || ctx.is_powershell || ctx.has_task_store) {
        return Some("maybe_gated");
    }
    if moves_and_writes(cmd) {
        return Some("moves_and_writes");
    }
    None
}

fn strip_backslash_newlines(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes.get(i) == Some(&b'\\') {
            if bytes.get(i + 1) == Some(&b'\n') {
                i += 2;
                continue;
            }
            if bytes.get(i + 1) == Some(&b'\r') && bytes.get(i + 2) == Some(&b'\n') {
                i += 3;
                continue;
            }
        }
        if let Some(ch) = text.get(i..).and_then(|rest| rest.chars().next()) {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn strip_quotes_and_backslashes(text: &str) -> String {
    text.chars()
        .filter(|c| !matches!(c, '\'' | '"' | '\\'))
        .collect()
}

/// `hooks/ytrack-word.ts` `unquoted`: a command word as the shell reads it.
fn unquoted(text: &str) -> String {
    strip_quotes_and_backslashes(&strip_backslash_newlines(text))
}

fn is_ascii_word_byte(byte: Option<&u8>) -> bool {
    byte.is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

pub(crate) fn has_ascii_word(text: &str, word: &str, ignore_case: bool) -> bool {
    find_ascii_word_from(text, word, 0, ignore_case).is_some()
}

fn find_ascii_word_from(text: &str, word: &str, start: usize, ignore_case: bool) -> Option<usize> {
    let hay = text.as_bytes();
    let needle = word.as_bytes();
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    let last = hay.len() - needle.len();
    let mut i = start;
    while i <= last {
        let matched = hay.get(i..i + needle.len()).is_some_and(|slice| {
            if ignore_case {
                slice.eq_ignore_ascii_case(needle)
            } else {
                slice == needle
            }
        });
        if matched {
            let left_ok = i == 0 || !is_ascii_word_byte(hay.get(i - 1));
            let right_ok = !is_ascii_word_byte(hay.get(i + needle.len()));
            if left_ok && right_ok {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

fn has_ytrack_word(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() < 6 {
        return false;
    }
    let last = bytes.len() - 6;
    for i in 0..=last {
        if !bytes
            .get(i..i + 6)
            .is_some_and(|w| w.eq_ignore_ascii_case(b"ytrack"))
        {
            continue;
        }
        match bytes.get(i + 6) {
            None => return true,
            Some(&b) if b.is_ascii_alphanumeric() || matches!(b, b'_' | b'/' | b'-') => {}
            Some(b'.') => {
                if bytes.get(i + 7..i + 10).is_some_and(|ext| {
                    ext.eq_ignore_ascii_case(b"exe") || ext.eq_ignore_ascii_case(b"cmd")
                }) {
                    return true;
                }
            }
            Some(_) => return true,
        }
    }
    false
}

#[must_use]
pub fn is_js_whitespace(c: char) -> bool {
    c == '\u{FEFF}' || (c != '\u{0085}' && c.is_whitespace())
}

fn words_of(command: &str) -> impl Iterator<Item = String> + '_ {
    command
        .split(|c: char| {
            is_js_whitespace(c)
                || matches!(
                    c,
                    ';' | '&' | '|' | '(' | ')' | '<' | '>' | '`' | '\'' | '"'
                )
        })
        .filter_map(|raw| {
            let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
            let lower = base.to_lowercase();
            let trimmed = lower
                .strip_suffix(".exe")
                .or_else(|| lower.strip_suffix(".cmd"))
                .or_else(|| lower.strip_suffix(".bat"))
                .unwrap_or(&lower);
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        })
}

fn is_python_word(word: &str) -> bool {
    word.strip_prefix("python")
        .is_some_and(|rest| rest.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
}

fn is_confined_agent(agent_type: &str) -> bool {
    let lower = agent_type.to_ascii_lowercase();
    for suffix in ["implementer", "verifier", "reviewer"] {
        if let Some(prefix) = lower.strip_suffix(suffix)
            && (prefix.is_empty() || prefix.ends_with([':', '/', '-']))
        {
            return true;
        }
    }
    false
}

fn blank_workit_segments(form: &str) -> String {
    let bytes = form.as_bytes();
    let mut out = String::with_capacity(form.len());
    let mut i = 0;

    while i < bytes.len() {
        let start_len = if i == 0 {
            Some(0)
        } else if bytes.get(i..i + 2) == Some(b"$(") {
            Some(2)
        } else if matches!(bytes.get(i), Some(b';' | b'&' | b'|' | b'(' | b'`' | b'\n')) {
            Some(1)
        } else {
            None
        };

        if let Some(delim_len) = start_len {
            let after_delim = i + delim_len;
            let prefix_end = skip_ws_and_env_assignments(form, after_delim);
            let matched = match_workit_binary(form, prefix_end)
                .map(|after_wk| (prefix_end, after_wk))
                .or_else(|| {
                    let ws_end = skip_ws(form, after_delim);
                    (ws_end != prefix_end)
                        .then(|| {
                            match_workit_binary(form, ws_end).map(|after_wk| (ws_end, after_wk))
                        })
                        .flatten()
                });
            if let Some((keep_end, after_workit)) = matched {
                if let Some(kept) = form.get(i..keep_end) {
                    out.push_str(kept);
                }
                let mut end = after_workit;
                while let Some(&b) = bytes.get(end) {
                    if matches!(b, b';' | b'&' | b'|' | b'`' | b')' | b'\n') {
                        break;
                    }
                    end += 1;
                }
                i = end;
                continue;
            }
        }

        if let Some(ch) = form.get(i..).and_then(|rest| rest.chars().next()) {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn skip_ws_and_env_assignments(text: &str, mut pos: usize) -> usize {
    pos = skip_ws(text, pos);
    loop {
        let Some(rest) = text.get(pos..) else {
            return pos;
        };
        let mut cursor = 0;
        let bytes = rest.as_bytes();
        while bytes
            .get(cursor)
            .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
        {
            cursor += 1;
        }
        if cursor == 0 || bytes.get(cursor) != Some(&b'=') {
            return pos;
        }
        cursor += 1;
        while let Some(ch) = rest.get(cursor..).and_then(|s| s.chars().next()) {
            if is_js_whitespace(ch) {
                break;
            }
            cursor += ch.len_utf8();
        }
        let after_val = pos + cursor;
        let after_ws = skip_ws(text, after_val);
        if after_ws == after_val {
            return pos;
        }
        pos = after_ws;
    }
}

fn skip_ws(text: &str, mut pos: usize) -> usize {
    while let Some(ch) = text.get(pos..).and_then(|s| s.chars().next()) {
        if !is_js_whitespace(ch) {
            break;
        }
        pos += ch.len_utf8();
    }
    pos
}

fn match_workit_binary(text: &str, pos: usize) -> Option<usize> {
    let rest = text.get(pos..)?;
    let mut tok_len = 0;
    for ch in rest.chars() {
        if is_js_whitespace(ch) {
            break;
        }
        tok_len += ch.len_utf8();
    }
    if tok_len == 0 {
        return None;
    }
    let token = rest.get(..tok_len)?;
    let base = token.rsplit(['/', '\\']).next().unwrap_or(token);
    let stem = base
        .strip_suffix(".exe")
        .or_else(|| base.strip_suffix(".cmd"))
        .unwrap_or(base);
    if matches!(stem, "workit" | "workit-cli") {
        Some(pos + tok_len)
    } else {
        None
    }
}

fn has_raw_merge(form: &str) -> bool {
    for chunk in form.split(['\n', ';', '&', '|']) {
        if let Some(gh) = find_ascii_word_from(chunk, "gh", 0, true)
            && has_word_space_word(chunk, gh + 2, "pr", "merge")
        {
            return true;
        }
        if let Some(glab) = find_ascii_word_from(chunk, "glab", 0, true)
            && has_word_space_word(chunk, glab + 4, "mr", "merge")
        {
            return true;
        }
    }
    false
}

fn has_word_space_word(chunk: &str, from: usize, first: &str, second: &str) -> bool {
    let mut cursor = from;
    while let Some(pos) = find_ascii_word_from(chunk, first, cursor, true) {
        let after_first = pos + first.len();
        let after_ws = skip_ws(chunk, after_first);
        if after_ws > after_first
            && find_ascii_word_from(chunk, second, after_ws, true) == Some(after_ws)
        {
            return true;
        }
        cursor = pos + 1;
    }
    false
}

fn has_raw_release(form: &str) -> bool {
    form.split(['\n', ';', '&', '|']).any(|chunk| {
        ["gh", "glab"].iter().any(|tool| {
            find_ascii_word_from(chunk, tool, 0, true).is_some_and(|at| {
                let from = at + tool.len();
                has_word_space_word(chunk, from, "release", "create")
                    || has_word_space_word(chunk, from, "release", "delete")
            })
        })
    })
}

/// How the folders that hold a store are named.
const PLACES: [&str; 7] = [
    "~", "HOME", "/home/", "/Users/", ".local", ".config", ".git",
];
/// Some of what `hooks/settings-env.ts` guards, as it stands where it gets a value.
const HOOK_VARIABLES: [&str; 14] = [
    "NODE_OPTIONS",
    "BUN_OPTIONS",
    "BUN_BE_BUN",
    "JSC_",
    "BASH_ENV",
    "WORKIT_",
    "XDG_",
    "LD_",
    "\"PATH",
    "\"HOME",
    ".PATH",
    ".HOME",
    "{PATH",
    "{HOME",
];

fn has_find_delete(form: &str) -> bool {
    PLACES.iter().any(|place| form.contains(place))
        && form.split(['\n', ';', '&', '|']).any(|chunk| {
            find_ascii_word_from(chunk, "find", 0, true).is_some_and(|at| {
                let call = chunk.get(at..).unwrap_or("");
                call.to_ascii_lowercase().contains("-delete") || has_ascii_word(call, "rm", true)
            })
        })
}

fn sets_hooks(text: &str) -> bool {
    ["settings.json", "settings.local.json"]
        .iter()
        .any(|file| text.contains(file))
        && HOOK_VARIABLES.iter().any(|name| text.contains(name))
}

fn has_raw_push(form: &str) -> bool {
    for chunk in form.split(['\n', ';', '&', '|']) {
        if let Some(git) = find_ascii_word_from(chunk, "git", 0, true)
            && find_ascii_word_from(chunk, "push", git + 3, true).is_some()
        {
            return true;
        }
    }
    false
}

fn has_forge_api_write(form: &str) -> bool {
    for chunk in form.split(['\n', ';', '&', '|']) {
        let gh = find_ascii_word_from(chunk, "gh", 0, true);
        let glab = find_ascii_word_from(chunk, "glab", 0, true);
        let start = match (gh, glab) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        let Some(tool_pos) = start else {
            continue;
        };
        let tool_len = if Some(tool_pos) == gh { 2 } else { 4 };
        if find_ascii_word_from(chunk, "api", tool_pos + tool_len, true).is_some()
            && let Some(call) = chunk.get(tool_pos..)
            && has_api_write_flag(call)
        {
            return true;
        }
    }
    false
}

fn has_api_write_flag(call: &str) -> bool {
    let bytes = call.as_bytes();
    let mut i = 0;
    while let Some(ch) = call.get(i..).and_then(|s| s.chars().next()) {
        let next = i + ch.len_utf8();
        if !is_js_whitespace(ch) {
            i = next;
            continue;
        }
        let Some(rest) = call.get(next..) else {
            break;
        };
        if rest
            .as_bytes()
            .get(..2)
            .is_some_and(|p| p.eq_ignore_ascii_case(b"-x"))
        {
            let after_x = skip_ws(rest, 2);
            if let Some(val) = rest.get(after_x..)
                && is_non_get_word(val)
            {
                return true;
            }
        } else if rest
            .as_bytes()
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case(b"--method"))
        {
            let mut sep = 8;
            while let Some(c) = rest.get(sep..).and_then(|s| s.chars().next()) {
                if is_js_whitespace(c) || c == '=' {
                    sep += c.len_utf8();
                } else {
                    break;
                }
            }
            if sep > 8
                && let Some(val) = rest.get(sep..)
                && is_non_get_word(val)
            {
                return true;
            }
        } else if rest.starts_with("--") {
            for flag in ["--field", "--raw-field", "--input"] {
                if rest
                    .as_bytes()
                    .get(..flag.len())
                    .is_some_and(|p| p.eq_ignore_ascii_case(flag.as_bytes()))
                    && !is_ascii_word_byte(rest.as_bytes().get(flag.len()))
                {
                    return true;
                }
            }
        } else if bytes.get(next) == Some(&b'-') {
            let mut k = next + 1;
            while bytes.get(k).is_some_and(u8::is_ascii_alphabetic) {
                k += 1;
            }
            let ends_with_f = k > next + 1 && matches!(bytes.get(k - 1), Some(b'f' | b'F'));
            let end_ok = match call.get(k..).and_then(|s| s.chars().next()) {
                None | Some('=') => true,
                Some(c) if is_js_whitespace(c) => true,
                _ => false,
            };
            if ends_with_f && end_ok {
                return true;
            }
        }
        i = next;
    }
    false
}

fn is_non_get_word(val: &str) -> bool {
    let bytes = val.as_bytes();
    let Some(&first) = bytes.first() else {
        return false;
    };
    if !is_ascii_word_byte(Some(&first)) {
        return false;
    }
    let is_get = bytes
        .get(..3)
        .is_some_and(|p| p.eq_ignore_ascii_case(b"get"))
        && !is_ascii_word_byte(bytes.get(3));
    !is_get
}

fn mentions_registry(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    if lower.contains("workspaces.json") {
        return true;
    }
    for (i, _) in lower.match_indices("workit") {
        let left_sep = i > 0 && matches!(bytes.get(i - 1), Some(b'/' | b'\\'));
        let right_sep = matches!(bytes.get(i + 6), Some(b'/' | b'\\'));
        if left_sep
            && right_sep
            && let Some(after) = lower.get(i + 7..)
            && (after.starts_with("ledger")
                || after.starts_with("store.db")
                || after.starts_with("folders/")
                || after.starts_with("folders\\"))
        {
            return true;
        }
    }
    for (i, _) in lower.match_indices(".config") {
        if matches!(bytes.get(i + 7), Some(b'/' | b'\\'))
            && lower.get(i + 8..i + 14) == Some("workit")
            && is_registry_end(lower.get(i + 14..))
        {
            return true;
        }
    }
    let ends = |c: char| is_js_whitespace(c) || r#"\/"'=<>;&|()"#.contains(c);
    lower
        .split(ends)
        .any(|name| STATE_STORES.iter().any(|store| is_store_name(store, name)))
}

/// What only Workit writes in its state dir: a copy of `STATE_STORES` in
/// `hooks/write-reach.ts` (`hook-prefilter-fixture.test.ts` compares them).
pub const STATE_STORES: &[&str] = &[
    "issued*",
    "issued-install",
    "approvals",
    "verdicts",
    "agent-stamps",
    "agent-handoffs",
    "hook-denials",
    "hook-denials.spool",
    "hook-denials.spool.#",
    "hook-denials.spool.#.#",
    "workit.db",
    "workit.db-wal",
    "workit.db-shm",
    "threads.db",
    "threads.db-wal",
    "threads.db-shm",
    "index.db",
    "index.db-wal",
    "index.db-shm",
    "folders/*/ledger",
    "folders/*/store.db",
    "folders/*/store.db-wal",
    "folders/*/store.db-shm",
    "folders/*/store.db-journal",
];

/// One step of a `STATE_STORES` path: `*` ends a name with anything, `#` is a number.
#[must_use]
pub fn is_store_name(want: &str, name: &str) -> bool {
    if let Some(start) = want.strip_suffix('*') {
        return name.starts_with(start);
    }
    let mut parts = name.split('.');
    want.split('.').all(|want| {
        parts.next().is_some_and(|part| {
            part == want
                || (want == "#" && !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        })
    }) && parts.next().is_none()
}

fn is_registry_end(after: Option<&str>) -> bool {
    match after.and_then(|s| s.chars().next()) {
        None => true,
        Some(c) => is_js_whitespace(c) || matches!(c, '/' | '\\' | '"' | '\''),
    }
}

fn strip_fd_only_redirects(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;

    while i < bytes.len() {
        if let Some(end) = match_fd_only_redirect(text, i) {
            out.push(' ');
            i = end;
            continue;
        }
        // No redirect after a run of digits: none after the rest of the run either.
        let digits = text.get(i..).map_or(0, |rest| {
            rest.bytes().take_while(u8::is_ascii_digit).count()
        });
        if digits > 0 {
            out.push_str(text.get(i..i + digits).unwrap_or(""));
            i += digits;
            continue;
        }
        if let Some(ch) = text.get(i..).and_then(|s| s.chars().next()) {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn match_fd_only_redirect(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut p = start;
    while bytes.get(p).is_some_and(u8::is_ascii_digit) {
        p += 1;
    }
    if bytes.get(p..p + 2) == Some(b">&") {
        let mut q = p + 2;
        if bytes.get(q) == Some(&b'-') {
            q += 1;
            if is_redirect_boundary(text.get(q..)) {
                return Some(q);
            }
        } else {
            let digits_start = q;
            while bytes.get(q).is_some_and(u8::is_ascii_digit) {
                q += 1;
            }
            if q > digits_start && is_redirect_boundary(text.get(q..)) {
                return Some(q);
            }
        }
    }
    let mut p2 = start;
    while bytes
        .get(p2)
        .is_some_and(|b| b.is_ascii_digit() || *b == b'&')
    {
        p2 += 1;
    }
    if bytes.get(p2) == Some(&b'>') {
        p2 += 1;
        if bytes.get(p2) == Some(&b'>') {
            p2 += 1;
        }
        let after_ws = skip_ws(text, p2);
        if let Some(rest) = text.get(after_ws..) {
            for dev in ["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"] {
                if rest.starts_with(dev) {
                    let end = after_ws + dev.len();
                    if is_redirect_boundary(text.get(end..)) {
                        return Some(end);
                    }
                }
            }
        }
    }
    None
}

fn is_redirect_boundary(after: Option<&str>) -> bool {
    match after.and_then(|s| s.chars().next()) {
        None => true,
        Some(c) => c.is_whitespace() || matches!(c, ';' | '&' | '|' | '(' | ')' | '<' | '>'),
    }
}

fn may_write(text: &str) -> bool {
    if text.contains('>') || text.contains("$(") || text.contains('`') || text.contains("<(") {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    if lower.contains("/dev/stdin") || lower.contains("/dev/fd") {
        return true;
    }
    if MAY_WRITE_WORDS
        .iter()
        .any(|word| has_ascii_word(&lower, word, false))
    {
        return true;
    }
    if has_python_token(&lower) {
        return true;
    }
    for chunk in text.split([';', '&', '|', '(', '\n']) {
        let trimmed = chunk.trim_start();
        if trimmed.starts_with('/') || trimmed.starts_with("./") || trimmed.starts_with("../") {
            return true;
        }
        if let Some(after_dot) = trimmed.strip_prefix('.')
            && let Some(first) = after_dot.chars().next()
            && first.is_whitespace()
            && !after_dot.trim_start().is_empty()
        {
            return true;
        }
    }
    false
}

fn has_python_token(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    for (i, _) in lower.match_indices("python") {
        let left_ok = i == 0 || !is_ascii_word_byte(bytes.get(i - 1));
        if !left_ok {
            continue;
        }
        let mut end = i + 6;
        while bytes.get(end).is_some_and(u8::is_ascii_digit) {
            end += 1;
        }
        if !is_ascii_word_byte(bytes.get(end)) {
            return true;
        }
    }
    false
}

/// A write after a move to another directory: its relative path may be a
/// guarded one (`hooks/prefilter.ts` `movesAndWrites`).
fn moves_and_writes(command: &str) -> bool {
    let bare = unquoted(command);
    let moves = ["cd", "chdir", "pushd", "--cwd"];
    // `env -C DIR cmd`.
    let in_folder = |word: &str| word.starts_with('-') && word.contains('C');
    (moves.iter().any(|word| has_ascii_word(&bare, word, false))
        || (has_ascii_word(&bare, "env", false) && bare.split_whitespace().any(in_folder)))
        && maybe_gated(&bare)
}

/// Whether `command` deletes, moves or writes over what is in a folder (`write-reach.ts` `TAKES`).
#[must_use]
pub fn takes_folder(command: &str) -> bool {
    let verbs = [
        "rm", "mv", "unlink", "shred", "rsync", "tar", "sort", "-delete",
    ];
    verbs
        .iter()
        .any(|word| has_ascii_word(command, word, false))
}

/// Whether what `find` finds may be deleted, and whether that is after a move to another folder.
#[must_use]
pub fn find_takes(command: &str) -> Option<bool> {
    let has = |word: &&str| has_ascii_word(command, word, false);
    (has(&"find") && takes_folder(command)).then(|| ["cd", "chdir", "pushd"].iter().any(has))
}

/// Whether `command` holds a writer verb or a redirect to a file.
#[must_use]
pub fn maybe_gated(command: &str) -> bool {
    maybe_gated_raw(&strip_fd_only_redirects(command))
}

fn maybe_gated_raw(command: &str) -> bool {
    if command.contains('>') {
        return true;
    }
    let lower = command.to_ascii_lowercase();
    MAYBE_GATED_WORDS
        .iter()
        .any(|word| has_ascii_word(&lower, word, false))
}

fn is_implementer_gated(command: &str) -> bool {
    if command.contains("$(") || command.contains('`') || command.contains("<(") {
        return true;
    }
    let lower = command.to_ascii_lowercase();
    if lower.contains("/dev/stdin") || lower.contains("/dev/fd") {
        return true;
    }
    has_python_token(&lower)
        || IMPLEMENTER_GATED_WORDS
            .iter()
            .any(|word| has_ascii_word(&lower, word, false))
}

#[must_use]
pub fn is_workit_call(command: &str) -> bool {
    [command, &unquoted(command)]
        .into_iter()
        .any(|form| find_workit_calls(form).next().is_some())
}

fn match_word_prefix<'a>(text: &'a str, word: &str) -> Option<&'a str> {
    let rest = text.strip_prefix(word)?;
    (!is_ascii_word_byte(rest.as_bytes().first())).then_some(rest)
}

fn match_spaced_word_pair(text: &str, first: &str, second: &str) -> bool {
    let Some(after_first) = match_word_prefix(text, first) else {
        return false;
    };
    if !after_first.chars().next().is_some_and(is_js_whitespace) {
        return false;
    }
    match_word_prefix(after_first.trim_start_matches(is_js_whitespace), second).is_some()
}

fn is_workit_delivery(command: &str) -> bool {
    for rest in find_workit_calls(command) {
        if !rest.chars().next().is_some_and(is_js_whitespace) {
            continue;
        }
        let trimmed = rest.trim_start_matches(is_js_whitespace);
        if match_spaced_word_pair(trimmed, "pr", "create")
            || match_spaced_word_pair(trimmed, "pr", "merge")
            || match_spaced_word_pair(trimmed, "ci", "wait")
            || match_spaced_word_pair(trimmed, "git", "push")
        {
            return true;
        }
    }
    false
}

fn is_workit_reorder(command: &str) -> bool {
    let trimmed = command.trim_start();
    if let Some(after_cd) = trimmed.strip_prefix("cd")
        && after_cd.chars().next().is_some_and(char::is_whitespace)
        && let Some((before_and, after_and)) = after_cd.split_once("&&")
        && !before_and.contains([';', '|', '&'])
    {
        let next = after_and.trim_start();
        if let Some(after_wk) = next.strip_prefix("workit")
            && after_wk.chars().next().is_some_and(char::is_whitespace)
        {
            return true;
        }
    }
    if let Some(after_wk) = trimmed.strip_prefix("workit")
        && after_wk.chars().next().is_some_and(char::is_whitespace)
    {
        let mut rest = after_wk.trim_start();
        while let Some(after_json) = rest.strip_prefix("--json") {
            if after_json.chars().next().is_some_and(char::is_whitespace) {
                rest = after_json.trim_start();
            } else {
                break;
            }
        }
        if let Some(after_cwd) = rest.strip_prefix("--cwd")
            && after_cwd
                .chars()
                .next()
                .is_some_and(|c| c.is_whitespace() || c == '=')
        {
            return true;
        }
    }
    false
}

fn is_workit_approve(command: &str) -> bool {
    for rest in find_workit_calls_loose(command) {
        if !rest.chars().next().is_some_and(is_js_whitespace) {
            continue;
        }
        let after_globals = skip_workit_global_flags(rest, true);
        if match_word_prefix(after_globals, "approve").is_some() {
            return true;
        }
    }
    false
}

fn is_workit_inline_ask(command: &str) -> bool {
    for rest in find_workit_calls_loose(command) {
        if !rest.chars().next().is_some_and(is_js_whitespace) {
            continue;
        }
        let after_globals = skip_workit_global_flags(rest, false);
        if ["note", "time", "meeting", "update", "create"]
            .into_iter()
            .any(|sub| match_spaced_word_pair(after_globals, "youtrack", sub))
        {
            return true;
        }
    }
    false
}

fn may_bypass(command: &str) -> bool {
    if !has_ascii_word(command, "workit", false) {
        return false;
    }
    if command.contains("$'") || command.contains("$\"") {
        return true;
    }
    let bare = strip_quotes_and_backslashes(command).replace('`', "");
    bare.contains("--unverified") || bare.contains("--overwrite-unintegrated")
}

fn may_ask_unreported(command: &str) -> bool {
    has_ascii_word(command, "workit", false)
        && strip_quotes_and_backslashes(command)
            .replace('`', "")
            .contains("--unreported-ok")
}

fn find_workit_calls(command: &str) -> impl Iterator<Item = &str> {
    find_workit_calls_with_delims(command, &[';', '&', '|', '('])
}

fn find_workit_calls_loose(command: &str) -> impl Iterator<Item = &str> {
    find_workit_calls_with_delims(command, &[';', '&', '|', '(', '`', '\'', '"'])
}

fn find_workit_calls_with_delims<'a>(
    command: &'a str,
    delims: &'static [char],
) -> impl Iterator<Item = &'a str> {
    let mut pos = 0;
    std::iter::from_fn(move || {
        while pos < command.len() {
            let rest = command.get(pos..)?;
            let mut ws_len = 0;
            for ch in rest.chars() {
                if ch.is_whitespace() || delims.contains(&ch) {
                    ws_len += ch.len_utf8();
                } else {
                    break;
                }
            }
            pos += ws_len;
            let token_rest = command.get(pos..)?;
            let mut tok_len = 0;
            for ch in token_rest.chars() {
                if ch.is_whitespace() || delims.contains(&ch) {
                    break;
                }
                tok_len += ch.len_utf8();
            }
            if tok_len == 0 {
                break;
            }
            let token = token_rest.get(..tok_len)?;
            pos += tok_len;
            let base = token.rsplit(['/', '\\']).next().unwrap_or(token);
            if matches!(base, "workit" | "workit-cli") {
                return command.get(pos..);
            }
        }
        None
    })
}

fn skip_workit_global_flags(mut rest: &str, allow_token: bool) -> &str {
    loop {
        rest = rest.trim_start();
        let Some(first) = rest.split_whitespace().next() else {
            return rest;
        };
        if first == "--json" {
            rest = rest.get(first.len()..).unwrap_or("");
        } else if first == "--cwd" || first == "--session" || (allow_token && first == "--token") {
            rest = rest.get(first.len()..).unwrap_or("").trim_start();
            let val_len = rest.split_whitespace().next().map_or(0, str::len);
            rest = rest.get(val_len..).unwrap_or("");
        } else if first.starts_with("--cwd=")
            || first.starts_with("--session=")
            || (allow_token && first.starts_with("--token="))
        {
            rest = rest.get(first.len()..).unwrap_or("");
        } else {
            return rest;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heavy_words_catalog_is_strictly_sorted_for_binary_search() {
        for pair in HEAVY_WORDS.windows(2) {
            assert!(pair[0] < pair[1], "unsorted HEAVY_WORDS: {pair:?}");
        }
    }

    #[test]
    fn given_light_read_command_when_prefiltered_then_it_fast_allows() {
        let decision = classify_pre_tool_shell(&ShellContext {
            host: HostKind::ClaudeCode,
            command: "rg -n pattern src/",
            agent_id_present: false,
            agent_type: None,
            has_task_store: false,
            has_youtrack_config: true,
            is_windows: false,
            is_powershell: false,
            extra_heavy_patterns: &[],
        });
        assert_eq!(decision, PreFilterDecision::FastAllow);
    }

    #[test]
    fn given_heavy_or_git_or_ytrack_command_when_prefiltered_then_it_routes_to_runtime() {
        let run = |command| {
            classify_pre_tool_shell(&ShellContext {
                host: HostKind::ClaudeCode,
                command,
                agent_id_present: false,
                agent_type: None,
                has_task_store: false,
                has_youtrack_config: true,
                is_windows: false,
                is_powershell: false,
                extra_heavy_patterns: &[],
            })
        };
        assert_eq!(run("cargo test"), PreFilterDecision::NeedsRuntime("heavy"));
        assert_eq!(
            run("git status"),
            PreFilterDecision::NeedsRuntime("raw_tools")
        );
        assert_eq!(
            run("ytrack issue comment X-1 --body hi"),
            PreFilterDecision::NeedsRuntime("ytrack")
        );
        assert_eq!(
            run("workit pr create --title x"),
            PreFilterDecision::NeedsRuntime("workit_delivery")
        );
        assert_eq!(
            run("workit setup"),
            PreFilterDecision::NeedsRuntime("user_only")
        );
        assert_eq!(
            run("workit pr merge 12 --unverified"),
            PreFilterDecision::NeedsRuntime("workit_delivery")
        );
        assert_eq!(
            run("workit --cwd /tmp/repo git status"),
            PreFilterDecision::NeedsRuntime("workit_reorder")
        );
    }

    #[test]
    fn given_post_tool_shell_command_when_prefiltered_then_only_commit_or_approve_routes() {
        assert_eq!(
            classify_post_tool_shell(HostKind::ClaudeCode, "ls -la"),
            PreFilterDecision::FastAllow
        );
        assert_eq!(
            classify_post_tool_shell(HostKind::ClaudeCode, "git commit -m fix"),
            PreFilterDecision::NeedsRuntime("post_commit")
        );
        assert_eq!(
            classify_post_tool_shell(HostKind::ClaudeCode, "workit approve req-1"),
            PreFilterDecision::NeedsRuntime("workit_approve")
        );
        assert_eq!(
            classify_post_tool_shell(HostKind::Antigravity, "ls -la"),
            PreFilterDecision::FastAllow
        );
        assert_eq!(
            classify_post_tool_shell(HostKind::Antigravity, "git commit -m fix"),
            PreFilterDecision::NeedsRuntime("post_commit")
        );
    }

    #[test]
    fn given_antigravity_shell_context_when_prefiltered_then_subagents_and_workit_route_to_runtime()
    {
        let base = ShellContext {
            host: HostKind::Antigravity,
            command: "rg -n pattern src/",
            agent_id_present: false,
            agent_type: None,
            has_task_store: false,
            has_youtrack_config: true,
            is_windows: false,
            is_powershell: false,
            extra_heavy_patterns: &[],
        };
        assert_eq!(classify_pre_tool_shell(&base), PreFilterDecision::FastAllow);
        assert_eq!(
            classify_pre_tool_shell(&ShellContext {
                agent_id_present: true,
                ..base
            }),
            PreFilterDecision::NeedsRuntime("subagent")
        );
        assert_eq!(
            classify_pre_tool_shell(&ShellContext {
                agent_type: Some("workit-implementer"),
                ..base
            }),
            PreFilterDecision::NeedsRuntime("confined")
        );
        assert_eq!(
            classify_pre_tool_shell(&ShellContext {
                command: "workit check lint",
                ..base
            }),
            PreFilterDecision::NeedsRuntime("workit_call")
        );
    }

    #[test]
    fn given_punctuation_delimited_workit_verbs_when_prefiltered_then_word_boundaries_escalate() {
        let run = |command| {
            classify_pre_tool_shell(&ShellContext {
                host: HostKind::ClaudeCode,
                command,
                agent_id_present: false,
                agent_type: None,
                has_task_store: false,
                has_youtrack_config: true,
                is_windows: false,
                is_powershell: false,
                extra_heavy_patterns: &[],
            })
        };
        assert_eq!(
            run("workit pr merge; true"),
            PreFilterDecision::NeedsRuntime("workit_delivery")
        );
        assert_eq!(
            run("workit youtrack note; true"),
            PreFilterDecision::NeedsRuntime("workit_inline_ask")
        );
        assert_eq!(
            run(r#"bash -c "workit youtrack create""#),
            PreFilterDecision::NeedsRuntime("workit_inline_ask")
        );
        assert_eq!(
            run("workit approve; echo ok"),
            PreFilterDecision::NeedsRuntime("workit_approve")
        );
        assert_eq!(
            run("work''it pr merge 4 --unverified"),
            PreFilterDecision::NeedsRuntime("workit_delivery")
        );
        assert_eq!(
            run("wor\\\nkit --cwd /tmp/repo check lint"),
            PreFilterDecision::NeedsRuntime("workit_reorder")
        );
        assert_eq!(
            classify_post_tool_shell(HostKind::ClaudeCode, "workit approve; echo ok"),
            PreFilterDecision::NeedsRuntime("workit_approve")
        );
        assert_eq!(
            classify_post_tool_shell(HostKind::Codex, "   "),
            PreFilterDecision::NeedsRuntime("empty_command")
        );
        assert_eq!(
            classify_post_tool_shell(HostKind::Antigravity, ""),
            PreFilterDecision::NeedsRuntime("empty_command")
        );
        assert_eq!(
            classify_post_tool_shell(HostKind::ClaudeCode, ""),
            PreFilterDecision::FastAllow
        );
    }

    #[test]
    fn given_json_escaped_windows_guarded_path_when_checked_then_mentions_guarded_text_matches() {
        let json = r#"{"command":"type C:\\Users\\dev\\.config\\workit\\policy.json"}"#;
        assert!(mentions_guarded_text(json));
    }

    #[test]
    fn given_ytrack_command_when_youtrack_config_toggled_then_prefilter_respects_flag() {
        for host in [HostKind::ClaudeCode, HostKind::Codex, HostKind::Antigravity] {
            let base = ShellContext {
                host,
                command: "ytrack issue view WORK-1",
                agent_id_present: false,
                agent_type: None,
                has_task_store: false,
                has_youtrack_config: false,
                is_windows: false,
                is_powershell: false,
                extra_heavy_patterns: &[],
            };
            assert_eq!(classify_pre_tool_shell(&base), PreFilterDecision::FastAllow);
            assert_eq!(
                classify_pre_tool_shell(&ShellContext {
                    has_youtrack_config: true,
                    ..base
                }),
                PreFilterDecision::NeedsRuntime("ytrack")
            );
        }
    }
}
