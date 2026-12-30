//! What a shell command does, read exactly or not at all (#1254).
//!
//! The TypeScript judge asks several readers about one command: `commandLines`
//! and `gitRuns` (`hooks/raw-git.ts`), `segmentTargets` and `literalWrites`
//! (`hooks/write-gate.ts`). They agree on plain commands. This one reads those:
//! every command line that runs, every file written and every git call, each
//! with its directory. Anything it cannot settle is a [`Doubt`], and the call
//! goes to the TypeScript judge. Where the TypeScript readers look away (a
//! write inside `$(…)`, what `xargs` runs), this one still reads, so it can
//! only doubt more, never see less.
//!
//! `test/fixtures/shell-judge.json` holds both languages to the same facts.

use std::collections::{BTreeMap, BTreeSet};

use super::raw_git::{
    DirState, ExpandedArgs, RawInvocation, RawTool, SHELLS, cd_target, git_invocation,
    parse_assignment, raw_shell_script, stdin_of, strip_prefixes,
};
use super::shell_words::{GroupKind, Segment, SegmentOptions, ShellDialect, segments_of};
use super::shell_wrappers::{MAX_SCRIPT_DEPTH, wrapper_name};

/// Why a command is left to the TypeScript judge.
pub type Doubt = &'static str;

/// One word may stand for this many texts, and one line for this many lines.
const MAX_EXPANSIONS: usize = 16;
/// The directories a command moves to; past it the command is not plain.
const MAX_DIRS: usize = 16;
/// Past this many commands or written files a script is not judged in time.
const MAX_SEGMENTS: usize = 1024;
const MAX_WRITES: usize = 256;
/// The longest text a known name stands for.
const MAX_VALUE: usize = 4096;

const CD: &[&str] = &["cd", "chdir", "set-location", "sl"];
/// Moves whose directory is not followed, and commands that run a text not read here.
const UNREAD: &[&str] = &[
    "eval",
    "iex",
    "invoke-expression",
    "trap",
    "script",
    "parallel",
    "pwsh",
    "powershell",
    "cmd",
];
const STACK: &[&str] = &["pushd", "push-location", "popd", "pop-location"];
const COMPOUND: &[&str] = &[
    "if", "then", "elif", "else", "fi", "for", "while", "until", "do", "done", "case", "esac",
    "select", "function", "{", "}",
];
const OPENS: &[&str] = &["if", "for", "while", "until", "{"];
const CLOSES: &[&str] = &["fi", "done", "}"];
/// After one of these no variable keeps the value the text gave it.
const REBINDS_ANY: &[&str] = &[
    "source", ".", "eval", "trap", "alias", "declare", "typeset", "local", "case", "esac",
    "select", "function",
];
/// Words that may give a value to a name they mention.
const BINDERS: &[&str] = &[
    "read",
    "mapfile",
    "readarray",
    "printf",
    "getopts",
    "unset",
    "let",
    "set",
    "readonly",
    "export",
    "builtin",
    "command",
];
const DECLARATIONS: &[&str] = &["export", "local", "declare", "readonly", "typeset"];
const XARGS_VALUES: &[&str] = &[
    "-n",
    "-L",
    "-l",
    "-P",
    "-d",
    "-E",
    "-e",
    "-s",
    "-a",
    "-R",
    "--arg-file",
    "--delimiter",
    "--max-args",
    "--max-lines",
    "--max-procs",
    "--eof",
    "--max-chars",
    "--process-slot-var",
    "-I",
    "-J",
];

/// Something a command writes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Write {
    /// The file as the shell opens it; `None` for an edit that names no file.
    pub file: Option<String>,
    pub dir: DirState,
    /// Only a confined agent's guard counts it (`chmod`, `curl -o`, a nested script).
    pub confined_only: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Reading {
    /// Every command line that runs, past its wrappers.
    pub lines: Vec<Vec<String>>,
    pub tools: Vec<RawInvocation>,
    pub writes: Vec<Write>,
    /// Every directory the command moves to, as spelled.
    pub dirs: Vec<String>,
    /// What only a confined agent's guard would have to know.
    pub confined_doubt: Option<Doubt>,
}

/// Reads `command`, or says why it is not plain.
///
/// # Errors
/// The [`Doubt`] that keeps it from being read whole.
pub fn read_shell(command: &str, home: &str) -> Result<Reading, Doubt> {
    let mut reader = Reader {
        home,
        sets_home: command.contains("HOME="),
        segments: 0,
        found: Reading::default(),
    };
    reader.script(command, &DirState::Current, &BTreeMap::new(), 0)?;
    Ok(reader.found)
}

struct Reader<'a> {
    home: &'a str,
    sets_home: bool,
    segments: usize,
    found: Reading,
}

/// What a script knows while it is read.
struct Scope {
    dir: DirState,
    /// Every value the text gives a name, for the commands that may run.
    values: BTreeMap<String, Vec<String>>,
    /// The one value a name surely has, for the files that are written.
    sure: BTreeMap<String, Vec<String>>,
    depth: usize,
}

impl Reader<'_> {
    fn script(
        &mut self,
        text: &str,
        dir: &DirState,
        values: &BTreeMap<String, Vec<String>>,
        depth: usize,
    ) -> Result<(), Doubt> {
        if depth > MAX_SCRIPT_DEPTH {
            return Err("doubt_depth");
        }
        let segments = segments_of(text, ShellDialect::Posix, SegmentOptions::default());
        if segments
            .iter()
            .any(|segment| segment.unanalyzable.is_some())
        {
            return Err("doubt_unreadable");
        }
        self.segments += segments.len();
        if self.segments > MAX_SEGMENTS {
            return Err("doubt_long");
        }
        let unsure = unsure_names(&segments);
        let mut scope = Scope {
            dir: dir.clone(),
            values: values.clone(),
            sure: BTreeMap::new(),
            depth,
        };
        let mut groups: Vec<DirState> = Vec::new();
        let mut nesting = 0usize;
        for (index, segment) in segments.iter().enumerate() {
            match segment.group {
                Some(GroupKind::Open) => {
                    groups.push(scope.dir.clone());
                    continue;
                }
                Some(GroupKind::Close) => {
                    if let Some(outer) = groups.pop() {
                        scope.dir = outer;
                    }
                    continue;
                }
                None => {}
            }
            for sub in &segment.subs {
                self.script(sub, &scope.dir, &scope.values, depth + 1)?;
            }
            let body = command_words(&segment.words);
            let keywords = segment.words.len().saturating_sub(body.len());
            for word in segment.words.iter().take(keywords) {
                if OPENS.contains(&word.as_str()) {
                    nesting += 1;
                } else if CLOSES.contains(&word.as_str()) {
                    nesting = nesting.saturating_sub(1);
                }
            }
            for file in &segment.redirects {
                self.write(&scope, file, false)?;
            }
            if self.assigns(
                &mut scope,
                segment,
                unsure.as_ref(),
                groups.is_empty() && nesting == 0,
            )? {
                continue;
            }
            let (moving, _) = strip_prefixes(body);
            if CD.contains(&wrapper_name(moving.first().map(String::as_str)).as_str()) {
                let plain = keywords == 0 && nesting == 0 && moving.len() == body.len();
                self.moves(&mut scope, &moving, plain)?;
                continue;
            }
            self.edits(&scope, body, false)?;
            let previous = index.checked_sub(1).and_then(|at| segments.get(at));
            let stdin = stdin_of(segment, previous);
            let expands = !segment.expands.is_empty();
            for line in substitute(&segment.words, &scope.values)? {
                self.line(&mut scope, &line, stdin.as_deref(), expands, 0)?;
            }
        }
        Ok(())
    }

    /// Notes what a segment assigns; whether it does nothing else.
    fn assigns(
        &self,
        scope: &mut Scope,
        segment: &Segment,
        unsure: Option<&BTreeSet<String>>,
        in_sequence: bool,
    ) -> Result<bool, Doubt> {
        let words = &segment.words;
        if words.first().is_some_and(|word| word == "for") {
            let (Some(name), Some("in")) = (words.get(1), words.get(2).map(String::as_str)) else {
                return Ok(false);
            };
            let mut values = Vec::new();
            for word in words.get(3..).unwrap_or(&[]) {
                values.extend(expand(word, &scope.values)?);
            }
            if values.len() > MAX_EXPANSIONS {
                // Its words matter only where the loop's name can be a command or an option.
                values = vec![format!("${name}")];
            }
            scope.values.entry(name.clone()).or_default().extend(values);
            scope.sure.remove(name);
            return Ok(true);
        }
        let declares = words
            .first()
            .is_some_and(|word| DECLARATIONS.contains(&word.as_str()));
        let mut rest = words.get(usize::from(declares)..).unwrap_or(&[]);
        while declares && rest.first().is_some_and(|word| word.starts_with('-')) {
            rest = rest.get(1..).unwrap_or(&[]);
        }
        if rest.is_empty() || !rest.iter().all(|word| parse_assignment(word).is_some()) {
            return Ok(false);
        }
        for word in rest {
            let Some((name, value)) = parse_assignment(word) else {
                continue;
            };
            let read = expand(value, &scope.values)?;
            if read.iter().any(|text| text.len() > MAX_VALUE) {
                return Err("doubt_long");
            }
            scope
                .values
                .entry(name.to_owned())
                .or_default()
                .extend(read);
            let sure = in_sequence
                && !segment.conditional
                && unsure.is_some_and(|names| !names.contains(name));
            match sure.then(|| self.sure_value(scope, value)).flatten() {
                Some(value) => scope.sure.insert(name.to_owned(), vec![value]),
                None => scope.sure.remove(name),
            };
        }
        Ok(true)
    }

    /// The text `value` surely stands for: literal, a known name's, or a fresh temp path.
    fn sure_value(&self, scope: &Scope, value: &str) -> Option<String> {
        if let Some(made) = mktemp_path(value) {
            return Some(made);
        }
        self.text_of(scope, value).ok()
    }

    /// `text` with its sure names and a leading home written out, or a doubt when a `$` is left.
    fn text_of(&self, scope: &Scope, text: &str) -> Result<String, Doubt> {
        let read = expand(text, &scope.sure)?.pop().unwrap_or_default();
        let read = home_expanded(&read, self.home, self.sets_home)?;
        if read.contains(['$', '`', '\u{0}']) {
            return Err("doubt_expansion");
        }
        Ok(read)
    }

    fn moves(&mut self, scope: &mut Scope, words: &[String], plain: bool) -> Result<(), Doubt> {
        let target = match cd_target(words) {
            None => Some(self.home.to_owned()),
            Some("-") => None,
            Some(named) => self
                .text_of(scope, named)
                .ok()
                .filter(|text| !text.contains(['*', '?', '[']) && !climbs(text)),
        };
        let Some(target) = target.filter(|_| plain) else {
            scope.dir = DirState::Unknown;
            // Where it may stand is still a place a relative path can be guarded in.
            self.found.dirs.push(String::new());
            return Ok(());
        };
        self.found.dirs.push(target.clone());
        if self.found.dirs.len() > MAX_DIRS {
            return Err("doubt_moves");
        }
        scope.dir = joined(&scope.dir, &target);
        Ok(())
    }

    fn write(&mut self, scope: &Scope, file: &str, confined_only: bool) -> Result<(), Doubt> {
        if matches!(
            file,
            "/dev/null" | "/dev/stdout" | "/dev/stderr" | "/dev/tty" | ""
        ) {
            return Ok(());
        }
        let file = match self.text_of(scope, file) {
            Ok(file) if !file.contains(['(', ')', '{', '}', '\\']) => file,
            read => {
                let doubt = read.err().unwrap_or("doubt_target");
                if confined_only {
                    self.found.confined_doubt = Some(doubt);
                    return Ok(());
                }
                return Err(doubt);
            }
        };
        if self.found.writes.len() >= MAX_WRITES {
            return Err("doubt_long");
        }
        self.found.writes.push(Write {
            file: Some(file),
            dir: scope.dir.clone(),
            confined_only,
        });
        Ok(())
    }

    /// The files one simple command edits, before any substitution (`editsOf`, `namedOutputs`).
    fn edits(&mut self, scope: &Scope, body: &[String], nested: bool) -> Result<(), Doubt> {
        let words = past_lead(body)?;
        let Some(files) = edits_of(&words)? else {
            self.found.writes.push(Write {
                file: None,
                dir: scope.dir.clone(),
                confined_only: nested,
            });
            return Ok(());
        };
        for file in files {
            self.write(scope, &file, nested)?;
        }
        match named_outputs(&words) {
            Ok(files) => {
                for file in files {
                    self.write(scope, &file, true)?;
                }
            }
            Err(doubt) => self.found.confined_doubt = Some(doubt),
        }
        Ok(())
    }

    /// One command line and what it runs in turn.
    fn line(
        &mut self,
        scope: &mut Scope,
        input: &[String],
        stdin: Option<&str>,
        expands: bool,
        hops: usize,
    ) -> Result<(), Doubt> {
        if hops > MAX_SCRIPT_DEPTH {
            return Err("doubt_depth");
        }
        let (words, env) = strip_prefixes(input);
        let Some(first) = words.first() else {
            return Ok(());
        };
        let name = wrapper_name(Some(first.as_str()));
        if name.contains(['$', '`']) || first.contains([' ', '\n']) {
            return Err("doubt_command");
        }
        // `env -S '<line>'` runs a line of its own.
        if input
            .iter()
            .any(|word| word.starts_with("-S") || word.starts_with("--split-string"))
            && input.iter().any(|word| wrapper_name(Some(word)) == "env")
        {
            return Err("doubt_env_split");
        }
        let depth = scope.depth + 1;
        match name.as_str() {
            "git" => {
                self.found.tools.push(git_invocation(
                    words.get(1..).unwrap_or(&[]),
                    scope.dir.clone(),
                    env,
                    stdin.map(str::to_owned),
                    Some(self.home),
                ));
            }
            "gh" | "glab" => self.found.tools.push(RawInvocation {
                tool: if name == "gh" {
                    RawTool::Gh
                } else {
                    RawTool::Glab
                },
                dir: scope.dir.clone(),
                args: words.get(1..).unwrap_or(&[]).to_vec(),
                config: Vec::new(),
                env,
                stdin: stdin.map(str::to_owned),
                expanded: if expands || hops > 0 {
                    ExpandedArgs::All
                } else {
                    ExpandedArgs::None
                },
            }),
            "workit" | "workit.cmd" => {
                let runs = ["git", "fanout", "run", "lock", "--"];
                if words.iter().any(|word| runs.contains(&word.as_str())) {
                    return Err("doubt_workit");
                }
            }
            "npx" | "bunx" | "pnpx" => {
                if words.iter().any(|word| word.contains("workit")) {
                    return Err("doubt_workit");
                }
            }
            "-c" | "--command" => {
                if let Some(script) = words.get(1) {
                    let script = script.clone();
                    self.script(&script, &scope.dir, &scope.values, depth)?;
                }
            }
            "source" | "." => {
                if words.get(1).is_some_and(|word| word.starts_with("<(")) {
                    return Err("doubt_script");
                }
            }
            "xargs" => {
                if stdin.is_some() {
                    return Err("doubt_xargs");
                }
                let run = xargs_command(&words);
                self.edits(scope, run, true)?;
                self.line(scope, run, None, expands, hops + 1)?;
            }
            "find" => {
                for run in find_commands(&words) {
                    self.edits(scope, &run, true)?;
                    self.line(scope, &run, None, expands, hops + 1)?;
                }
            }
            other if SHELLS.contains(&other) => {
                if let Some(script) = raw_shell_script(&words, stdin) {
                    self.script(&script, &scope.dir, &scope.values, depth)?;
                }
            }
            other if UNREAD.contains(&other) => return Err("doubt_script"),
            other if STACK.contains(&other) => {
                scope.dir = DirState::Unknown;
                self.found.dirs.push(String::new());
            }
            other if CD.contains(&other) => scope.dir = DirState::Unknown,
            _ => {}
        }
        self.found.lines.push(words);
        Ok(())
    }
}

/// The names whose value the text does not settle; `None` when it settles none.
fn unsure_names(segments: &[Segment]) -> Option<BTreeSet<String>> {
    let mut names = BTreeSet::new();
    let mut nesting = 0usize;
    for (index, segment) in segments.iter().enumerate() {
        let words = &segment.words;
        let next = |by: usize| segments.get(index + by).and_then(|segment| segment.group);
        let opens = next(1) == Some(GroupKind::Open) && !words.is_empty();
        let ifs = |text: &String| text.contains("IFS") || text.contains("CDPATH");
        // `f() …`: the name may be any command's, `cd` included.
        if opens && next(2) == Some(GroupKind::Close)
            || words.iter().any(ifs)
            || segment.subs.iter().any(ifs)
        {
            return None;
        }
        let body = command_words(words);
        let keywords = words.get(..words.len() - body.len()).unwrap_or(&[]);
        let command = body
            .iter()
            .find(|word| parse_assignment(word).is_none() && !is_transparent(word));
        if keywords
            .iter()
            .chain(command)
            .any(|word| REBINDS_ANY.contains(&word.as_str()))
        {
            return None;
        }
        for word in keywords {
            if OPENS.contains(&word.as_str()) {
                nesting += 1;
            } else if CLOSES.contains(&word.as_str()) {
                nesting = nesting.saturating_sub(1);
            }
        }
        if keywords.iter().any(|word| word == "for") {
            names.extend(body.first().cloned());
        }
        let plain_export = words.first().is_some_and(|word| word == "export")
            && words.iter().skip(1).all(|word| parse_plain(word));
        let binds = words.iter().any(|word| BINDERS.contains(&word.as_str())) && !plain_export;
        if binds
            || words.iter().any(|word| word.contains("+="))
            || nesting > 0
            || segment.conditional
            || opens
        {
            // Only what is assigned there, unless a command may bind a name it mentions.
            for word in words {
                if binds {
                    names.extend(identifiers(word));
                } else if let Some((name, _)) = parse_assignment(word) {
                    names.insert(name.to_owned());
                }
            }
        }
        for word in words {
            // `${N:=…}` and `${N=…}` assign.
            if word.contains("${") && word.contains('=') {
                names.extend(identifiers(word));
            }
        }
    }
    Some(names)
}

fn is_transparent(word: &str) -> bool {
    matches!(word, "builtin" | "command" | "time" | "!")
}

fn parse_plain(word: &str) -> bool {
    parse_assignment(word).is_some() && !word.contains("+=")
}

fn identifiers(text: &str) -> impl Iterator<Item = String> + '_ {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

/// `words` without the leading `do`, `then`, `else`… that only introduce the command.
fn command_words(words: &[String]) -> &[String] {
    let mut start = 0;
    while let Some(word) = words.get(start)
        && COMPOUND.contains(&word.as_str())
    {
        start += if word == "function" { 2 } else { 1 };
    }
    words.get(start..).unwrap_or(&[])
}

/// Every text `word` stands for once its known names are written out.
fn expand(word: &str, values: &BTreeMap<String, Vec<String>>) -> Result<Vec<String>, Doubt> {
    let mut texts = vec![String::new()];
    let mut rest = word;
    while let Some(at) = rest.find('$') {
        let (before, tail) = rest.split_at(at);
        let (whole, name) = reference(tail);
        for text in &mut texts {
            text.push_str(before);
        }
        match name.and_then(|name| values.get(name)) {
            Some(known) => {
                if texts.len() * known.len() > MAX_EXPANSIONS {
                    return Err("doubt_expansions");
                }
                texts = texts
                    .iter()
                    .flat_map(|text| known.iter().map(move |value| format!("{text}{value}")))
                    .collect();
            }
            None => {
                for text in &mut texts {
                    text.push_str(whole);
                }
            }
        }
        rest = tail.get(whole.len()..).unwrap_or("");
    }
    for text in &mut texts {
        text.push_str(rest);
    }
    Ok(texts)
}

/// The `$NAME` or `${NAME}` at the start of `tail`, with its name; else the `$` alone.
fn reference(tail: &str) -> (&str, Option<&str>) {
    let after = tail.get(1..).unwrap_or("");
    let braced = after.strip_prefix('{');
    let inner = braced.unwrap_or(after);
    let len = inner
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
        .count();
    let name = inner.get(..len).filter(|name| !name.is_empty());
    let whole = match (braced, name) {
        (Some(_), Some(_)) if inner.get(len..).is_some_and(|end| end.starts_with('}')) => len + 3,
        (None, Some(_)) => len + 1,
        _ => return (tail.get(..1).unwrap_or(tail), None),
    };
    (tail.get(..whole).unwrap_or(tail), name)
}

/// Every command line `words` stand for.
fn substitute(
    words: &[String],
    values: &BTreeMap<String, Vec<String>>,
) -> Result<Vec<Vec<String>>, Doubt> {
    if values.is_empty() || !words.iter().any(|word| word.contains('$')) {
        return Ok(vec![words.to_vec()]);
    }
    let mut lines: Vec<Vec<String>> = vec![Vec::new()];
    for word in words {
        let texts = expand(word, values)?;
        if lines.len() * texts.len() > MAX_EXPANSIONS {
            return Err("doubt_expansions");
        }
        lines = lines
            .iter()
            .flat_map(|line| {
                texts.iter().map(move |text| {
                    let mut line = line.clone();
                    line.push(text.clone());
                    line
                })
            })
            .collect();
    }
    Ok(lines)
}

fn home_expanded(file: &str, home: &str, sets_home: bool) -> Result<String, Doubt> {
    for prefix in ["~", "$HOME", "${HOME}"] {
        if let Some(rest) = file.strip_prefix(prefix)
            && (rest.is_empty() || rest.starts_with('/'))
        {
            return if sets_home {
                Err("doubt_home")
            } else {
                Ok(format!("{home}{rest}"))
            };
        }
    }
    // `~user` is another account's home.
    if file.starts_with('~') {
        return Err("doubt_home");
    }
    Ok(file.to_owned())
}

/// The path a plain `$(mktemp)` or `$(mktemp -d)` prints; any other call is not settled.
fn mktemp_path(value: &str) -> Option<String> {
    let inner = value.strip_prefix("$(")?.strip_suffix(')')?;
    let mut words = inner.split_whitespace();
    (words.next() == Some("mktemp") && words.all(|word| word == "-d"))
        .then(|| "/tmp/tmp.XXXXXXXXXX".to_owned())
}

/// A `..` after a named step: from a symlink it climbs to another place than the text says.
#[must_use]
pub fn climbs(file: &str) -> bool {
    let mut rest = file;
    while let Some(after) = rest.strip_prefix("../").or_else(|| rest.strip_prefix("./")) {
        rest = after.trim_start_matches('/');
    }
    rest.contains("/../") || rest.ends_with("/..")
}

/// `target` seen from `dir`, joined as spelled.
#[must_use]
pub fn joined(dir: &DirState, target: &str) -> DirState {
    if target.starts_with('/') {
        return DirState::Known(target.to_owned());
    }
    match dir {
        DirState::Unknown => DirState::Unknown,
        DirState::Current => DirState::Known(target.to_owned()),
        DirState::Known(base) => DirState::Known(format!("{base}/{target}")),
    }
}

fn xargs_command(words: &[String]) -> &[String] {
    let mut at = 1;
    while let Some(word) = words.get(at)
        && word.starts_with('-')
    {
        at += 1;
        if word == "--" {
            break;
        }
        if XARGS_VALUES.contains(&word.as_str()) {
            at += 1;
        }
    }
    words.get(at..).unwrap_or(&[])
}

fn find_commands(words: &[String]) -> Vec<Vec<String>> {
    let mut found = Vec::new();
    let mut at = 1;
    while let Some(word) = words.get(at) {
        at += 1;
        if !matches!(word.as_str(), "-exec" | "-execdir" | "-ok" | "-okdir") {
            continue;
        }
        let rest = words.get(at..).unwrap_or(&[]);
        let end = rest
            .iter()
            .position(|word| matches!(word.as_str(), ";" | "+"))
            .unwrap_or(rest.len());
        found.push(rest.get(..end).unwrap_or(&[]).to_vec());
        at += end;
    }
    found
}

// --- the files one simple command writes (`hooks/write-gate.ts`) ------------

/// Words `past_lead` drops alone, and wrappers with the option letters that take a
/// value (`#`: one operand comes before the command).
const PREFIXES: &[&str] = &[
    "sudo", "command", "env", "nohup", "time", "exec", "xargs", "busybox",
];
fn wrapper_values(name: &str) -> Option<&'static str> {
    Some(match name {
        "sudo" => "ugCDhpRrTtU",
        "doas" => "uC",
        "nice" => "n",
        "ionice" => "cnp",
        "timeout" => "#sk",
        "chrt" => "#TPD",
        "taskset" => "#",
        "stdbuf" => "ioe",
        "time" => "fo",
        "nohup" | "command" | "setsid" | "builtin" | "!" => "",
        "exec" => "a",
        "npx" | "bunx" => "p",
        _ => return None,
    })
}

fn is_assignment(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, _)| {
        let name = name.strip_suffix('+').unwrap_or(name);
        !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

fn is_number(word: &str) -> bool {
    word.bytes().next().is_some_and(|b| b.is_ascii_digit())
        && word
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b',' | b'-'))
}

fn past_options(words: &[String], takes: &str) -> usize {
    let mut at = 1;
    let mut operand = !takes.contains('#');
    loop {
        while let Some(word) = words.get(at)
            && !is_assignment(word)
            && (word.starts_with('-') || is_number(word))
        {
            operand |= is_number(word);
            let mut letters = word.chars();
            let valued = letters.next() == Some('-')
                && letters.next().is_some_and(|letter| takes.contains(letter))
                && letters.next().is_none();
            at += if valued { 2 } else { 1 };
        }
        if operand || at >= words.len() {
            return at;
        }
        operand = true;
        // The operand itself, unless it is an assignment.
        at += 1;
    }
}

fn past_lead(input: &[String]) -> Result<Vec<String>, Doubt> {
    let mut words = input;
    let mut env = false;
    while let Some(word) = words.first()
        && word != "xargs"
    {
        let name = word.rsplit(['/', '\\']).next().unwrap_or("");
        let step = if env && word.starts_with('-') {
            if word.contains('S') || word.starts_with("--split") {
                return Err("doubt_env_split");
            }
            if word.ends_with(['u', 'C']) || matches!(word.as_str(), "--unset" | "--chdir") {
                2
            } else {
                1
            }
        } else if let Some(takes) = wrapper_values(name) {
            past_options(words, takes)
        } else if PREFIXES.contains(&word.as_str()) || is_assignment(word) {
            1
        } else {
            break;
        };
        env = name == "env" || (env && word.starts_with('-'));
        words = words.get(step..).unwrap_or(&[]);
    }
    Ok(words.to_vec())
}

fn operands(args: &[String]) -> Vec<String> {
    args.iter()
        .filter(|word| !word.starts_with('-'))
        .cloned()
        .collect()
}

/// The value of the first option `matched` reads: glued to it, or the next word.
fn value_of(args: &[String], matched: impl Fn(&str) -> Option<&str>) -> Option<String> {
    let (at, glued) = args
        .iter()
        .enumerate()
        .find_map(|(at, arg)| matched(arg).map(|glued| (at, glued)))?;
    if glued.is_empty() {
        args.get(at + 1).cloned()
    } else {
        Some(glued.to_owned())
    }
}

/// `-…<letter><value>` as one short cluster reads it: letters up to the last `letter`.
fn short_value(arg: &str, letter: char) -> Option<&str> {
    let body = arg.strip_prefix('-')?;
    let letters = body.bytes().take_while(u8::is_ascii_alphabetic).count();
    let at = body.get(..letters)?.rfind(letter)?;
    body.get(at + 1..)
}

fn long_value<'a>(arg: &'a str, name: &str) -> Option<&'a str> {
    let rest = arg.strip_prefix(name)?;
    Some(rest.strip_prefix('=').unwrap_or(rest))
}

/// The files one simple command edits; `None` when it does not name them.
fn edits_of(words: &[String]) -> Result<Option<Vec<String>>, Doubt> {
    let Some(verb) = words.first() else {
        return Ok(Some(Vec::new()));
    };
    let args = words.get(1..).unwrap_or(&[]);
    let name = verb
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    Ok(match name.as_str() {
        "touch" | "mkdir" | "rm" | "rmdir" | "tee" | "sponge" | "mv" | "truncate" => {
            Some(operands(args))
        }
        "cp" | "ln" | "install" => copied_to(&name, args),
        "dd" => Some(
            args.iter()
                .filter_map(|word| word.strip_prefix("of="))
                .map(str::to_owned)
                .collect(),
        ),
        "sed" | "perl" => Some(edited_in_place(args)),
        "git" => {
            let sub = args.iter().find(|word| !word.starts_with('-'));
            match sub.map(String::as_str) {
                Some("apply") => None,
                Some("restore" | "mv" | "rm") => Some(operands(args).into_iter().skip(1).collect()),
                Some("checkout") => Some(
                    args.iter()
                        .skip_while(|word| *word != "--")
                        .skip(1)
                        .cloned()
                        .collect(),
                ),
                _ => Some(Vec::new()),
            }
        }
        "patch" => None,
        // PowerShell's and cmd's own verbs name their files in ways not read here.
        "mklink" | "set-content" | "add-content" | "out-file" | "new-item" | "ni"
        | "remove-item" | "del" | "copy-item" | "move-item" => return Err("doubt_powershell"),
        _ => Some(Vec::new()),
    })
}

fn copied_to(name: &str, args: &[String]) -> Option<Vec<String>> {
    if let Some(into) = value_of(args, |arg| {
        short_value(arg, 't').or_else(|| long_value(arg, "--target-directory"))
    }) {
        return Some(vec![into]);
    }
    let files = operands(args);
    let last = files.last()?;
    // `ln -s /a/b` makes the link `b` here.
    if name == "ln" && files.len() == 1 {
        let base = last.trim_end_matches('/').rsplit('/').next()?;
        return Some(vec![base.to_owned()]);
    }
    Some(vec![last.clone()])
}

fn edited_in_place(args: &[String]) -> Vec<String> {
    if !args
        .iter()
        .any(|word| short_value(word, 'i').is_some() || word.starts_with("--in-place"))
    {
        return Vec::new();
    }
    let scripted = args.iter().any(|word| matches!(word.as_str(), "-e" | "-f"));
    let mut files = Vec::new();
    let mut at = 0;
    while let Some(word) = args.get(at) {
        if matches!(word.as_str(), "-e" | "-f") {
            at += 1;
        } else if !word.starts_with('-') {
            files.push(word.clone());
        }
        at += 1;
    }
    files.into_iter().skip(usize::from(!scripted)).collect()
}

/// What a confined agent's command names as its output, beyond the edits.
fn named_outputs(words: &[String]) -> Result<Vec<String>, Doubt> {
    let Some(verb) = words.first() else {
        return Ok(Vec::new());
    };
    let args = words.get(1..).unwrap_or(&[]);
    let one = |file: Option<String>| file.into_iter().collect();
    Ok(match verb.rsplit(['/', '\\']).next().unwrap_or("") {
        "unlink" | "shred" | "mkfifo" => operands(args),
        "chmod" | "chown" => operands(args).into_iter().skip(1).collect(),
        "curl" => one(value_of(args, |arg| {
            short_value(arg, 'o').or_else(|| long_value(arg, "--output"))
        })),
        "wget" => one(value_of(args, |arg| {
            short_value(arg, 'O').or_else(|| long_value(arg, "--output-document"))
        })),
        "git" => {
            // Where a new repository or worktree goes is worked out by the TypeScript judge.
            let named = |name: &str| args.iter().any(|arg| arg == name);
            if named("init")
                || named("clone")
                || (named("worktree") && named("add"))
                || args.iter().any(|arg| arg.starts_with("--separate-git-dir"))
            {
                return Err("doubt_new_repository");
            }
            Vec::new()
        }
        _ => Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(command: &str) -> Vec<String> {
        read_shell(command, "/home/u")
            .map(|read| read.lines.iter().map(|line| line.join(" ")).collect())
            .unwrap_or_default()
    }

    #[test]
    fn given_a_loop_when_read_then_its_line_runs_with_every_value() {
        assert_eq!(
            lines("for t in build test; do npm run $t; done"),
            ["npm run build", "npm run test", "done"]
        );
    }

    #[test]
    fn given_a_script_too_long_to_judge_in_time_when_read_then_it_is_doubted() {
        let doubled: String = (0..40)
            .map(|at| format!("A{}=$A{at}$A{at}\n", at + 1))
            .collect();
        for script in [
            "A=x; ls > f\n".repeat(6000),
            "ls\n".repeat(6000),
            "echo $(ls)\n".repeat(6000),
            "ls > f\n".repeat(300),
            format!("A0=xxxxxxxx\n{doubled}"),
        ] {
            assert_eq!(read_shell(&script, "/home/u"), Err("doubt_long"));
        }
    }

    #[test]
    fn given_a_command_only_the_shell_knows_when_read_then_it_is_doubted() {
        for command in [
            "$TOOL push",
            "`cat tool` push",
            "eval \"$X\"",
            "env -S 'git push'",
        ] {
            assert!(read_shell(command, "/home/u").is_err(), "{command}");
        }
    }
}
