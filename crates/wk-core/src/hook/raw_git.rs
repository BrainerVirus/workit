//! Pure raw git/gh/glab invocation extraction and action classification (#1254 Slice 8).
//!
//! Mirrors the I/O-free classification core of `packages/workit-core/src/hooks/raw-git.ts`:
//! zero I/O, zero external dependencies, `#![forbid(unsafe_code)]`, builds on `wasm32`.

use std::collections::BTreeMap;

use super::shell_words::{GroupKind, Segment, SegmentOptions, ShellDialect, segments_of};
use super::shell_wrappers::{lookup_wrapper, takes_value, wrapper_name};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawTool {
    Git,
    Gh,
    Glab,
}

impl RawTool {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Git => "git",
            Self::Gh => "gh",
            Self::Glab => "glab",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Forge {
    Gh,
    Glab,
}

impl Forge {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Gh => "gh",
            Self::Glab => "glab",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForgeGrant {
    Pr,
    Release,
}

impl ForgeGrant {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pr => "pr",
            Self::Release => "release",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DirState {
    Current,
    Known(String),
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ExpandedArgs {
    #[default]
    None,
    Indices(Vec<usize>),
    All,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawInvocation {
    pub tool: RawTool,
    pub dir: DirState,
    pub args: Vec<String>,
    pub config: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub stdin: Option<String>,
    pub expanded: ExpandedArgs,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushGlob {
    pub source: String,
    pub destination: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawAction {
    Commit {
        amend: bool,
    },
    History {
        verb: String,
    },
    Push {
        targets: Vec<Option<String>>,
        blind_force: bool,
        remote: Option<String>,
        tags: Vec<String>,
        all_tags: bool,
        deletes: bool,
        deleted: Vec<String>,
        all_branches: bool,
        mirror: bool,
        implicit: bool,
        globs: Vec<PushGlob>,
        matching: bool,
        follow_tags: bool,
        transport: bool,
    },
    Merge {
        forge: Forge,
        via_api: bool,
        repo: Option<String>,
    },
    PrCreate {
        forge: Forge,
        repo: Option<String>,
    },
    Forge {
        forge: Forge,
        grant: ForgeGrant,
        repo: Option<String>,
    },
    PrRead {
        forge: Forge,
    },
    RefWrite {
        forge: Forge,
        tag: bool,
        branch: bool,
        ref_name: Option<String>,
        repo: Option<String>,
        setting: bool,
        unread: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawAnalysisError {
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckTailPayload {
    Script(String),
    Argv(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckTail {
    pub payload: CheckTailPayload,
    pub cwd: Option<String>,
}

const SHELLS: &[&str] = &[
    "sh", "bash", "zsh", "dash", "ksh", "ash", "mksh", "yash", "fish",
];
const KEYWORDS: &[&str] = &[
    "if", "then", "else", "elif", "while", "until", "do", "!", "{",
];
const CD_NAMES: &[&str] = &["cd", "chdir", "set-location", "sl"];
const PUSHD_NAMES: &[&str] = &["pushd", "push-location"];
const POPD_NAMES: &[&str] = &["popd", "pop-location"];
const REBINDS: &[&str] = &[
    "for",
    "select",
    "read",
    "mapfile",
    "readarray",
    "getopts",
    "unset",
    "local",
    "declare",
    "readonly",
    "typeset",
    "export",
];
const PACKAGE_RUNNERS: &[&str] = &["npx", "bunx", "pnpx"];

const GIT_VALUE_OPTIONS: &[&str] = &[
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--exec-path",
    "--config-env",
    "--super-prefix",
];
const GIT_CONFIG_OPTIONS: &[&str] = &["-c", "--config-env", "--git-dir"];

const PUSH_VALUE_OPTIONS: &[&str] = &["-o", "--push-option", "--receive-pack", "--exec", "--repo"];

const GIT_HELP_VALUES: &[&str] = &[
    "-m",
    "--message",
    "-F",
    "--file",
    "-C",
    "-c",
    "--reuse-message",
    "--reedit-message",
    "--author",
    "--date",
    "--trailer",
    "-t",
    "--template",
    "--cleanup",
    "--fixup",
    "--squash",
    "-o",
    "--push-option",
    "--repo",
    "--receive-pack",
    "--exec",
];
const GH_HELP_VALUES: &[&str] = &[
    "-b",
    "--body",
    "-F",
    "--body-file",
    "-t",
    "--title",
    "--subject",
    "-A",
    "--author-email",
    "-B",
    "--base",
    "-H",
    "--head",
    "-l",
    "--label",
    "-a",
    "--assignee",
    "-r",
    "--reviewer",
    "-m",
    "--milestone",
    "-p",
    "--project",
    "-T",
    "--template",
    "--match-head-commit",
    "-R",
    "--repo",
];
const GLAB_HELP_VALUES: &[&str] = &[
    "-m",
    "--message",
    "--squash-message",
    "--sha",
    "-t",
    "--title",
    "-d",
    "--description",
    "-b",
    "--target-branch",
    "-s",
    "--source-branch",
    "-l",
    "--label",
    "-a",
    "--assignee",
    "--reviewer",
    "-R",
    "--repo",
];

const API_VALUES: &[&str] = &[
    "--method",
    "--header",
    "--raw-field",
    "--field",
    "--jq",
    "--template",
    "--input",
    "--hostname",
    "--preview",
    "--cache",
    "--output",
];
const API_FIELDS: &[&str] = &["-f", "-F", "--raw-field", "--field"];

#[must_use]
pub fn skip_workit_globals(args: &[String]) -> (Vec<String>, Option<String>) {
    let mut cwd: Option<String> = None;
    let mut at = 0usize;
    while let Some(arg) = args.get(at) {
        if let Some(val) = match_workit_global_eq(arg) {
            if arg.starts_with("--cwd=") {
                cwd = Some(val.to_owned());
            }
            at += 1;
        } else if is_workit_global_name(arg) && args.get(at + 1).is_some() {
            if arg == "--cwd"
                && let Some(val) = args.get(at + 1)
            {
                cwd = Some(val.clone());
            }
            at += 2;
        } else if arg == "--json" {
            at += 1;
        } else {
            break;
        }
    }

    let mut rest = Vec::new();
    while let Some(arg) = args.get(at) {
        if arg == "--" {
            if let Some(tail) = args.get(at..) {
                rest.extend(tail.iter().cloned());
            }
            break;
        }
        if let Some(val) = arg.strip_prefix("--cwd=") {
            cwd = Some(val.to_owned());
        } else if arg == "--cwd"
            && let Some(val) = args.get(at + 1)
        {
            cwd = Some(val.clone());
            at += 1;
        } else {
            rest.push(arg.clone());
        }
        at += 1;
    }
    (rest, cwd)
}

fn is_workit_global_name(arg: &str) -> bool {
    matches!(arg, "--cwd" | "--session" | "--token" | "--as")
}

fn match_workit_global_eq(arg: &str) -> Option<&str> {
    arg.strip_prefix("--cwd=")
        .or_else(|| arg.strip_prefix("--session="))
        .or_else(|| arg.strip_prefix("--token="))
        .or_else(|| arg.strip_prefix("--as="))
}

#[must_use]
pub fn workit_check_tail(words: &[String]) -> Option<CheckTail> {
    let first = wrapper_name(words.first().map(String::as_str));
    let at = if PACKAGE_RUNNERS.contains(&first.as_str()) {
        let idx = words
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, w)| !w.starts_with('-'))
            .map(|(i, _)| i)?;
        let pkg = words.get(idx)?;
        if !is_workit_package(pkg) {
            return None;
        }
        idx
    } else if matches!(first.as_str(), "workit" | "workit.exe" | "workit.cmd") {
        0
    } else {
        return None;
    };
    let after = words.get(at + 1..)?;
    let (args, cwd) = skip_workit_globals(after);
    let is_check_or_run = matches!(args.first().map(String::as_str), Some("check" | "run"))
        || (args.first().map(String::as_str) == Some("lock")
            && args.get(1).map(String::as_str) == Some("run"));
    if !is_check_or_run {
        return None;
    }
    let split = args.iter().position(|a| a == "--")?;
    let tail = args.get(split + 1..)?;
    if tail.is_empty() {
        return None;
    }
    let head_flags = args.get(..split).unwrap_or(&[]);
    let payload = if head_flags.iter().any(|a| a == "--shell") {
        CheckTailPayload::Script(tail.join(" "))
    } else {
        CheckTailPayload::Argv(tail.to_vec())
    };
    Some(CheckTail { payload, cwd })
}

fn is_workit_package(word: &str) -> bool {
    if word == "@workit-dev/cli" {
        return true;
    }
    word.strip_prefix("@workit-dev/cli@")
        .is_some_and(|rest| !rest.chars().any(char::is_whitespace))
}

/// Extracts literal `git`, `gh`, and `glab` invocations from `command`.
///
/// # Errors
/// Returns `RawAnalysisError` when the shell tokenizer marks a segment unanalyzable.
pub fn raw_invocations(
    command: &str,
    dialect: ShellDialect,
    home: Option<&str>,
) -> Result<Vec<RawInvocation>, RawAnalysisError> {
    literal_invocations(command, dialect, DirState::Current, None, home)
}

fn literal_invocations(
    command: &str,
    dialect: ShellDialect,
    start: DirState,
    outer: Option<&BTreeMap<String, String>>,
    home: Option<&str>,
) -> Result<Vec<RawInvocation>, RawAnalysisError> {
    let mut found = Vec::new();
    let mut dir = start;
    let mut stack: Vec<DirState> = Vec::new();
    let mut groups: Vec<(DirState, Vec<DirState>, BTreeMap<String, String>)> = Vec::new();
    let mut vars: BTreeMap<String, String> = BTreeMap::new();

    let segments = segments_of(command, dialect, SegmentOptions::default());
    for (index, segment) in segments.iter().enumerate() {
        match segment.group {
            Some(GroupKind::Open) => {
                groups.push((dir.clone(), stack.clone(), vars.clone()));
                continue;
            }
            Some(GroupKind::Close) => {
                if let Some((d, s, v)) = groups.pop() {
                    dir = d;
                    stack = s;
                    vars = v;
                }
                continue;
            }
            None => {}
        }
        if let Some(reason) = &segment.unanalyzable {
            return Err(RawAnalysisError {
                reason: reason.clone(),
            });
        }
        if assigns(segment, &mut vars) {
            continue;
        }
        let assigned = with_assigned(segment, &vars);
        let prev = index.checked_sub(1).and_then(|i| segments.get(i));
        let stdin = stdin_of(segment, prev);
        let mut ctx = VisitCtx {
            dir: &mut dir,
            stack: &mut stack,
            outer,
            home,
            found: &mut found,
        };
        visit_invocation(&mut ctx, &assigned, stdin, &segment.expands)?;
    }
    Ok(found)
}

struct VisitCtx<'a> {
    dir: &'a mut DirState,
    stack: &'a mut Vec<DirState>,
    outer: Option<&'a BTreeMap<String, String>>,
    home: Option<&'a str>,
    found: &'a mut Vec<RawInvocation>,
}

fn visit_invocation(
    ctx: &mut VisitCtx<'_>,
    input: &[String],
    stdin: Option<String>,
    expands: &[usize],
) -> Result<(), RawAnalysisError> {
    let line = if input.first().is_some_and(|w| is_powershell_var(w))
        && input.get(1).map(String::as_str) == Some("=")
    {
        input.get(2..).unwrap_or(&[])
    } else {
        input
    };
    let (words, own_env) = strip_prefixes(line);
    let mut env = ctx.outer.cloned().unwrap_or_default();
    for (k, v) in own_env {
        env.insert(k, v);
    }
    let name = wrapper_name(words.first().map(String::as_str));
    let from = ctx.dir.clone();

    if let Some(wrapped) = workit_check_tail(&words) {
        let at = match wrapped.cwd {
            None => from,
            Some(ref rel) => join_dir(&from, rel, ctx.home),
        };
        match wrapped.payload {
            CheckTailPayload::Script(text) => {
                if ctx.outer.is_none() {
                    let inner =
                        literal_invocations(&text, ShellDialect::Posix, at, Some(&env), ctx.home)?;
                    ctx.found.extend(inner);
                }
            }
            CheckTailPayload::Argv(argv) => {
                let mut sub_dir = at;
                let mut sub_stack = Vec::new();
                let mut sub_ctx = VisitCtx {
                    dir: &mut sub_dir,
                    stack: &mut sub_stack,
                    outer: ctx.outer,
                    home: ctx.home,
                    found: ctx.found,
                };
                visit_invocation(&mut sub_ctx, &argv, None, &[])?;
            }
        }
        return Ok(());
    }

    if CD_NAMES.contains(&name.as_str()) {
        *ctx.dir = match cd_target(&words) {
            None => match ctx.home {
                Some(h) => DirState::Known(h.to_owned()),
                None => DirState::Unknown,
            },
            Some(target) => join_dir(ctx.dir, target, ctx.home),
        };
    } else if PUSHD_NAMES.contains(&name.as_str()) {
        ctx.stack.push(ctx.dir.clone());
        *ctx.dir = match cd_target(&words) {
            None | Some("-") => DirState::Unknown,
            Some(target) => join_dir(ctx.dir, target, ctx.home),
        };
    } else if POPD_NAMES.contains(&name.as_str()) {
        *ctx.dir = ctx.stack.pop().unwrap_or(DirState::Unknown);
    } else if matches!(name.as_str(), "-c" | "--command") {
        if let Some(script_text) = words.get(1)
            && ctx.outer.is_none()
        {
            let inner =
                literal_invocations(script_text, ShellDialect::Posix, from, Some(&env), ctx.home)?;
            ctx.found.extend(inner);
        }
    } else if SHELLS.contains(&name.as_str()) {
        if let Some(script_text) = raw_shell_script(&words, None)
            && ctx.outer.is_none()
        {
            let inner = literal_invocations(
                &script_text,
                ShellDialect::Posix,
                from,
                Some(&env),
                ctx.home,
            )?;
            ctx.found.extend(inner);
        }
    } else if name == "git" {
        let rest = words.get(1..).unwrap_or(&[]);
        ctx.found
            .push(git_invocation(rest, from, env, stdin, ctx.home));
    } else if matches!(name.as_str(), "gh" | "glab") {
        let shift = input.len().saturating_sub(words.len()).saturating_add(1);
        let shifted: Vec<usize> = expands
            .iter()
            .copied()
            .filter(|&at| at >= shift)
            .map(|at| at - shift)
            .collect();
        let tool = if name == "gh" {
            RawTool::Gh
        } else {
            RawTool::Glab
        };
        ctx.found.push(RawInvocation {
            tool,
            dir: from,
            args: words.get(1..).unwrap_or(&[]).to_vec(),
            config: Vec::new(),
            env,
            stdin,
            expanded: if shifted.is_empty() {
                ExpandedArgs::None
            } else {
                ExpandedArgs::Indices(shifted)
            },
        });
    }
    Ok(())
}

fn is_powershell_var(word: &str) -> bool {
    let Some(rest) = word.strip_prefix('$') else {
        return false;
    };
    !rest.is_empty()
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b':')
}

fn parse_assignment(word: &str) -> Option<(&str, &str)> {
    let eq = word.find('=')?;
    let raw_name = word.get(..eq)?;
    let name = raw_name.strip_suffix('+').unwrap_or(raw_name);
    if !is_ident(name) {
        return None;
    }
    let val = word.get(eq + 1..)?;
    Some((name, val))
}

fn parse_plain_assignment(word: &str) -> Option<(&str, &str)> {
    let eq = word.find('=')?;
    let name = word.get(..eq)?;
    if !is_ident(name) {
        return None;
    }
    let val = word.get(eq + 1..)?;
    Some((name, val))
}

fn is_ident(s: &str) -> bool {
    let mut bytes = s.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn is_git_config_env(name: &str) -> bool {
    if matches!(
        name,
        "GIT_DIR"
            | "GIT_COMMON_DIR"
            | "GIT_WORK_TREE"
            | "GIT_SSH"
            | "GIT_SSH_COMMAND"
            | "GIT_PROXY_COMMAND"
            | "GIT_EXEC_PATH"
            | "GH_HOST"
            | "GH_REPO"
            | "GITLAB_HOST"
            | "GL_HOST"
    ) {
        return true;
    }
    name.strip_prefix("GIT_CONFIG")
        .is_some_and(|rest| rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
}

fn is_raw_git_wrapper(name: &str) -> bool {
    !matches!(name, "chrt" | "npx" | "bunx" | "busybox" | "!") && lookup_wrapper(name).is_some()
}

fn strip_prefixes(input: &[String]) -> (Vec<String>, BTreeMap<String, String>) {
    let mut slice = input;
    let mut env = BTreeMap::new();
    loop {
        let Some(first) = slice.first() else {
            return (Vec::new(), env);
        };
        if let Some((name, val)) = parse_assignment(first) {
            if is_git_config_env(name) {
                env.insert(name.to_owned(), val.to_owned());
            }
            slice = slice.get(1..).unwrap_or(&[]);
        } else if KEYWORDS.contains(&first.as_str()) {
            slice = slice.get(1..).unwrap_or(&[]);
        } else if first == "function" {
            slice = slice.get(2..).unwrap_or(&[]);
        } else {
            let cmd = wrapper_name(Some(first.as_str()));
            if is_raw_git_wrapper(&cmd)
                && let Some(spec) = lookup_wrapper(&cmd)
            {
                slice = slice.get(1..).unwrap_or(&[]);
                while let Some(opt) = slice.first() {
                    if !opt.starts_with('-') || opt == "--" {
                        break;
                    }
                    let step = if takes_value(spec.values, opt) { 2 } else { 1 };
                    slice = slice.get(step..).unwrap_or(&[]);
                }
                if slice.first().map(String::as_str) == Some("--") {
                    slice = slice.get(1..).unwrap_or(&[]);
                }
                slice = slice.get(spec.operands..).unwrap_or(&[]);
            } else {
                return (slice.to_vec(), env);
            }
        }
    }
}

fn assigns(segment: &Segment, vars: &mut BTreeMap<String, String>) -> bool {
    let words = if segment.words.first().map(String::as_str) == Some("export") {
        segment.words.get(1..).unwrap_or(&[])
    } else {
        segment.words.as_slice()
    };
    let only = !words.is_empty() && words.iter().all(|w| parse_plain_assignment(w).is_some());
    if only {
        for word in words {
            if let Some((name, val)) = parse_plain_assignment(word) {
                if val
                    .bytes()
                    .any(|b| matches!(b, b'$' | b'`' | b'*' | b'?' | b'['))
                {
                    vars.remove(name);
                } else {
                    vars.insert(name.to_owned(), val.to_owned());
                }
            }
        }
        return true;
    }
    let clears = words
        .first()
        .is_some_and(|w| KEYWORDS.contains(&w.as_str()))
        || words
            .iter()
            .any(|w| REBINDS.contains(&w.as_str()) || is_plus_assign(w));
    if clears {
        for word in words {
            let key = word
                .split_once("+=")
                .or_else(|| word.split_once('='))
                .map_or(word.as_str(), |(k, _)| k);
            vars.remove(key);
        }
    }
    false
}

fn is_plus_assign(word: &str) -> bool {
    word.split_once("+=").is_some_and(|(lhs, _)| {
        !lhs.is_empty() && lhs.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

fn with_assigned(segment: &Segment, vars: &BTreeMap<String, String>) -> Vec<String> {
    if vars.is_empty() || segment.expands.is_empty() {
        return segment.words.clone();
    }
    segment
        .words
        .iter()
        .enumerate()
        .map(|(idx, word)| {
            if segment.expands.contains(&idx) {
                substitute_vars(word, vars)
            } else {
                word.clone()
            }
        })
        .collect()
}

fn substitute_vars(word: &str, vars: &BTreeMap<String, String>) -> String {
    let bytes = word.as_bytes();
    let mut out = String::with_capacity(word.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes.get(i) == Some(&b'$') {
            if bytes.get(i + 1) == Some(&b'{') {
                let start = i + 2;
                let mut end = start;
                while bytes
                    .get(end)
                    .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
                {
                    end += 1;
                }
                if end > start && bytes.get(end) == Some(&b'}') {
                    if let Some(name) = word.get(start..end) {
                        if let Some(val) = vars.get(name) {
                            out.push_str(val);
                        } else if let Some(whole) = word.get(i..=end) {
                            out.push_str(whole);
                        }
                    }
                    i = end + 1;
                    continue;
                }
            } else {
                let start = i + 1;
                let mut end = start;
                while bytes
                    .get(end)
                    .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
                {
                    end += 1;
                }
                if end > start {
                    if let Some(name) = word.get(start..end) {
                        if let Some(val) = vars.get(name) {
                            out.push_str(val);
                        } else if let Some(whole) = word.get(i..end) {
                            out.push_str(whole);
                        }
                    }
                    i = end;
                    continue;
                }
            }
        }
        if let Some(ch) = word.get(i..).and_then(|s| s.chars().next()) {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn literal_output(segment: Option<&Segment>) -> Option<String> {
    let seg = segment?;
    if !seg.pipe {
        return None;
    }
    let (words, _) = strip_prefixes(&seg.words);
    let name = wrapper_name(words.first().map(String::as_str));
    if name == "echo" {
        let mut idx = 1usize;
        while let Some(w) = words.get(idx) {
            if let Some(flags) = w.strip_prefix('-')
                && !flags.is_empty()
                && flags.bytes().all(|b| matches!(b, b'n' | b'e' | b'E'))
            {
                idx += 1;
                continue;
            }
            break;
        }
        return Some(words.get(idx..).unwrap_or(&[]).join(" "));
    }
    if name == "printf" {
        let fmt = words.get(1).map_or("", String::as_str);
        let rest = words.get(2..).unwrap_or(&[]);
        let raw = if rest.is_empty() {
            fmt.to_owned()
        } else {
            rest.join("\n")
        };
        return Some(raw.replace("\\n", "\n"));
    }
    if name == "cat" && words.len() == 1 && !seg.stdin.is_empty() {
        return Some(seg.stdin.join("\n"));
    }
    None
}

fn is_script_flag(word: &str) -> bool {
    let Some(rest) = word.strip_prefix('-') else {
        return false;
    };
    !rest.is_empty()
        && rest.bytes().all(|b| b.is_ascii_alphabetic())
        && rest.bytes().any(|b| b == b'c')
}

fn process_substitution_text(word: &str) -> Option<String> {
    let inner = word.strip_prefix("<(")?.strip_suffix(')')?;
    let mut segs = segments_of(inner, ShellDialect::Posix, SegmentOptions::default());
    if segs.len() != 1 {
        return None;
    }
    let mut seg = segs.pop()?;
    seg.pipe = true;
    literal_output(Some(&seg))
}

fn raw_shell_script(words: &[String], stdin: Option<&str>) -> Option<String> {
    if let Some(flag) = words
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, w)| is_script_flag(w))
        .map(|(i, _)| i)
    {
        let idx = if words.get(flag + 1).map(String::as_str) == Some("--") {
            flag + 2
        } else {
            flag + 1
        };
        return words.get(idx).cloned();
    }
    if let Some(operand) = words
        .get(1..)
        .and_then(|s| s.iter().find(|w| !w.starts_with('-')))
    {
        return process_substitution_text(operand);
    }
    stdin.map(str::to_owned)
}

fn stdin_of(segment: &Segment, previous: Option<&Segment>) -> Option<String> {
    if !segment.stdin.is_empty() {
        Some(segment.stdin.join("\n"))
    } else {
        literal_output(previous)
    }
}

fn cd_target(words: &[String]) -> Option<&str> {
    let args = words.get(1..)?;
    if let Some(idx) = args
        .iter()
        .position(|w| w.eq_ignore_ascii_case("-path") || w.eq_ignore_ascii_case("-literalpath"))
    {
        return args.get(idx + 1).map(String::as_str);
    }
    args.iter()
        .find(|w| *w == "-" || !w.starts_with('-'))
        .map(String::as_str)
}

fn replace_here_prefix(raw: &str) -> String {
    for prefix in ["$PWD", "${PWD}", "`pwd`"] {
        if let Some(rest) = raw.strip_prefix(prefix)
            && (rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\'))
        {
            return format!(".{rest}");
        }
    }
    if let Some(after_open) = raw.strip_prefix("$(")
        && let Some(close) = after_open.find(')')
    {
        let inner = after_open.get(..close).unwrap_or("").trim();
        let rest = after_open.get(close + 1..).unwrap_or("");
        let rest_ok = rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\');
        if rest_ok {
            let parts: Vec<&str> = inner.split_whitespace().collect();
            if parts.as_slice() == ["pwd"]
                || parts.as_slice() == ["git", "rev-parse", "--show-toplevel"]
            {
                return format!(".{rest}");
            }
        }
    }
    raw.to_owned()
}

fn is_absolute_path(value: &str) -> bool {
    value.starts_with('/')
        || value.starts_with("\\\\")
        || (value.len() >= 3
            && value
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphabetic)
            && value.as_bytes().get(1) == Some(&b':')
            && matches!(value.as_bytes().get(2), Some(b'/' | b'\\')))
}

fn join_dir(base: &DirState, raw: &str, home: Option<&str>) -> DirState {
    let next = replace_here_prefix(raw);
    if *base == DirState::Unknown
        || next == "-"
        || next.bytes().any(|b| matches!(b, b'$' | b'`' | b'*' | b'?'))
    {
        return DirState::Unknown;
    }
    let expanded = if next == "~" {
        match home {
            Some(h) => h.to_owned(),
            None => next,
        }
    } else if let Some(rest) = next.strip_prefix("~/") {
        match home {
            Some(h) => join_posix_paths(h, rest),
            None => next,
        }
    } else {
        next
    };
    match base {
        DirState::Current => DirState::Known(expanded),
        DirState::Known(b) => {
            if is_absolute_path(&expanded) {
                DirState::Known(expanded)
            } else {
                DirState::Known(join_posix_paths(b, &expanded))
            }
        }
        DirState::Unknown => DirState::Unknown,
    }
}

fn join_posix_paths(base: &str, rel: &str) -> String {
    let combined = if base.is_empty() {
        rel.to_owned()
    } else if rel.is_empty() {
        base.to_owned()
    } else if base.ends_with('/') {
        format!("{base}{rel}")
    } else {
        format!("{base}/{rel}")
    };
    normalize_posix(&combined)
}

fn normalize_posix(raw: &str) -> String {
    let abs = raw.starts_with('/');
    let trailing_slash = raw.len() > 1 && raw.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(&last) = parts.last()
                && last != ".."
            {
                parts.pop();
                continue;
            }
            if !abs {
                parts.push("..");
            }
        } else {
            parts.push(seg);
        }
    }
    let mut out = if abs {
        format!("/{}", parts.join("/"))
    } else if parts.is_empty() {
        ".".to_owned()
    } else {
        parts.join("/")
    };
    if trailing_slash && !out.ends_with('/') {
        out.push('/');
    }
    out
}

fn strip_dot_git_suffix(path: &str) -> &str {
    let trimmed = path.trim_end_matches(['/', '\\']);
    if trimmed == ".git" {
        return ".";
    }
    if let Some(before) = trimmed.strip_suffix(".git") {
        let stripped = before.trim_end_matches(['/', '\\']);
        if before.len() > stripped.len() {
            return if stripped.is_empty() { "." } else { stripped };
        }
    }
    path
}

fn git_invocation(
    words: &[String],
    dir: DirState,
    env: BTreeMap<String, String>,
    stdin: Option<String>,
    home: Option<&str>,
) -> RawInvocation {
    let mut here = dir;
    let mut config = Vec::new();
    let mut git_dir = env.get("GIT_DIR").cloned();
    let mut index = 0usize;
    while let Some(word) = words.get(index) {
        if word == "-C" {
            if let Some(next) = words.get(index + 1)
                && !next.is_empty()
            {
                here = join_dir(&here, next, home);
                index += 1;
            }
        } else if GIT_CONFIG_OPTIONS.contains(&word.as_str()) {
            if word == "--git-dir" {
                git_dir = words.get(index + 1).cloned();
            }
            if let Some(next) = words.get(index + 1) {
                config.push(word.clone());
                config.push(next.clone());
                index += 1;
            }
        } else if word.starts_with("--config-env=") || word.starts_with("--git-dir=") {
            if let Some(val) = word.strip_prefix("--git-dir=") {
                git_dir = Some(val.to_owned());
            }
            config.push(word.clone());
        } else if GIT_VALUE_OPTIONS.contains(&word.as_str()) {
            index += 1;
        } else if !word.starts_with('-') {
            break;
        }
        index += 1;
    }
    if let Some(common) = env.get("GIT_COMMON_DIR")
        && !common.is_empty()
    {
        git_dir = Some(common.clone());
    }
    if let Some(gd) = git_dir
        && !gd.is_empty()
    {
        let repo_root = strip_dot_git_suffix(&gd);
        here = join_dir(&here, repo_root, home);
    }
    RawInvocation {
        tool: RawTool::Git,
        dir: here,
        args: words.get(index..).unwrap_or(&[]).to_vec(),
        config,
        env,
        stdin,
        expanded: ExpandedArgs::None,
    }
}

fn abbreviates(arg: &str, option: &str, shortest: &str) -> bool {
    arg.starts_with(shortest) && option.starts_with(arg)
}

fn is_short_flag_with(arg: &str, needle: u8) -> bool {
    let Some(rest) = arg.strip_prefix('-') else {
        return false;
    };
    !rest.is_empty()
        && rest.bytes().all(|b| b.is_ascii_alphabetic())
        && rest.bytes().any(|b| b == needle)
}

fn is_current_branch_sub(destination: &str) -> bool {
    let Some(inner) = destination
        .strip_prefix("$(")
        .and_then(|s| s.strip_suffix(')'))
    else {
        return false;
    };
    let parts: Vec<&str> = inner.split_whitespace().collect();
    parts.as_slice() == ["git", "branch", "--show-current"]
        || parts.as_slice() == ["git", "rev-parse", "--abbrev-ref", "HEAD"]
        || parts.as_slice() == ["git", "symbolic-ref", "--short", "HEAD"]
}

enum PushDest {
    Branch(Option<String>),
    Tag(String),
    OtherRef,
}

fn push_destination(destination: &str) -> PushDest {
    if destination == "HEAD" || destination == "@" || is_current_branch_sub(destination) {
        return PushDest::Branch(None);
    }
    if let Some(branch) = destination.strip_prefix("refs/heads/") {
        return PushDest::Branch(Some(branch.to_owned()));
    }
    if let Some(tag) = destination.strip_prefix("refs/tags/") {
        return PushDest::Tag(tag.to_owned());
    }
    if destination.starts_with("refs/") {
        return PushDest::OtherRef;
    }
    PushDest::Branch(Some(destination.to_owned()))
}

#[must_use]
pub fn push_action(args: &[String]) -> Option<RawAction> {
    let mut force = false;
    let mut lease = false;
    let mut wholesale = false;
    let mut all_tags = false;
    let mut deletes = false;
    let mut all_branches = false;
    let mut mirror = false;
    let mut follow_tags = false;
    let mut transport = false;
    let mut remote: Option<String> = None;
    let mut dry_run = false;
    let mut positionals: Vec<String> = Vec::new();

    let mut index = 1usize;
    while let Some(arg) = args.get(index) {
        if arg == "--" {
            if let Some(rest) = args.get(index + 1..) {
                positionals.extend(rest.iter().cloned());
            }
            break;
        }
        if abbreviates(arg, "--dry-run", "--dr") || is_short_flag_with(arg, b'n') {
            dry_run = true;
        } else if abbreviates(arg, "--no-dry-run", "--no-dr") {
            dry_run = false;
        } else if arg == "--repo" {
            index += 1;
            remote = args.get(index).cloned();
        } else if let Some(val) = arg.strip_prefix("--repo=") {
            remote = Some(val.to_owned());
        } else if arg == "--receive-pack"
            || arg == "--exec"
            || arg.starts_with("--receive-pack=")
            || arg.starts_with("--exec=")
        {
            transport = true;
            if !arg.contains('=') {
                index += 1;
            }
        } else if PUSH_VALUE_OPTIONS.contains(&arg.as_str()) {
            index += 1;
        } else if abbreviates(arg, "--follow-tags", "--fol") {
            follow_tags = true;
        } else if arg == "--no-follow-tags" {
            follow_tags = false;
        } else if arg == "--force" || is_short_flag_with(arg, b'f') {
            force = true;
        } else if arg.starts_with("--force-with-lease") || arg == "--force-if-includes" {
            lease = true;
        } else if arg == "--delete" || arg == "-d" {
            deletes = true;
        } else if abbreviates(arg, "--tags", "--ta") {
            all_tags = true;
            wholesale = true;
        } else if arg == "--all" || arg == "--branches" {
            all_branches = true;
            wholesale = true;
        } else if abbreviates(arg, "--mirror", "--m") {
            mirror = true;
            wholesale = true;
        } else if !arg.starts_with('-') {
            positionals.push(arg.clone());
        }
        index += 1;
    }

    if dry_run {
        return None;
    }

    let specs = if remote.is_none() {
        positionals.get(1..).unwrap_or(&[])
    } else {
        positionals.as_slice()
    };
    if remote.is_none() {
        remote = positionals.first().cloned();
    }

    let mut spec_force = false;
    let mut matching = false;
    let mut targets: Vec<Option<String>> = Vec::new();
    let mut spec_all_tags = false;
    let mut tags: Vec<String> = Vec::new();
    let mut deleted: Vec<String> = Vec::new();
    let mut globs: Vec<PushGlob> = Vec::new();

    for raw in specs {
        let spec = if let Some(stripped) = raw.strip_prefix('+') {
            spec_force = true;
            stripped
        } else {
            raw.as_str()
        };
        if spec.starts_with('^') {
            continue;
        }
        if spec == ":" {
            matching = true;
            continue;
        }
        let colon = spec.find(':');
        let (source, destination) = match colon {
            Some(c) => (spec.get(..c).unwrap_or(""), spec.get(c + 1..).unwrap_or("")),
            None => (spec, spec),
        };
        if destination.is_empty() {
            continue;
        }
        if matches!(source, "refs/*" | "refs/tags/*") {
            spec_all_tags = true;
        }
        if destination.contains('*') {
            globs.push(PushGlob {
                source: source.to_owned(),
                destination: destination.to_owned(),
            });
            continue;
        }
        match push_destination(destination) {
            PushDest::Tag(t) => tags.push(t),
            PushDest::OtherRef => {}
            PushDest::Branch(name) => {
                if colon == Some(0)
                    && let Some(ref b) = name
                {
                    deleted.push(b.clone());
                }
                targets.push(name);
            }
        }
    }

    let implicit = specs.is_empty() && !wholesale;
    if implicit {
        targets.push(None);
    }

    Some(RawAction::Push {
        targets,
        blind_force: (force || spec_force) && !lease,
        remote,
        tags,
        all_tags: all_tags || spec_all_tags,
        deletes,
        deleted,
        all_branches,
        mirror,
        implicit,
        globs,
        matching,
        follow_tags,
        transport,
    })
}

fn asks_help(invocation: &RawInvocation) -> bool {
    let args = &invocation.args;
    if args.first().map(String::as_str) == Some("help")
        || (invocation.tool != RawTool::Git && args.get(1).map(String::as_str) == Some("help"))
    {
        return true;
    }
    let values = match invocation.tool {
        RawTool::Git => GIT_HELP_VALUES,
        RawTool::Gh => GH_HELP_VALUES,
        RawTool::Glab => GLAB_HELP_VALUES,
    };
    let mut index = 0usize;
    while let Some(arg) = args.get(index) {
        if arg == "--" {
            return false;
        }
        if arg == "--help" || arg == "-h" {
            return true;
        }
        if values.contains(&arg.as_str()) {
            index += 1;
        }
        index += 1;
    }
    false
}

fn committing_option_skips_commit(verb: &str, arg: &str) -> bool {
    if matches!(arg, "--abort" | "--quit") {
        return true;
    }
    match verb {
        "cherry-pick" | "revert" => {
            if arg == "--no-commit" {
                return true;
            }
            if let Some(rest) = arg.strip_prefix('-') {
                let bytes = rest.as_bytes();
                if let Some(pos) = bytes.iter().position(|&b| b == b'n') {
                    let before_ok = bytes
                        .get(..pos)
                        .unwrap_or(&[])
                        .iter()
                        .all(|&b| matches!(b, b'e' | b's' | b'r' | b'x'));
                    let after_ok = bytes
                        .get(pos + 1..)
                        .unwrap_or(&[])
                        .iter()
                        .all(u8::is_ascii_alphabetic);
                    return before_ok && after_ok;
                }
            }
            false
        }
        "am" => arg == "--show-current-patch" || arg.starts_with("--show-current-patch="),
        "merge" => matches!(arg, "--no-commit" | "--squash" | "--ff-only"),
        _ => false,
    }
}

fn subtree_push(args: &[String]) -> Option<RawAction> {
    let mut positionals: Vec<String> = Vec::new();
    let mut index = 2usize;
    while let Some(arg) = args.get(index) {
        if matches!(arg.as_str(), "-P" | "--prefix" | "-m" | "--message") {
            index += 1;
        } else if !arg.starts_with('-') {
            positionals.push(arg.clone());
        }
        index += 1;
    }
    let remote = positionals.first()?;
    let branch = positionals.get(1)?;
    push_action(&[
        "push".to_owned(),
        remote.clone(),
        format!("HEAD:refs/heads/{branch}"),
    ])
}

#[must_use]
pub fn raw_action(invocation: &RawInvocation) -> Option<RawAction> {
    let args = &invocation.args;
    if invocation.tool != RawTool::Git && args.first().map(String::as_str) == Some("api") {
        let forge = match invocation.tool {
            RawTool::Gh => Forge::Gh,
            RawTool::Glab => Forge::Glab,
            RawTool::Git => return None,
        };
        return api_action(
            forge,
            args,
            invocation.stdin.as_deref(),
            &invocation.expanded,
        );
    }
    if asks_help(invocation) {
        return None;
    }
    let first = args.first().map(String::as_str)?;
    if invocation.tool == RawTool::Git {
        let second = args.get(1).map(String::as_str);
        if first == "commit" {
            if args.iter().any(|a| a == "--dry-run") {
                return None;
            }
            return Some(RawAction::Commit {
                amend: args.iter().any(|a| a == "--amend"),
            });
        }
        if matches!(first, "cherry-pick" | "revert" | "am" | "merge") {
            let skipped = args.iter().enumerate().any(|(at, arg)| {
                let prev_is_val = at
                    .checked_sub(1)
                    .and_then(|p| args.get(p))
                    .is_some_and(|prev| GIT_HELP_VALUES.contains(&prev.as_str()));
                !prev_is_val && committing_option_skips_commit(first, arg)
            });
            return if skipped {
                None
            } else {
                Some(RawAction::History {
                    verb: first.to_owned(),
                })
            };
        }
        if first == "push" {
            return push_action(args);
        }
        if first == "send-pack" {
            let mut synthesized = vec!["push".to_owned()];
            let mut has_stdin = false;
            for arg in args.get(1..).unwrap_or(&[]) {
                if arg == "--stdin" {
                    has_stdin = true;
                } else {
                    synthesized.push(arg.clone());
                }
            }
            if has_stdin && let Some(stdin) = &invocation.stdin {
                for tok in stdin.split_whitespace() {
                    synthesized.push(tok.to_owned());
                }
            }
            return push_action(&synthesized);
        }
        if first == "subtree" && second == Some("push") {
            return subtree_push(args);
        }
        return None;
    }

    let forge = match invocation.tool {
        RawTool::Gh => Forge::Gh,
        RawTool::Glab => Forge::Glab,
        RawTool::Git => return None,
    };
    let noun = match forge {
        Forge::Gh => "pr",
        Forge::Glab => "mr",
    };
    if first != noun && first != "release" {
        return None;
    }
    let values = match forge {
        Forge::Gh => GH_HELP_VALUES,
        Forge::Glab => GLAB_HELP_VALUES,
    };
    let mut second: Option<&str> = None;
    let mut repo: Option<String> = None;
    let mut index = 1usize;
    while let Some(arg) = args.get(index) {
        if arg == "-R" || arg == "--repo" {
            index += 1;
            repo = args.get(index).cloned();
        } else if let Some(val) = arg.strip_prefix("--repo=") {
            repo = Some(val.to_owned());
        } else if let Some(val) = arg.strip_prefix("-R") {
            repo = Some(val.strip_prefix('=').unwrap_or(val).to_owned());
        } else if values.contains(&arg.as_str()) {
            index += 1;
        } else if !arg.starts_with('-') && second.is_none() {
            second = Some(arg.as_str());
        }
        index += 1;
    }

    if first == "release" {
        let is_write = match forge {
            Forge::Gh => matches!(second, Some("create" | "edit" | "delete")),
            Forge::Glab => matches!(second, Some("create")),
        };
        return is_write.then_some(RawAction::Forge {
            forge,
            grant: ForgeGrant::Release,
            repo,
        });
    }
    match second {
        Some("merge") => Some(RawAction::Merge {
            forge,
            via_api: false,
            repo,
        }),
        Some("create") => Some(RawAction::PrCreate { forge, repo }),
        Some("edit" | "ready") if forge == Forge::Gh => Some(RawAction::Forge {
            forge,
            grant: ForgeGrant::Pr,
            repo,
        }),
        Some("update") if forge == Forge::Glab => Some(RawAction::Forge {
            forge,
            grant: ForgeGrant::Pr,
            repo,
        }),
        Some("view" | "checks" | "status" | "ci" | "list") => Some(RawAction::PrRead { forge }),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RefShape {
    Ref,
    Branch,
    Tag,
}

fn is_plain_ref(s: &str) -> bool {
    if !(s.starts_with("refs/heads/") || s.starts_with("refs/tags/")) {
        return false;
    }
    if s.contains("..") {
        return false;
    }
    let after = if s.starts_with("refs/heads/") {
        s.get("refs/heads/".len()..).unwrap_or("")
    } else {
        s.get("refs/tags/".len()..).unwrap_or("")
    };
    !after.is_empty()
        && !s
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '$' | '`' | '\\' | '%'))
}

fn ref_write(forge: Forge, shapes: &[RefShape], named: &[String], certain: bool) -> RawAction {
    let sure = certain && !named.is_empty() && named.iter().all(|r| is_plain_ref(r));
    let tags = !sure || named.iter().any(|r| r.starts_with("refs/tags/"));
    let heads = !sure || named.iter().any(|r| r.starts_with("refs/heads/"));
    let has_ref = shapes.contains(&RefShape::Ref);
    let has_tag = shapes.contains(&RefShape::Tag);
    let has_branch = shapes.contains(&RefShape::Branch);
    RawAction::RefWrite {
        forge,
        tag: has_tag || (has_ref && tags),
        branch: has_branch || (has_ref && heads),
        ref_name: if has_ref && sure {
            named.first().cloned()
        } else {
            None
        },
        repo: None,
        setting: false,
        unread: false,
    }
}

fn route_of(endpoint: &str) -> String {
    let mut collapsed = String::with_capacity(endpoint.len());
    let mut prev_colon = false;
    let mut prev_slash = false;
    for ch in endpoint.chars() {
        if ch == '?' || ch == '#' {
            break;
        }
        if ch == '/' {
            if prev_slash && !prev_colon {
                continue;
            }
            collapsed.push('/');
            prev_slash = true;
            continue;
        }
        prev_colon = ch == ':';
        prev_slash = false;
        collapsed.push(ch);
    }

    let bytes = collapsed.as_bytes();
    let mut out = String::with_capacity(collapsed.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes.get(i) == Some(&b'%')
            && let Some(hex_bytes) = bytes.get(i + 1..i + 3)
            && let Ok(hex_str) = std::str::from_utf8(hex_bytes)
            && let Ok(code) = u8::from_str_radix(hex_str, 16)
            && (code.is_ascii_alphanumeric() || matches!(code, b'_' | b'.' | b'~' | b'-'))
        {
            out.push(char::from(code));
            i += 3;
            continue;
        }
        if let Some(ch) = collapsed.get(i..).and_then(|s| s.chars().next()) {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes.get(i) == Some(&b'%') {
            let hex = bytes.get(i + 1..i + 3)?;
            let hex_str = std::str::from_utf8(hex).ok()?;
            let byte = u8::from_str_radix(hex_str, 16).ok()?;
            out.push(byte);
            i += 3;
        } else {
            out.push(*bytes.get(i)?);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn provably_read(query: &str) -> bool {
    let trimmed =
        query.trim_start_matches(|c: char| c.is_whitespace() || c == ',' || c == '\u{FEFF}');
    let starts_read = if trimmed.starts_with('{') {
        true
    } else if let Some(after) = trimmed.strip_prefix("query") {
        let after_ws =
            after.trim_start_matches(|c: char| c.is_whitespace() || c == ',' || c == '\u{FEFF}');
        after_ws.starts_with('(') || after_ws.starts_with('{')
    } else {
        false
    };
    starts_read && !has_word(query, "mutation") && !has_word(query, "subscription")
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn has_word(haystack: &str, needle: &str) -> bool {
    let bytes = haystack.as_bytes();
    let mut start = 0usize;
    while let Some(rel) = haystack.get(start..).and_then(|s| s.find(needle)) {
        let pos = start + rel;
        let end = pos + needle.len();
        let before_ok = pos == 0 || !bytes.get(pos - 1).copied().is_some_and(is_word_byte);
        let after_ok = !bytes.get(end).copied().is_some_and(is_word_byte);
        if before_ok && after_ok {
            return true;
        }
        start = pos + 1;
    }
    false
}

fn has_called_graphql(haystack: &str, names: &[&str]) -> bool {
    let bytes = haystack.as_bytes();
    for &needle in names {
        let mut start = 0usize;
        while let Some(rel) = haystack.get(start..).and_then(|s| s.find(needle)) {
            let pos = start + rel;
            let end = pos + needle.len();
            let before_ok = pos == 0 || !bytes.get(pos - 1).copied().is_some_and(is_word_byte);
            let after_word_ok = !bytes.get(end).copied().is_some_and(is_word_byte);
            if before_ok
                && after_word_ok
                && followed_by_graphql_lparen(haystack.get(end..).unwrap_or(""))
            {
                return true;
            }
            start = pos + 1;
        }
    }
    false
}

fn followed_by_graphql_lparen(rest: &str) -> bool {
    let mut slice = rest;
    loop {
        slice =
            slice.trim_start_matches(|c: char| c.is_whitespace() || c == ',' || c == '\u{FEFF}');
        if let Some(after_hash) = slice.strip_prefix('#') {
            if let Some(nl) = after_hash.find(['\n', '\r']) {
                slice = after_hash.get(nl + 1..).unwrap_or("");
                continue;
            }
            return false;
        }
        return slice.starts_with('(');
    }
}

fn tokenize_graphql(query: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let bytes = query.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let Some(rest) = query.get(i..) else {
            break;
        };
        let Some(ch) = rest.chars().next() else {
            break;
        };
        if ch.is_whitespace() || ch == ',' || ch == '\u{FEFF}' {
            i += ch.len_utf8();
            continue;
        }
        if ch == '#' {
            let start = i;
            i += 1;
            while i < bytes.len() && !matches!(bytes.get(i), Some(b'\n' | b'\r')) {
                i += 1;
            }
            if let Some(tok) = query.get(start..i) {
                tokens.push(tok);
            }
            continue;
        }
        if ch == '"' {
            let start = i;
            i += 1;
            let mut closed = false;
            while i < bytes.len() {
                match bytes.get(i) {
                    Some(b'"') => {
                        i += 1;
                        closed = true;
                        break;
                    }
                    Some(b'\n' | b'\r') => break,
                    _ => i += 1,
                }
            }
            if closed {
                if let Some(tok) = query.get(start..i) {
                    tokens.push(tok);
                }
            } else if let Some(tok) = query.get(start..start + 1) {
                tokens.push(tok);
                i = start + 1;
            }
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' {
            let start = i;
            i += 1;
            while bytes
                .get(i)
                .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
            {
                i += 1;
            }
            if let Some(tok) = query.get(start..i) {
                tokens.push(tok);
            }
            continue;
        }
        let next = i + ch.len_utf8();
        if let Some(tok) = query.get(i..next) {
            tokens.push(tok);
        }
        i = next;
    }
    tokens
}

fn created_refs(query: &str) -> Option<Vec<String>> {
    if query.contains('\\') || query.contains('$') || query.contains("\"\"\"") {
        return None;
    }
    let tokens = tokenize_graphql(query);
    let mut named = Vec::new();
    for at in 0..tokens.len() {
        if tokens.get(at).copied() != Some("createRef") {
            continue;
        }
        let args: Vec<&str> = tokens
            .get(at + 1..)
            .unwrap_or(&[])
            .iter()
            .copied()
            .filter(|t| !t.starts_with('#'))
            .collect();
        if args.first().copied() != Some("(") {
            continue;
        }
        let mut depth = 0i32;
        let mut names: Vec<&str> = Vec::new();
        for (idx, &tok) in args.iter().enumerate() {
            if matches!(tok, "(" | "{" | "[") {
                depth += 1;
            } else if matches!(tok, ")" | "}" | "]") {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            } else if tok == "name" && args.get(idx + 1).copied() == Some(":") {
                names.push(args.get(idx + 2).copied().unwrap_or(""));
            }
        }
        if depth != 0 || names.len() != 1 {
            return None;
        }
        let lit = *names.first()?;
        let unquoted = lit.strip_prefix('"')?.strip_suffix('"')?;
        named.push(unquoted.to_owned());
    }
    Some(named)
}

#[derive(Debug)]
enum MiniJson {
    Str(String),
    Obj(Vec<(String, MiniJson)>),
    Arr(Vec<MiniJson>),
    Other,
}

struct JsonScanner<'a> {
    src: &'a str,
    pos: usize,
    depth: usize,
}

impl<'a> JsonScanner<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            pos: 0,
            depth: 0,
        }
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.src.as_bytes().get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.src.as_bytes().get(self.pos).copied()
    }

    fn parse_value(&mut self) -> Option<MiniJson> {
        self.skip_ws();
        match self.peek()? {
            b'"' => self.parse_string().map(MiniJson::Str),
            b'{' => self.parse_object(),
            b'[' => self.parse_array(),
            b't' => self.consume_lit("true").then_some(MiniJson::Other),
            b'f' => self.consume_lit("false").then_some(MiniJson::Other),
            b'n' => self.consume_lit("null").then_some(MiniJson::Other),
            b'-' | b'0'..=b'9' => self.parse_number().then_some(MiniJson::Other),
            _ => None,
        }
    }

    fn consume_lit(&mut self, lit: &str) -> bool {
        if self.src.get(self.pos..).is_some_and(|s| s.starts_with(lit)) {
            self.pos += lit.len();
            true
        } else {
            false
        }
    }

    fn parse_number(&mut self) -> bool {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        let digits_start = self.pos;
        while self.peek().is_some_and(|b| b.is_ascii_digit()) {
            self.pos += 1;
        }
        if self.pos == digits_start {
            self.pos = start;
            return false;
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            let frac = self.pos;
            while self.peek().is_some_and(|b| b.is_ascii_digit()) {
                self.pos += 1;
            }
            if self.pos == frac {
                return false;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            let exp = self.pos;
            while self.peek().is_some_and(|b| b.is_ascii_digit()) {
                self.pos += 1;
            }
            if self.pos == exp {
                return false;
            }
        }
        true
    }

    fn parse_string(&mut self) -> Option<String> {
        if self.peek() != Some(b'"') {
            return None;
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.src.len() {
            let b = self.peek()?;
            if b == b'"' {
                self.pos += 1;
                return Some(out);
            }
            if b < 0x20 {
                return None;
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = self.peek()?;
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let hex = self.src.get(self.pos..self.pos + 4)?;
                        let code = u16::from_str_radix(hex, 16).ok()?;
                        self.pos += 4;
                        if (0xD800..=0xDBFF).contains(&code)
                            && self.src.get(self.pos..self.pos + 2) == Some("\\u")
                            && let Some(lo_hex) = self.src.get(self.pos + 2..self.pos + 6)
                            && let Ok(lo) = u16::from_str_radix(lo_hex, 16)
                            && (0xDC00..=0xDFFF).contains(&lo)
                        {
                            self.pos += 6;
                            let combined = 0x10000
                                + (((u32::from(code) - 0xD800) << 10) | (u32::from(lo) - 0xDC00));
                            out.push(char::from_u32(combined)?);
                        } else {
                            out.push(char::from_u32(u32::from(code))?);
                        }
                    }
                    _ => return None,
                }
            } else {
                let ch = self.src.get(self.pos..)?.chars().next()?;
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        None
    }

    fn parse_object(&mut self) -> Option<MiniJson> {
        if self.depth >= 64 {
            return None;
        }
        self.depth += 1;
        self.pos += 1;
        let mut entries = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            self.depth -= 1;
            return Some(MiniJson::Obj(entries));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return None;
            }
            self.pos += 1;
            let val = self.parse_value()?;
            entries.push((key, val));
            self.skip_ws();
            match self.peek()? {
                b',' => {
                    self.pos += 1;
                }
                b'}' => {
                    self.pos += 1;
                    self.depth -= 1;
                    return Some(MiniJson::Obj(entries));
                }
                _ => return None,
            }
        }
    }

    fn parse_array(&mut self) -> Option<MiniJson> {
        if self.depth >= 64 {
            return None;
        }
        self.depth += 1;
        self.pos += 1;
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            self.depth -= 1;
            return Some(MiniJson::Arr(items));
        }
        loop {
            let val = self.parse_value()?;
            items.push(val);
            self.skip_ws();
            match self.peek()? {
                b',' => {
                    self.pos += 1;
                }
                b']' => {
                    self.pos += 1;
                    self.depth -= 1;
                    return Some(MiniJson::Arr(items));
                }
                _ => return None,
            }
        }
    }
}

fn parse_mini_json(text: &str) -> Option<MiniJson> {
    let mut scanner = JsonScanner::new(text);
    let val = scanner.parse_value()?;
    scanner.skip_ws();
    if scanner.pos == text.len() {
        Some(val)
    } else {
        None
    }
}

fn collect_json_strings(val: &MiniJson, out: &mut Vec<String>) {
    match val {
        MiniJson::Str(s) => out.push(s.clone()),
        MiniJson::Obj(entries) => {
            for (k, v) in entries {
                out.push(k.clone());
                collect_json_strings(v, out);
            }
        }
        MiniJson::Arr(items) => {
            for item in items {
                collect_json_strings(item, out);
            }
        }
        MiniJson::Other => {}
    }
}

fn rest_ref(route: &str, fields: &[String], readable: bool) -> (Vec<String>, bool) {
    let lower = route.to_ascii_lowercase();
    for pat in ["/git/refs/", "/git/ref/"] {
        if let Some(pos) = lower.find(pat) {
            let start = pos + pat.len();
            if let Some(rest) = route.get(start..)
                && !rest.is_empty()
            {
                return (vec![format!("refs/{rest}")], true);
            }
        }
    }
    let refs: Vec<String> = fields
        .iter()
        .filter_map(|f| f.strip_prefix("ref=").map(str::to_owned))
        .collect();
    let mentions = fields.iter().filter(|f| f.contains("refs/")).count();
    let certain = readable && refs.len() == 1 && mentions == 1;
    (refs, certain)
}

fn is_gh_repo_prefix(lower: &str) -> Option<&str> {
    let candidates = [lower.strip_prefix('/').unwrap_or(lower), lower];
    for s in candidates {
        if let Some(after) = s.strip_prefix("repos/") {
            let mut segs = after.splitn(3, '/');
            let owner = segs.next().unwrap_or("");
            let repo = segs.next().unwrap_or("");
            let rest = segs.next().unwrap_or("");
            if !owner.is_empty() && !repo.is_empty() {
                return Some(rest);
            }
        }
        if let Some(after) = s.strip_prefix("repositories/") {
            let mut segs = after.splitn(2, '/');
            let id = segs.next().unwrap_or("");
            let rest = segs.next().unwrap_or("");
            if !id.is_empty() {
                return Some(rest);
            }
        }
    }
    for marker in ["/repos/", "/repositories/"] {
        if let Some(pos) = lower.find(marker) {
            let after = lower.get(pos + marker.len()..).unwrap_or("");
            if marker == "/repos/" {
                let mut segs = after.splitn(3, '/');
                let owner = segs.next().unwrap_or("");
                let repo = segs.next().unwrap_or("");
                let rest = segs.next().unwrap_or("");
                if !owner.is_empty() && !repo.is_empty() {
                    return Some(rest);
                }
            } else {
                let mut segs = after.splitn(2, '/');
                let id = segs.next().unwrap_or("");
                let rest = segs.next().unwrap_or("");
                if !id.is_empty() {
                    return Some(rest);
                }
            }
        }
    }
    None
}

fn rest_path_segment_eq_or_prefix(rest: &str, needle: &str) -> bool {
    rest == needle
        || rest
            .strip_prefix(needle)
            .is_some_and(|after| after.starts_with('/'))
}

fn is_api_merge_route(forge: Forge, lower: &str) -> bool {
    let trimmed = lower.trim_end_matches('/');
    match forge {
        Forge::Gh => {
            if trimmed == "merges" || trimmed.ends_with("/merges") {
                return true;
            }
            if let Some(before) = trimmed.strip_suffix("/merge")
                && let Some(pos) = before.rfind("/pulls/")
            {
                let id = before.get(pos + "/pulls/".len()..).unwrap_or("");
                return !id.is_empty() && !id.contains('/');
            }
            if let Some(before) = trimmed.strip_suffix("/merge")
                && let Some(id) = before.strip_prefix("pulls/")
            {
                return !id.is_empty() && !id.contains('/');
            }
            false
        }
        Forge::Glab => {
            if let Some(before) = trimmed.strip_suffix("/merge") {
                if let Some(pos) = before.rfind("/merge_requests/") {
                    let id = before.get(pos + "/merge_requests/".len()..).unwrap_or("");
                    return !id.is_empty() && !id.contains('/');
                }
                if let Some(id) = before.strip_prefix("merge_requests/") {
                    return !id.is_empty() && !id.contains('/');
                }
            }
            false
        }
    }
}

fn is_api_setting_route(forge: Forge, lower: &str) -> bool {
    match forge {
        Forge::Gh => {
            if let Some(rest) = is_gh_repo_prefix(lower) {
                if rest_path_segment_eq_or_prefix(rest, "rulesets")
                    || rest_path_segment_eq_or_prefix(rest, "tags/protection")
                {
                    return true;
                }
                if let Some(after_branches) = rest.strip_prefix("branches/")
                    && let Some(pos) = after_branches.find("/protection")
                    && pos > 0
                {
                    let tail = after_branches
                        .get(pos + "/protection".len()..)
                        .unwrap_or("");
                    if tail.is_empty() || tail.starts_with('/') {
                        return true;
                    }
                }
                if let Some(after_envs) = rest.strip_prefix("environments/") {
                    let mut segs = after_envs.splitn(2, '/');
                    let env_name = segs.next().unwrap_or("");
                    let tail = segs.next().unwrap_or("");
                    if !env_name.is_empty()
                        && rest_path_segment_eq_or_prefix(tail, "deployment-branch-policies")
                    {
                        return true;
                    }
                }
            }
            for after in [
                lower.strip_prefix("orgs/"),
                lower
                    .find("/orgs/")
                    .and_then(|p| lower.get(p + "/orgs/".len()..)),
            ]
            .into_iter()
            .flatten()
            {
                let mut segs = after.splitn(2, '/');
                let org = segs.next().unwrap_or("");
                let tail = segs.next().unwrap_or("");
                if !org.is_empty() && rest_path_segment_eq_or_prefix(tail, "rulesets") {
                    return true;
                }
            }
            false
        }
        Forge::Glab => {
            for prefix in ["projects/", "groups/"] {
                for after in [
                    lower.strip_prefix(prefix),
                    lower
                        .find(&format!("/{prefix}"))
                        .and_then(|p| lower.get(p + prefix.len() + 1..)),
                ]
                .into_iter()
                .flatten()
                {
                    let mut segs = after.splitn(2, '/');
                    let id = segs.next().unwrap_or("");
                    let tail = segs.next().unwrap_or("");
                    if !id.is_empty()
                        && (rest_path_segment_eq_or_prefix(tail, "protected_branches")
                            || rest_path_segment_eq_or_prefix(tail, "protected_tags")
                            || (prefix == "projects/"
                                && rest_path_segment_eq_or_prefix(tail, "push_rule")))
                    {
                        return true;
                    }
                }
            }
            false
        }
    }
}

fn is_api_repository_route(forge: Forge, lower: &str) -> bool {
    let trimmed = lower.trim_end_matches('/');
    match forge {
        Forge::Gh => is_gh_repo_prefix(trimmed).is_some_and(str::is_empty),
        Forge::Glab => {
            let after = trimmed.strip_prefix("projects/").or_else(|| {
                trimmed
                    .find("/projects/")
                    .and_then(|p| trimmed.get(p + "/projects/".len()..))
            });
            after.is_some_and(|id| !id.is_empty() && !id.contains('/'))
        }
    }
}

fn api_ref_shape(forge: Forge, lower: &str) -> Option<RefShape> {
    match forge {
        Forge::Gh => {
            let rest = is_gh_repo_prefix(lower)?;
            if rest_path_segment_eq_or_prefix(rest, "git/refs")
                || rest_path_segment_eq_or_prefix(rest, "git/ref")
            {
                return Some(RefShape::Ref);
            }
            if rest_path_segment_eq_or_prefix(rest, "merge-upstream")
                || rest_path_segment_eq_or_prefix(rest, "contents")
            {
                return Some(RefShape::Branch);
            }
            if let Some(after_branches) = rest.strip_prefix("branches/")
                && let Some(pos) = after_branches.find("/rename")
                && pos > 0
            {
                let tail = after_branches.get(pos + "/rename".len()..).unwrap_or("");
                if tail.is_empty() || tail.starts_with('/') {
                    return Some(RefShape::Branch);
                }
            }
            None
        }
        Forge::Glab => {
            for after in [
                lower.strip_prefix("repository/"),
                lower
                    .find("/repository/")
                    .and_then(|p| lower.get(p + "/repository/".len()..)),
            ]
            .into_iter()
            .flatten()
            {
                if rest_path_segment_eq_or_prefix(after, "tags") {
                    return Some(RefShape::Tag);
                }
                if rest_path_segment_eq_or_prefix(after, "branches")
                    || rest_path_segment_eq_or_prefix(after, "merged_branches")
                    || rest_path_segment_eq_or_prefix(after, "files")
                    || rest_path_segment_eq_or_prefix(after, "submodules")
                {
                    return Some(RefShape::Branch);
                }
                let trimmed = after.trim_end_matches('/');
                if trimmed == "commits" {
                    return Some(RefShape::Branch);
                }
                if let Some(after_commits) = trimmed.strip_prefix("commits/") {
                    let mut segs = after_commits.splitn(2, '/');
                    let sha = segs.next().unwrap_or("");
                    let action = segs.next().unwrap_or("");
                    if !sha.is_empty() && matches!(action, "cherry_pick" | "revert") {
                        return Some(RefShape::Branch);
                    }
                }
            }
            None
        }
    }
}

fn extract_api_repo(forge: Forge, route: &str) -> Option<String> {
    let lower = route.to_ascii_lowercase();
    let named: Option<&str> = match forge {
        Forge::Gh => {
            let repos_slice = lower
                .strip_prefix("repos/")
                .map(|_| route.get("repos/".len()..).unwrap_or(""))
                .or_else(|| {
                    lower
                        .find("/repos/")
                        .and_then(|p| route.get(p + "/repos/".len()..))
                });
            if let Some(after) = repos_slice {
                let mut segs = after.split('/');
                let owner = segs.next().unwrap_or("");
                let repo = segs.next().unwrap_or("");
                if !owner.is_empty()
                    && !repo.is_empty()
                    && !owner.contains('{')
                    && !repo.contains('{')
                {
                    let len = owner.len() + 1 + repo.len();
                    after.get(..len)
                } else {
                    None
                }
            } else {
                let has_repo_id = lower
                    .strip_prefix("repositories/")
                    .or_else(|| {
                        lower
                            .find("/repositories/")
                            .and_then(|p| lower.get(p + "/repositories/".len()..))
                    })
                    .is_some_and(|after| {
                        after.split('/').next().is_some_and(|seg| !seg.is_empty())
                    });
                if has_repo_id { Some("?") } else { None }
            }
        }
        Forge::Glab => {
            let proj_slice = lower
                .strip_prefix("projects/")
                .map(|_| route.get("projects/".len()..).unwrap_or(""))
                .or_else(|| {
                    lower
                        .find("/projects/")
                        .and_then(|p| route.get(p + "/projects/".len()..))
                });
            proj_slice.and_then(|after| {
                let seg = after.split('/').next()?;
                if seg.is_empty() { None } else { Some(seg) }
            })
        }
    };
    let raw = named?;
    match percent_decode_utf8(raw) {
        Some(decoded) if !decoded.is_empty() => Some(decoded),
        _ => Some("?".to_owned()),
    }
}

fn is_numeric_tail(route: &str, segment: &str) -> bool {
    let trimmed = route.trim_end_matches('/');
    if trimmed.ends_with(segment) {
        return true;
    }
    let prefix = format!("{segment}/");
    if let Some(pos) = trimmed.rfind(&prefix) {
        let id = trimmed.get(pos + prefix.len()..).unwrap_or("");
        return !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

fn api_action(
    forge: Forge,
    args: &[String],
    stdin: Option<&str>,
    expanded: &ExpandedArgs,
) -> Option<RawAction> {
    let mut method: Option<String> = None;
    let mut has_body = false;
    let mut has_input = false;
    let mut unread = false;
    let mut endpoint: Option<String> = None;
    let mut endpoint_at: Option<usize> = None;
    let mut values: Vec<String> = Vec::new();
    let mut fields: Vec<String> = Vec::new();
    let mut queries: Vec<(String, bool)> = Vec::new();

    let is_expanded = |at: usize| match expanded {
        ExpandedArgs::All => true,
        ExpandedArgs::Indices(idxs) => idxs.contains(&at),
        ExpandedArgs::None => false,
    };

    let push_field = |value: String,
                      expands: bool,
                      fields: &mut Vec<String>,
                      values: &mut Vec<String>,
                      queries: &mut Vec<(String, bool)>| {
        fields.push(value.clone());
        values.push(value.clone());
        if let Some(text) = value.strip_prefix("query=") {
            let read = *expanded != ExpandedArgs::All
                && (!(expands && (text.contains('$') || text.contains('`')))
                    || provably_read(text));
            queries.push((text.to_owned(), read));
        }
    };

    let mut take = |name: &str, value: &str, at: usize| {
        let expands = is_expanded(at);
        if name == "-X" || name == "--method" {
            method = Some(value.to_ascii_uppercase());
        }
        if API_FIELDS.contains(&name) || name == "--input" {
            has_body = true;
        }
        if name == "--input" {
            has_input = true;
        }
        let piped = if name == "--input" {
            value == "-"
        } else {
            matches!(name, "-F" | "--field")
                && value.split_once('=').is_some_and(|(_, rhs)| rhs == "@-")
        };
        if piped && let Some(stdin_text) = stdin {
            values.push(value.to_owned());
            if name != "--input" {
                if stdin_text.contains('\\') {
                    unread = true;
                }
                let prefix = value
                    .find('=')
                    .and_then(|eq| value.get(..=eq))
                    .unwrap_or("");
                push_field(
                    format!("{prefix}{stdin_text}"),
                    true,
                    &mut fields,
                    &mut values,
                    &mut queries,
                );
                return;
            }
            values.push(stdin_text.to_owned());
            let Some(parsed) = parse_mini_json(stdin_text) else {
                unread = true;
                return;
            };
            match parsed {
                MiniJson::Obj(entries) => {
                    for (k, v) in entries {
                        match v {
                            MiniJson::Str(s) => {
                                push_field(
                                    format!("{k}={s}"),
                                    true,
                                    &mut fields,
                                    &mut values,
                                    &mut queries,
                                );
                            }
                            other => {
                                values.push(k);
                                collect_json_strings(&other, &mut values);
                            }
                        }
                    }
                }
                other => collect_json_strings(&other, &mut values),
            }
            return;
        }
        if API_FIELDS.contains(&name) {
            push_field(
                value.to_owned(),
                expands,
                &mut fields,
                &mut values,
                &mut queries,
            );
        } else {
            values.push(value.to_owned());
        }
        let reads_file = name == "--input"
            || (matches!(name, "-F" | "--field")
                && value
                    .split_once('=')
                    .is_some_and(|(_, rhs)| rhs.starts_with('@')));
        if reads_file {
            unread = true;
        }
    };

    let mut index = 1usize;
    while let Some(arg) = args.get(index) {
        if arg == "--" {
            if endpoint.is_none() {
                endpoint = args.get(index + 1).cloned();
                endpoint_at = Some(index + 1);
            }
            break;
        }
        if arg.starts_with("--") {
            let (name, val_inline) = match arg.find('=') {
                Some(eq) if eq > 0 => (arg.get(..eq).unwrap_or(arg), arg.get(eq + 1..)),
                _ => (arg.as_str(), None),
            };
            if API_VALUES.contains(&name) {
                let (val, used_next) = match val_inline {
                    Some(v) => (v.to_owned(), false),
                    None => (args.get(index + 1).cloned().unwrap_or_default(), true),
                };
                if used_next {
                    index += 1;
                }
                take(name, &val, index);
            }
        } else if arg.starts_with('-') && arg.len() > 1 {
            let bytes = arg.as_bytes();
            for at in 1..bytes.len() {
                if let Some(&b) = bytes.get(at)
                    && matches!(b, b'X' | b'H' | b'f' | b'F' | b'q' | b't' | b'p')
                {
                    let flag_name = format!("-{}", char::from(b));
                    let val = if at + 1 < bytes.len() {
                        arg.get(at + 1..).unwrap_or("").to_owned()
                    } else {
                        index += 1;
                        args.get(index).cloned().unwrap_or_default()
                    };
                    take(&flag_name, &val, index);
                    break;
                }
            }
        } else if endpoint.is_none() {
            endpoint = Some(arg.clone());
            endpoint_at = Some(index);
        }
        index += 1;
    }

    let endpoint = endpoint?;
    let at_endpoint = endpoint_at.is_some_and(is_expanded);
    if let Some(q_start) = endpoint.find('?') {
        let after_q = endpoint.get(q_start + 1..).unwrap_or("");
        let query_part = after_q
            .find('#')
            .and_then(|h| after_q.get(..h))
            .unwrap_or(after_q);
        for pair in query_part.split('&') {
            let plus_fixed = pair.replace('+', " ");
            let decoded = match percent_decode_utf8(&plus_fixed) {
                Some(d) => d,
                None => {
                    unread = true;
                    pair.to_owned()
                }
            };
            if decoded.to_ascii_lowercase().contains("refs/") {
                has_input = true;
            }
            push_field(decoded, at_endpoint, &mut fields, &mut values, &mut queries);
        }
    }

    let route = route_of(&endpoint);
    let lower_route = route.to_ascii_lowercase();
    let trimmed_route = lower_route.trim_end_matches('/');

    if trimmed_route == "graphql" || trimmed_route.ends_with("/graphql") {
        if unread || queries.iter().any(|(_, read)| !*read) {
            return Some(RawAction::RefWrite {
                forge,
                tag: true,
                branch: true,
                ref_name: None,
                repo: None,
                setting: false,
                unread: true,
            });
        }
        let gql_merge_names = [
            "mergePullRequest",
            "enablePullRequestAutoMerge",
            "mergeBranch",
            "mergeRequestAccept",
        ];
        if values
            .iter()
            .any(|v| gql_merge_names.iter().any(|m| has_word(v, m)))
        {
            return Some(RawAction::Merge {
                forge,
                via_api: true,
                repo: None,
            });
        }
        let gql_setting_names = [
            "createBranchProtectionRule",
            "updateBranchProtectionRule",
            "deleteBranchProtectionRule",
            "createRepositoryRuleset",
            "updateRepositoryRuleset",
            "deleteRepositoryRuleset",
            "branchRuleCreate",
            "branchRuleUpdate",
            "branchRuleDelete",
        ];
        if values
            .iter()
            .any(|v| has_called_graphql(v, &gql_setting_names))
        {
            return Some(RawAction::RefWrite {
                forge,
                tag: false,
                branch: true,
                ref_name: None,
                repo: None,
                setting: true,
                unread: false,
            });
        }
        let mut shapes = Vec::new();
        if values
            .iter()
            .any(|v| has_called_graphql(v, &["createRef", "updateRef", "updateRefs", "deleteRef"]))
        {
            shapes.push(RefShape::Ref);
        }
        if values.iter().any(|v| {
            has_called_graphql(
                v,
                &[
                    "createCommitOnBranch",
                    "createLinkedBranch",
                    "createBranch",
                    "branchDelete",
                    "commitCreate",
                ],
            )
        }) {
            shapes.push(RefShape::Branch);
        }
        if values
            .iter()
            .any(|v| has_called_graphql(v, &["tagCreate", "tagDelete"]))
        {
            shapes.push(RefShape::Tag);
        }
        if shapes.is_empty() {
            return None;
        }
        let by_id = values
            .iter()
            .any(|v| has_called_graphql(v, &["updateRef", "updateRefs", "deleteRef"]));
        let mut all_certain = !by_id;
        let mut created_all = Vec::new();
        for (q, _) in &queries {
            match created_refs(q) {
                Some(list) => created_all.extend(list),
                None => all_certain = false,
            }
        }
        return Some(ref_write(forge, &shapes, &created_all, all_certain));
    }

    let verb = method
        .as_deref()
        .unwrap_or(if has_body { "POST" } else { "GET" });
    if matches!(verb, "GET" | "HEAD") {
        return None;
    }

    let repo = extract_api_repo(forge, &route);
    if is_api_merge_route(forge, &lower_route) {
        return Some(RawAction::Merge {
            forge,
            via_api: true,
            repo,
        });
    }
    let default_branch = is_api_repository_route(forge, &lower_route)
        && (unread || values.iter().any(|v| v.contains("default_branch")));
    if default_branch || is_api_setting_route(forge, &lower_route) {
        return Some(RawAction::RefWrite {
            forge,
            tag: false,
            branch: true,
            ref_name: None,
            repo,
            setting: true,
            unread: false,
        });
    }
    if let Some(shape) = api_ref_shape(forge, &lower_route) {
        let (refs, certain) = rest_ref(&route, &fields, !unread && !has_input);
        if let RawAction::RefWrite {
            forge,
            tag,
            branch,
            ref_name,
            setting,
            unread,
            ..
        } = ref_write(forge, &[shape], &refs, certain)
        {
            return Some(RawAction::RefWrite {
                forge,
                tag,
                branch,
                ref_name,
                repo,
                setting,
                unread,
            });
        }
    }
    let grant = if lower_route.contains("/releases/") || lower_route.ends_with("/releases") {
        Some(ForgeGrant::Release)
    } else {
        let pr_seg = match forge {
            Forge::Gh => "/pulls",
            Forge::Glab => "/merge_requests",
        };
        if is_numeric_tail(&lower_route, pr_seg) {
            Some(ForgeGrant::Pr)
        } else {
            None
        }
    };
    grant.map(|g| RawAction::Forge {
        forge,
        grant: g,
        repo,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn given_push_and_commit_commands_when_classified_then_actions_match() {
        let invs = raw_invocations("git commit -m 'msg'", ShellDialect::Posix, None).unwrap();
        assert_eq!(invs.len(), 1);
        assert_eq!(
            raw_action(&invs[0]),
            Some(RawAction::Commit { amend: false })
        );

        let dry =
            raw_invocations("git push --dry-run origin main", ShellDialect::Posix, None).unwrap();
        assert_eq!(raw_action(&dry[0]), None);

        let undry = raw_invocations(
            "git push --dry-run --no-dry-run origin +main",
            ShellDialect::Posix,
            None,
        )
        .unwrap();
        assert!(matches!(
            raw_action(&undry[0]),
            Some(RawAction::Push {
                blind_force: true,
                ..
            })
        ));
    }

    #[test]
    fn given_graphql_and_rest_api_calls_when_classified_then_writes_and_reads_separate() {
        let gql = raw_invocations(
            r#"gh api graphql -f query='mutation { createRef(input:{name:"refs/tags/v1.0.0"}) { ref { id } } }'"#,
            ShellDialect::Posix,
            None,
        )
        .unwrap();
        assert_eq!(
            raw_action(&gql[0]),
            Some(RawAction::RefWrite {
                forge: Forge::Gh,
                tag: true,
                branch: false,
                ref_name: Some("refs/tags/v1.0.0".to_owned()),
                repo: None,
                setting: false,
                unread: false,
            })
        );

        let read_only = raw_invocations(
            r#"gh api graphql -f query='query { viewer { login } }'"#,
            ShellDialect::Posix,
            None,
        )
        .unwrap();
        assert_eq!(raw_action(&read_only[0]), None);
    }
}
