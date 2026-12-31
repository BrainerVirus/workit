//! The shell commands the binary answers for itself, and what they write (#1254).
//!
//! An allow-list: a command is read only when every program in it, every option,
//! every name it sets and every sign of the shell is in a form known below.
//! Everything else is a [`Doubt`], and the call goes to the TypeScript judge:
//! an unknown program is not harmless, it is unknown. So a rule that is missing
//! here can only cost time. Each rule says what is allowed, never what is not.
//!
//! No program below runs another one because of what it is told, commits, pushes,
//! builds or installs. Its own configuration is not looked at: git may run a helper
//! that a repository names (`docs/agents/native.md`). What is left to judge is where
//! a command writes, and that is in `workit-native` (`shell_state.rs`).

use std::collections::{BTreeMap, BTreeSet};

use super::shell_words::{Segment, SegmentOptions, ShellDialect, segments_of, substitution_close};
use super::shell_wrappers::parse_assignment;

/// Why a command is left to the TypeScript judge.
pub type Doubt = &'static str;

/// Past this many commands or written files a script is not judged in time.
const MAX_SEGMENTS: usize = 1024;
const MAX_WRITES: usize = 256;
/// The words of a loop, and the lines one line with loop names stands for.
const MAX_LINES: usize = 16;
/// The folders a script may stand in.
const MAX_DIRS: usize = 8;
/// The longest text a known name stands for.
const MAX_VALUE: usize = 4096;

/// Programs that only read, whatever they are told: no option or operand makes them
/// write a file or run something.
const READS: &str = " cat head tail wc ls echo cut tr grep pwd du df dirname readlink sleep seq : \
which cmp nl od strings jq ps pgrep free uptime nproc md5sum sha1sum sha256sum ";

/// `sub` words, then what they may be told: the short options as one word (`:` takes a
/// value, `#` is any number, `-` is none), then the long ones.
struct Known {
    name: &'static str,
    options: &'static str,
    does: Does,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Does {
    Reads,
    /// Its operands are the files it writes.
    Writes,
    /// Its last operand is a file, or the directory the others are copied to.
    Copies,
    /// Its second operand would be written, or would create something.
    ReadsAtMost(usize),
    /// Its operands create something unless its first word says to list.
    Lists,
    /// `+format` alone: any other operand sets the clock.
    Formats,
    /// A remote and branches by their plain names: `a:b` would write a branch, and an
    /// address may name a program.
    Fetches,
}

const LOG: &str = "#n:pusizwbmcMCRS:G:L:U:qrgEFPa oneline graph decorate format pretty date all \
branches tags remotes reverse since until after before grep author committer stat shortstat numstat \
name-only name-status no-merges merges first-parent follow no-color color abbrev-commit abbrev \
cached staged quiet exit-code diff-filter word-diff no-patch patch no-index no-renames find-renames \
unified max-count skip left-right cherry-pick cherry-mark merge-base no-ext-diff text minimal \
ignore-all-space ignore-space-change check summary count parents full-index function-context raw \
topo-order date-order regexp-ignore-case invert-grep ancestry-path compact-summary cc";
const GH: &str = "R:q:L:s:b:j:c repo: json: jq: limit: state: author: label: search: comments log \
log-failed job: workflow: branch: watch interval: required fail-fast name-only commit: user: status: \
head: base: attempt: exit-status verbose patch";

const KNOWN: &[Known] = &[
    known("git log", LOG, Does::Reads),
    known("git show", LOG, Does::Reads),
    known("git diff", LOG, Does::Reads),
    known("git rev-list", LOG, Does::Reads),
    known("git stash list", LOG, Does::Reads),
    known(
        "git grep",
        "#niEFPlLcohHwvqIaWA:B:C:e:m: name-only files-with-matches ignore-case line-number count \
         untracked cached no-index and or not extended-regexp fixed-strings perl-regexp \
         word-regexp heading break show-function function-context max-depth no-color color",
        Does::Reads,
    ),
    known(
        "git status",
        "sbzuv short branch porcelain ignored untracked-files show-stash no-renames",
        Does::Reads,
    ),
    known(
        "git rev-parse",
        "q show-toplevel abbrev-ref short verify quiet git-dir git-common-dir git-path \
         absolute-git-dir is-inside-work-tree is-bare-repository symbolic-full-name show-prefix \
         path-format",
        Does::Reads,
    ),
    known(
        "git ls-files",
        "zocdmstui others cached modified deleted stage exclude-standard error-unmatch ignored \
         directory full-name unmerged",
        Does::Reads,
    ),
    known(
        "git ls-tree",
        "rtdlz name-only name-status long full-tree full-name object-only abbrev format",
        Does::Reads,
    ),
    known(
        "git merge-base",
        "a is-ancestor all fork-point octopus",
        Does::Reads,
    ),
    known(
        "git for-each-ref",
        "- format sort count contains merged no-merged points-at",
        Does::Reads,
    ),
    known("git cat-file", "tspe", Does::Reads),
    known("git blame", "L:wslep porcelain date", Does::Reads),
    known(
        "git worktree list",
        "vz porcelain verbose",
        Does::ReadsAtMost(0),
    ),
    known(
        "git branch",
        "arvliq show-current list all remotes verbose contains: no-contains: merged no-merged \
         sort format points-at: column no-color",
        Does::Lists,
    ),
    known(
        "git tag",
        "lin# list sort format contains: no-contains: merged no-merged points-at: column",
        Does::Lists,
    ),
    known("git remote get-url", "- all push", Does::Reads),
    known("git remote", "v verbose", Does::ReadsAtMost(0)),
    known(
        "git ls-remote",
        "qht heads tags refs quiet exit-code symref sort",
        Does::Fetches,
    ),
    known(
        "git fetch",
        "qptv quiet prune tags no-tags all depth verbose",
        Does::Fetches,
    ),
    known("gh pr view", GH, Does::Reads),
    known("gh pr checks", GH, Does::Reads),
    known("gh pr list", GH, Does::Reads),
    known("gh pr diff", GH, Does::Reads),
    known("gh run list", GH, Does::Reads),
    known("gh run view", GH, Does::Reads),
    known("gh run watch", GH, Does::Reads),
    known("gh repo view", GH, Does::Reads),
    known("gh issue view", GH, Does::Reads),
    known("gh issue list", GH, Does::Reads),
    known("gh release view", GH, Does::Reads),
    known("gh release list", GH, Does::Reads),
    known(
        "gh api",
        "q:i jq: paginate slurp include cache:",
        Does::Reads,
    ),
    known(
        "docker ps",
        "aqnlf: all quiet no-trunc format: filter: latest size",
        Does::Reads,
    ),
    known(
        "docker logs",
        "ftn: tail: since: until: follow timestamps details",
        Does::Reads,
    ),
    known("docker inspect", "f:s format: type: size", Does::Reads),
    known(
        "docker images",
        "aqf: all quiet no-trunc format: filter: digests",
        Does::Reads,
    ),
    known(
        "sort",
        "nruhVfbgMzscdik:t: numeric-sort reverse unique human-numeric-sort version-sort key: \
         field-separator:",
        Does::Reads,
    ),
    known(
        "uniq",
        "cduif:s:w: count repeated unique ignore-case",
        Does::ReadsAtMost(1),
    ),
    known(
        "date",
        "uIRd:r: date: utc iso-8601 rfc-3339 reference:",
        Does::Formats,
    ),
    known("ss", "tulnpaHx4", Does::Reads),
    known(
        "diff",
        "#urNqwbBaiyU: unified brief recursive new-file side-by-side ignore-all-space color",
        Does::Reads,
    ),
    known(
        "rg",
        "#nilcowvFSsuUNHIhg:t:T:A:B:C:e:m: files hidden no-ignore glob: type: count only-matching \
         no-heading line-number no-line-number ignore-case files-with-matches fixed-strings \
         multiline context: color: max-count: no-messages sort:",
        Does::Reads,
    ),
    known("mkdir", "pv parents", Does::Writes),
    known("rm", "fv force", Does::Writes),
    known("cp", "pfvnu", Does::Copies),
];

const fn known(name: &'static str, options: &'static str, does: Does) -> Known {
    Known {
        name,
        options,
        does,
    }
}

const FIND: &str = " -H -L -name -iname -path -ipath -wholename -regex -regextype -type -maxdepth \
-mindepth -size -mtime -mmin -ctime -cmin -newer -newermt -empty -user -perm -links -samefile -xdev \
-prune -quit -depth -not -o -or -a -and -true -false -print -print0 -printf -ls ";
/// What a test may ask: no name is looked up, and nothing is worked out as a number.
const ASKS: &str = " -n -z -e -f -d -s ";
const COMPARES: &str = " = != ";

/// Names a script may set: no program and no shell reads one of them. A name of one or
/// two characters is known to be one too.
const NAMES: &str = " BASE LOG SRC ";

const DEVICES: &str = " /dev/null /dev/stdout /dev/stderr ";

/// Words that open or go on with a compound command, and the ones that end it.
const OPENS: &[&str] = &["if", "while", "until", "{"];
const GOES_ON: &[&str] = &["then", "else", "do"];
const CLOSES: &[&str] = &["fi", "done", "}"];

/// A file a command writes, and a directory it may stand in then.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Write {
    pub dir: String,
    pub file: String,
}

/// Where and for whom a command is read.
pub struct Setting<'a> {
    pub cwd: &'a str,
    pub home: &'a str,
    /// Patterns of the user's own heavy commands.
    pub heavy: &'a [&'a str],
    /// The directory `to` seen from `from`; `None` when it is not there, or when the text
    /// does not settle which one it is.
    pub enter: &'a dyn Fn(&str, &str) -> Option<String>,
}

/// Every file `command` writes, when all of it is known.
///
/// # Errors
/// The [`Doubt`] that leaves it to the TypeScript judge.
pub fn read_shell(command: &str, setting: &Setting<'_>) -> Result<Vec<Write>, Doubt> {
    let mut reader = Reader {
        setting,
        segments: 0,
        writes: Vec::new(),
    };
    let mut values = Values::new();
    if is_plain(setting.home) {
        values.insert("HOME".to_owned(), vec![setting.home.to_owned()]);
    }
    reader.script(command, Some(vec![setting.cwd.to_owned()]), values)?;
    Ok(reader.writes)
}

/// The texts a name may stand for: one, or one for each turn of its loop.
type Values = BTreeMap<String, Vec<String>>;

/// A word as the program gets it.
#[derive(Debug, Clone)]
struct Word {
    text: String,
    /// Part of it is only known to the shell.
    open: bool,
    /// It may be more words than one, or none.
    wide: bool,
}

impl Word {
    /// Whether it is one word, and all of it is known.
    fn is_one(&self) -> bool {
        !self.open && !self.wide
    }

    fn is(&self, text: &str) -> bool {
        self.is_one() && self.text == text
    }
}

struct Reader<'a> {
    setting: &'a Setting<'a>,
    segments: usize,
    writes: Vec<Write>,
}

/// Every folder a script may stand in: a `cd` that fails or is passed over stays where it
/// was. `None` when one of them is not known.
type Dirs = Option<Vec<String>>;

impl Reader<'_> {
    fn script(&mut self, text: &str, mut dirs: Dirs, mut values: Values) -> Result<(), Doubt> {
        known_signs(text)?;
        if opens_heredoc(text) {
            return Err("doubt_heredoc");
        }
        let options = SegmentOptions {
            spans: true,
            budget: None,
        };
        let segments = segments_of(text, ShellDialect::Posix, options);
        self.segments += segments.len();
        if self.segments > MAX_SEGMENTS {
            return Err("doubt_long");
        }
        let set = names_set(&segments);
        values.retain(|name, _| !set.assigned.contains(name) && !set.loops.contains(name));
        // A line that ends in `&&` or `||` goes on: the tokenizer forgets that.
        let goes_on = text.split(['&', '|']).skip(1).any(|after| {
            let after = after.trim_start_matches([' ', '\t', '\\']);
            after.starts_with(['\n', '#'])
        });
        // The compound commands around a segment, each with the name its loop sets.
        let mut around: Vec<Option<String>> = Vec::new();
        for segment in &segments {
            if segment.unanalyzable.is_some() {
                return Err("doubt_unreadable");
            }
            // A subshell, a function and an array look the same here.
            if segment.group.is_some() {
                return Err("doubt_group");
            }
            if !segment.stdin.is_empty() && text.contains("<<<") {
                return Err("doubt_heredoc");
            }
            if !known_inputs(&segment.inputs) {
                return Err("doubt_input");
            }
            for sub in &segment.subs {
                self.script(sub, dirs.clone(), values.clone())?;
            }
            for (file, span) in segment.redirects.iter().zip(&segment.redirect_spans) {
                let raw = text.get(span.0..span.1).unwrap_or("");
                for word in self.word(raw, file, &values)? {
                    // Not files, but only a redirect that names one as it is says that.
                    if !(word.is(file) && listed(DEVICES, file)) {
                        self.write(&dirs, &word)?;
                    }
                }
            }
            let raw_of = |at: usize| {
                let span = segment.spans.get(at).copied().unwrap_or_default();
                text.get(span.0..span.1).unwrap_or("")
            };
            let mut at = 0;
            // A quoted `done` is the name of a program.
            while let Some(word) = segment.words.get(at).filter(|word| *word == raw_of(at)) {
                let word = word.as_str();
                if OPENS.contains(&word) {
                    around.push(None);
                } else if CLOSES.contains(&word) {
                    if let Some(Some(name)) = around.pop() {
                        values.remove(&name);
                    }
                } else if !GOES_ON.contains(&word) {
                    break;
                }
                at += 1;
            }
            let words: Vec<Vec<Word>> = (at..segment.words.len())
                .map(|at| {
                    let word = segment.words.get(at).map_or("", String::as_str);
                    self.word(raw_of(at), word, &values)
                })
                .collect::<Result<_, _>>()?;
            let first = segment.words.get(at).map_or("", String::as_str);
            if first == "for" && raw_of(at) == first {
                let (name, turns) = loop_of(segment.words.get(at..).unwrap_or(&[]), &words)?;
                if let Some(turns) = turns.filter(|_| !set.assigned.contains(&name)) {
                    values.insert(name.clone(), turns);
                }
                around.push(Some(name));
                continue;
            }
            let certain = around.is_empty() && !segment.conditional && !goes_on;
            let line = segment.words.get(at..).unwrap_or(&[]);
            let assigns = assignments(line, |word| raw_of(at + word))?;
            if assigns == line.len() {
                for (word, at) in line.iter().zip(at..) {
                    let Some((name, value)) = parse_assignment(word) else {
                        continue;
                    };
                    if certain && set.once(name) {
                        let raw = raw_of(at).split_once('=').map_or("", |(_, raw)| raw);
                        if let [value] = self.word(raw, value, &values)?.as_slice()
                            && !value.open
                            && is_plain(&value.text)
                        {
                            values.insert(name.to_owned(), vec![value.text.clone()]);
                        }
                    }
                }
                continue;
            }
            if first == "cd" {
                // In a loop it moves the lines before it too.
                if !around.is_empty() {
                    return Err("doubt_directory");
                }
                dirs = self.moved(dirs, &words);
                continue;
            }
            for line in lines_of(words.get(assigns..).unwrap_or(&[]))? {
                self.run(&line, &dirs)?;
            }
        }
        Ok(())
    }

    /// What `raw`, a word as it was typed, stands for: one text, or one for each value of
    /// the names in it. Only the forms below are known, and the tokenizer has to have read
    /// it as `word` too.
    fn word(&self, raw: &str, word: &str, values: &Values) -> Result<Vec<Word>, Doubt> {
        // As a word of its own a brace may begin or end a command, in zsh anywhere.
        if matches!(raw, "{" | "}") {
            return Err("doubt_expansion");
        }
        let mut texts = vec![String::new()];
        // The word as the tokenizer gives it: with the names in it.
        let mut typed = String::new();
        let (mut open, mut wide, mut quoted, mut runs) = (false, false, false, false);
        let mut rest = raw;
        while let Some(c) = rest.chars().next() {
            let (at_start, before) = (rest.len() == raw.len(), typed.chars().next_back());
            let after = rest.get(c.len_utf8()..).unwrap_or("");
            let mut put = |text: &str| {
                typed.push_str(text);
                texts.iter_mut().for_each(|to| to.push_str(text));
            };
            rest = after;
            match c {
                '"' => quoted = !quoted,
                '\'' if !quoted => {
                    let (text, end) = after.split_once('\'').ok_or("doubt_unreadable")?;
                    put(text);
                    rest = end;
                }
                '\\' => {
                    let next = after.chars().next().ok_or("doubt_unreadable")?;
                    let escapes = !quoted || "\"\\$`\n".contains(next);
                    if escapes {
                        rest = after.get(next.len_utf8()..).unwrap_or("");
                    }
                    match next {
                        '\n' => {}
                        _ if escapes => put(next.encode_utf8(&mut [0; 4])),
                        _ => put("\\"),
                    }
                }
                '`' => {
                    let (inner, end) = after.split_once('`').ok_or("doubt_unreadable")?;
                    // The shell takes some of them away before it reads the command.
                    if inner.contains('\\') {
                        return Err("doubt_expansion");
                    }
                    (open, wide, runs, rest) = (true, wide || !quoted, true, end);
                }
                '$' if after.starts_with('(') => {
                    let end = substitution_close(after).ok_or("doubt_unreadable")?;
                    (open, wide, runs) = (true, wide || !quoted, true);
                    rest = after.get(end + 1..).unwrap_or("");
                }
                // `$'…'` has escapes of its own.
                '$' if !quoted && after.starts_with(['\'', '"']) => return Err("doubt_expansion"),
                '$' => {
                    let (name, end) = name_of(after);
                    typed.push('$');
                    typed.push_str(after.strip_suffix(end).unwrap_or(""));
                    rest = end;
                    // zsh reads on after a name: a part of it, or a modifier.
                    let known = values.get(name).filter(|_| !end.starts_with(['[', ':']));
                    match known {
                        _ if name.is_empty() => texts.iter_mut().for_each(|to| to.push('$')),
                        Some(known) if texts.len() * known.len() <= MAX_LINES => {
                            texts = texts
                                .iter()
                                .flat_map(|text| {
                                    known.iter().map(move |value| format!("{text}{value}"))
                                })
                                .collect();
                        }
                        _ => (open, wide) = (true, wide || !quoted),
                    }
                }
                _ if quoted => put(c.encode_utf8(&mut [0; 4])),
                '~' if at_start && (after.is_empty() || after.starts_with('/')) => {
                    typed.push('~');
                    texts
                        .iter_mut()
                        .for_each(|to| to.push_str(self.setting.home));
                }
                '{' if !after.trim_start_matches(is_name_char).starts_with('}') => {
                    let (open, text) = (!has_plain_braces(raw), word.to_owned());
                    // The tokenizer gives a text that comes twice only once.
                    let wide = true;
                    return Ok(vec![Word { text, open, wide }]);
                }
                '*' | '?' | '[' if raw != "[" => {
                    put(c.encode_utf8(&mut [0; 4]));
                    (open, wide) = (true, true);
                }
                _ if c.is_alphanumeric() || !c.is_ascii() || "_./:@%+,=-~^#![]{}".contains(c) => {
                    put(c.encode_utf8(&mut [0; 4]));
                    // A home after `:` or `=`, and what zsh makes of `=name`.
                    open |= c == '~' && (at_start || matches!(before, Some(':' | '=')));
                    open |= c == '=' && at_start && after.starts_with(char::is_alphanumeric);
                }
                _ => return Err("doubt_unreadable"),
            }
        }
        if quoted || !(runs || typed == word) {
            return Err("doubt_unreadable");
        }
        let words = texts.into_iter().map(|text| Word { text, open, wide });
        Ok(words.collect())
    }

    /// Whether a word of `line` begins one of the user's own heavy commands.
    fn is_heavy(&self, line: &[Word]) -> bool {
        self.setting.heavy.iter().any(|pattern| {
            let first = pattern.split_whitespace().next();
            first.is_none_or(|first| {
                first.contains('*') || line.iter().any(|word| word.text == first)
            })
        })
    }

    fn moved(&self, dirs: Dirs, words: &[Vec<Word>]) -> Dirs {
        let target = match words {
            [_] => Some(self.setting.home),
            [_, target] => match target.as_slice() {
                [target] if target.is_one() && is_path(&target.text) => Some(&*target.text),
                _ => None,
            },
            _ => None,
        }?;
        let mut dirs = dirs?;
        for at in 0..dirs.len() {
            let to = (self.setting.enter)(dirs.get(at)?, target)?;
            if !dirs.contains(&to) {
                dirs.push(to);
            }
        }
        (dirs.len() <= MAX_DIRS).then_some(dirs)
    }

    fn write(&mut self, dirs: &Dirs, file: &Word) -> Result<(), Doubt> {
        if file.open || !is_path(&file.text) {
            return Err("doubt_target");
        }
        let at = if file.text.starts_with('/') {
            vec!["/".to_owned()]
        } else {
            dirs.clone().ok_or("doubt_directory")?
        };
        if self.writes.len() + at.len() > MAX_WRITES {
            return Err("doubt_long");
        }
        self.writes.extend(at.into_iter().map(|dir| Write {
            dir,
            file: file.text.clone(),
        }));
        Ok(())
    }

    /// One program with its words, past a `timeout` that only bounds it.
    fn run(&mut self, line: &[Word], dirs: &Dirs) -> Result<(), Doubt> {
        if self.is_heavy(line) {
            return Err("heavy");
        }
        let line = match line {
            [first, bounds @ ..] if first.is("timeout") => past_timeout(bounds)?,
            _ => line,
        };
        let Some((program, args)) = line.split_first() else {
            return Ok(());
        };
        if !program.is_one() {
            return Err("doubt_program");
        }
        match &*program.text {
            "sed" => {
                for file in sed_writes(args)? {
                    self.write(dirs, file)?;
                }
                return Ok(());
            }
            "find" => return find(args),
            // Any other conversion works its argument out, or sets a name.
            "printf" => {
                return match args.first() {
                    Some(format) if format.is_one() && only_texts(&format.text) => Ok(()),
                    _ => Err("doubt_option"),
                };
            }
            "command" if args.first().is_some_and(|word| word.is("-v")) => return Ok(()),
            "exit" | "break" if args.iter().all(is_number) => return Ok(()),
            "test" => return asks(args),
            "[" => {
                let (end, asked) = args.split_last().ok_or("doubt_option")?;
                return if end.is("]") {
                    asks(asked)
                } else {
                    Err("doubt_option")
                };
            }
            name if listed(READS, name) => return Ok(()),
            _ => {}
        }
        let line = match &*program.text {
            "git" => past_git_options(line)?,
            _ => line.to_vec(),
        };
        let (known, args) = KNOWN
            .iter()
            .find_map(|known| Some((known, past_name(&line, known.name)?)))
            .ok_or("doubt_program")?;
        let operands = operands_of(args, known.options)?;
        self.does(known, args, &operands, dirs)
    }

    fn does(
        &mut self,
        known: &Known,
        args: &[Word],
        operands: &[&Word],
        dirs: &Dirs,
    ) -> Result<(), Doubt> {
        let counted = !args.iter().any(|word| word.wide);
        let allowed = match known.does {
            Does::Reads => true,
            Does::ReadsAtMost(most) => counted && operands.len() <= most,
            Does::Lists => {
                let first = args.first().map_or("", |word| &*word.text);
                operands.is_empty() || (counted && matches!(first, "-l" | "--list"))
            }
            Does::Formats => operands.iter().all(|word| word.text.starts_with('+')),
            Does::Fetches => operands.iter().all(|word| {
                word.text.starts_with(|c: char| c.is_ascii_alphanumeric())
                    && word
                        .text
                        .chars()
                        .all(|c| is_name_char(c) || "./-".contains(c))
            }),
            Does::Writes => {
                for file in operands {
                    self.write(dirs, file)?;
                }
                true
            }
            Does::Copies => {
                let Some((into, from)) = operands
                    .split_last()
                    .filter(|(_, from)| counted && !from.is_empty())
                else {
                    return Err("doubt_operand");
                };
                // As a file or as a folder: what is in `into` is where `into` is.
                for file in from {
                    let name = file.text.rsplit('/').next().unwrap_or("");
                    let text = format!("{}/{name}", into.text);
                    let (open, wide) = (false, false);
                    self.write(dirs, &Word { text, open, wide })?;
                }
                true
            }
        };
        if allowed {
            Ok(())
        } else {
            Err("doubt_operand")
        }
    }
}

fn listed(list: &str, word: &str) -> bool {
    !word.contains(' ') && list.contains(&format!(" {word} "))
}

fn is_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// Every sign of the shell that `text` holds is one whose meaning is known here, quoted
/// or not.
fn known_signs(text: &str) -> Result<(), Doubt> {
    // A sum runs the commands in it, and in what its names hold.
    if text.contains("((") || text.contains("$[") {
        return Err("doubt_sum");
    }
    // Any other space parts words for the tokenizer and not for the shell.
    let is_space = |c: char| c.is_whitespace() || c.is_control() || c == '\u{feff}';
    if text.chars().any(|c| is_space(c) && !" \t\n".contains(c)) {
        return Err("doubt_unreadable");
    }
    for after in text.split('$').skip(1) {
        let known = match after.strip_prefix('{') {
            Some(name) => name
                .split_once('}')
                .is_some_and(|(name, _)| !name.is_empty() && name.chars().all(is_name_char)),
            None => after
                .chars()
                .next()
                .is_none_or(|c| is_name_char(c) || "(?!#@*-\"' \t\n|/).,".contains(c)),
        };
        if !known {
            return Err("doubt_expansion");
        }
    }
    // The tokenizer takes a quoted digit for the number of a stream.
    for (at, _) in text.match_indices('>') {
        let before = text.get(..at).unwrap_or("");
        let bare = before
            .strip_suffix(|c: char| c.is_ascii_digit())
            .unwrap_or(before);
        if bare.ends_with(['\'', '"']) || (bare != before && bare.ends_with('\\')) {
            return Err("doubt_target");
        }
    }
    // The tokenizer takes the `|` in it for a pipe, and what follows the file for a program.
    if text.contains(">|") || text.contains(">&|") {
        return Err("doubt_target");
    }
    // To every shell only `>&1` alone is a stream: zsh takes `>>&1` and `>&1-` for files, and
    // what `<&` is given may be read twice.
    let is_stream = |after: &str| {
        let mut rest = after.trim_start_matches([' ', '\t']).chars();
        rest.next().is_some_and(|c| c.is_ascii_digit() || c == '-')
            && rest.next().is_none_or(|c| " \t\n;|&)\"'`".contains(c))
    };
    for (at, _) in text.match_indices(">&") {
        let (before, after) = text.split_at(at);
        let after = after.get(2..).unwrap_or("");
        let is_file = !after
            .trim_start()
            .starts_with(|c: char| c.is_ascii_digit() || c == '-');
        if !(is_file || is_stream(after) && !before.ends_with('>')) {
            return Err("doubt_target");
        }
    }
    if !text.split("<&").skip(1).all(is_stream) {
        return Err("doubt_input");
    }
    let is_heredoc = |at: usize| {
        let (before, after) = text.split_at(at);
        !before.ends_with('<') && !after.starts_with("<<<")
    };
    for (at, _) in text.match_indices("<<").filter(|(at, _)| is_heredoc(*at)) {
        if !known_heredoc(text, text.get(at + 2..).unwrap_or("")) {
            return Err("doubt_heredoc");
        }
    }
    Ok(())
}

/// Whether a heredoc that `opening` goes on after `<<` has a plain end word, and every line
/// that could end it is one that does for the shell too.
fn known_heredoc(text: &str, opening: &str) -> bool {
    let tabs = opening.starts_with('-');
    let opening = opening
        .strip_prefix('-')
        .unwrap_or(opening)
        .trim_start_matches([' ', '\t']);
    let quote = opening.chars().next().filter(|c| "'\"".contains(*c));
    let inner = quote.map_or(opening, |_| opening.get(1..).unwrap_or(""));
    let rest = inner.trim_start_matches(is_name_char);
    let end = inner.strip_suffix(rest).unwrap_or("");
    let rest = quote.map_or(Some(rest), |quote| rest.strip_prefix(quote));
    !end.is_empty()
        && rest.is_some_and(|rest| {
            rest.is_empty() || rest.starts_with([' ', '\t', '\n', ';', '&', '|', '>', ')'])
        })
        && text.lines().all(|line| {
            let ends = line.trim().strip_prefix(end).map(str::trim_start);
            let line = if tabs {
                line.trim_start_matches('\t')
            } else {
                line
            };
            line == end || !ends.is_some_and(|rest| rest.is_empty() || rest.starts_with(')'))
        })
}

/// Whether each file read by `<` is a path or a name: no sign in it that the tokenizer and
/// the shell may read otherwise.
fn known_inputs(inputs: &[String]) -> bool {
    let known = |c: char| is_name_char(c) || "./:@%+,=- ~${}".contains(c);
    inputs.iter().all(|file| file.chars().all(known))
}

/// The name that a `$` before `text` stands for, and what comes after it. An empty name: the
/// `$` is one.
fn name_of(text: &str) -> (&str, &str) {
    if let Some((name, end)) = text.strip_prefix('{').and_then(|text| text.split_once('}')) {
        return (name, end);
    }
    let one = text.starts_with(|c: char| c.is_ascii_digit() || "?!$#@*-".contains(c));
    let len = text.chars().take_while(|c| is_name_char(*c)).count();
    text.split_at_checked(if one { 1 } else { len })
        .unwrap_or(("", text))
}

/// Whether the braces of `raw` hold only plain texts with commas between them, and no other
/// braces: the tokenizer writes these out in the shell's order.
fn has_plain_braces(raw: &str) -> bool {
    let is_list = |after: &str| {
        let list = after.split(['{', '}']).next().unwrap_or("");
        after
            .get(list.len()..)
            .is_some_and(|end| end.starts_with('}'))
            && (list.contains(',') || !list.contains(".."))
    };
    raw.chars()
        .all(|c| is_name_char(c) || "./@%+=,{}-".contains(c))
        && raw.split('{').skip(1).all(is_list)
}

/// Whether a script may set `name`, and nothing else reads or sets it: `_` is the shell's.
fn is_harmless(name: &str) -> bool {
    let word = !name.is_empty() && name.chars().all(is_name_char);
    word && name != "_" && (name.len() <= 2 || listed(NAMES, name))
}

/// The names a script sets.
#[derive(Default)]
struct NamesSet {
    assigned: BTreeSet<String>,
    more_than_once: BTreeSet<String>,
    loops: BTreeSet<String>,
}

impl NamesSet {
    fn once(&self, name: &str) -> bool {
        !self.more_than_once.contains(name) && !self.loops.contains(name)
    }

    fn add(&mut self, name: &str) {
        if !self.assigned.insert(name.to_owned()) {
            self.more_than_once.insert(name.to_owned());
        }
    }
}

fn names_set(segments: &[Segment]) -> NamesSet {
    let mut set = NamesSet::default();
    for segment in segments {
        let mut words = segment.words.iter();
        while let Some(word) = words.next() {
            if let Some((name, _)) = parse_assignment(word) {
                set.add(name);
                if word.contains("+=") {
                    set.add(name);
                }
            } else if word == "for" {
                set.loops.extend(words.next().cloned());
            }
        }
    }
    set
}

/// How many assignments `line` begins with, all of names that are known to be harmless.
fn assignments<'a>(line: &[String], raw_of: impl Fn(usize) -> &'a str) -> Result<usize, Doubt> {
    let mut count = 0;
    for word in line {
        let Some((name, _)) = parse_assignment(word) else {
            break;
        };
        // Quoted, it is the name of a program.
        let sets = raw_of(count).strip_prefix(name);
        if !sets.is_some_and(|sets| sets.starts_with(['=', '+'])) {
            break;
        }
        if !is_harmless(name) {
            return Err("doubt_environment");
        }
        count += 1;
    }
    Ok(count)
}

/// The name a `for` sets, and its texts when all of them are known.
fn loop_of(line: &[String], words: &[Vec<Word>]) -> Result<(String, Option<Vec<String>>), Doubt> {
    let [_, name, second, ..] = line else {
        return Err("doubt_loop");
    };
    let turns = words.get(3..).unwrap_or(&[]);
    if second != "in" || turns.is_empty() || turns.len() > MAX_LINES {
        return Err("doubt_loop");
    }
    if !is_harmless(name) {
        return Err("doubt_environment");
    }
    let turns: Vec<&Word> = turns.iter().flatten().collect();
    let plain =
        turns.len() <= MAX_LINES && turns.iter().all(|word| !word.open && is_plain(&word.text));
    let texts = turns.iter().map(|word| word.text.clone()).collect();
    Ok((name.clone(), plain.then_some(texts)))
}

/// Every line that `words` stand for.
fn lines_of(words: &[Vec<Word>]) -> Result<Vec<Vec<Word>>, Doubt> {
    let mut lines: Vec<Vec<Word>> = vec![Vec::new()];
    for texts in words {
        if lines.len() * texts.len() > MAX_LINES {
            return Err("doubt_loop");
        }
        lines = lines
            .iter()
            .flat_map(|line| {
                texts.iter().map(move |word| {
                    let mut line = line.clone();
                    line.push(word.clone());
                    line
                })
            })
            .collect();
    }
    Ok(lines)
}

/// Whether a known text stays one word wherever it is put.
fn is_plain(text: &str) -> bool {
    text.len() <= MAX_VALUE && is_path(text) && !text.contains(' ')
}

/// A path that no shell reads otherwise.
fn is_path(text: &str) -> bool {
    text.starts_with(|c: char| is_name_char(c) || "./".contains(c))
        && text
            .chars()
            .all(|c| is_name_char(c) || "./:@%+,=- ".contains(c))
}

/// Whether `text` has a heredoc that may hold a command: the shell reads its body unless
/// the end word is quoted. The judge finds one in a quoted text and in a comment too.
fn opens_heredoc(text: &str) -> bool {
    text.contains(['$', '`', '\\'])
        && text.split("<<").skip(1).any(|after| {
            !after
                .trim_start_matches(['-', ' ', '\t'])
                .starts_with(['\'', '"'])
        })
}

/// The words after `name` (`git stash list`), when `line` begins with it.
fn past_name<'a>(line: &'a [Word], name: &str) -> Option<&'a [Word]> {
    let mut at = 0;
    for part in name.split(' ') {
        let word = line.get(at)?;
        if !word.is(part) {
            return None;
        }
        at += 1;
    }
    line.get(at..)
}

/// `git` without the `-C <dir>` and `--no-pager` before its subcommand.
fn past_git_options(line: &[Word]) -> Result<Vec<Word>, Doubt> {
    let mut at = 1;
    while let Some(word) = line.get(at) {
        at += match line.get(at + 1) {
            Some(dir) if word.is("-C") && dir.is_one() => 2,
            _ if word.is("--no-pager") => 1,
            _ => break,
        };
    }
    let (git, rest) = line.split_at_checked(at).ok_or("doubt_option")?;
    Ok(git.iter().take(1).chain(rest).cloned().collect())
}

/// What `timeout` runs, after its times.
fn past_timeout(words: &[Word]) -> Result<&[Word], Doubt> {
    let is_time = |word: &Word| {
        word.is_one()
            && word.text.starts_with(|c: char| c.is_ascii_digit())
            && word
                .text
                .chars()
                .all(|c| c.is_ascii_digit() || ".smhd".contains(c))
    };
    let words = match words {
        [option, time, rest @ ..] if option.is("-k") && is_time(time) => rest,
        _ => words,
    };
    match words {
        [time, rest @ ..] if is_time(time) => Ok(rest),
        _ => Err("doubt_option"),
    }
}

fn is_number(word: &Word) -> bool {
    word.is_one() && !word.text.is_empty() && word.text.bytes().all(|b| b.is_ascii_digit())
}

/// `test` with one question whose sign is known: any other form may look up a name.
fn asks(words: &[Word]) -> Result<(), Doubt> {
    let is = |list: &str, word: &Word| word.is_one() && listed(list, &word.text);
    let known = match words {
        [ask, _] => is(ASKS, ask),
        [_, compare, _] => is(COMPARES, compare),
        _ => false,
    };
    if known && !words.iter().any(|word| word.wide) {
        Ok(())
    } else {
        Err("doubt_option")
    }
}

/// Whether a format of `printf` has no conversion but `%s`, with a width of digits, and `%%`.
fn only_texts(format: &str) -> bool {
    !format.starts_with('-')
        && format.replace("%%", "").split('%').skip(1).all(|after| {
            let width = after
                .trim_start_matches('-')
                .trim_start_matches(|c: char| c.is_ascii_digit());
            width.starts_with('s')
        })
}

/// The operands of a program whose every option is in `options`.
fn operands_of<'a>(args: &'a [Word], options: &str) -> Result<Vec<&'a Word>, Doubt> {
    let mut parts = options.split_whitespace();
    let short = parts.next().unwrap_or("");
    let long: Vec<&str> = parts.collect();
    let mut operands = Vec::new();
    let mut words = args.iter();
    while let Some(word) = words.next() {
        // What the shell puts there may be an option.
        if word.open {
            return Err("doubt_expansion");
        }
        let takes_next = if word.text == "--" {
            for word in words.by_ref() {
                if word.open {
                    return Err("doubt_expansion");
                }
                operands.push(word);
            }
            false
        } else if let Some(option) = word.text.strip_prefix("--") {
            let (name, value) = option
                .split_once('=')
                .map_or((option, None), |(name, value)| (name, Some(value)));
            let valued = long
                .iter()
                .any(|known| known.strip_suffix(':') == Some(name));
            if !valued && !long.contains(&name) {
                return Err("doubt_option");
            }
            valued && value.is_none()
        } else if let Some(cluster) = word.text.strip_prefix('-').filter(|text| !text.is_empty()) {
            cluster_takes_next(cluster, short)?
        } else {
            operands.push(word);
            false
        };
        if takes_next
            && words
                .next()
                .is_none_or(|value| !value.is_one() || value.text.starts_with('-'))
        {
            return Err("doubt_option");
        }
    }
    Ok(operands)
}

/// Reads joined short options as the program does; whether the last takes the next word.
fn cluster_takes_next(cluster: &str, short: &str) -> Result<bool, Doubt> {
    let mut letters = cluster.chars();
    while let Some(letter) = letters.next() {
        if letter.is_ascii_digit() && short.contains('#') {
            continue;
        }
        let at = short
            .find(letter)
            .filter(|_| letter.is_ascii_alphanumeric())
            .ok_or("doubt_option")?;
        if short
            .get(at + 1..)
            .is_some_and(|rest| rest.starts_with(':'))
        {
            return Ok(letters.as_str().is_empty());
        }
    }
    Ok(false)
}

fn find(args: &[Word]) -> Result<(), Doubt> {
    for word in args {
        if word.open {
            return Err("doubt_expansion");
        }
        if word.text.starts_with('-') && !listed(FIND, &word.text) {
            return Err("doubt_option");
        }
    }
    Ok(())
}

/// The files `sed` edits, when its scripts only print, delete and substitute.
fn sed_writes(args: &[Word]) -> Result<Vec<&Word>, Doubt> {
    if args.iter().any(|word| word.open || word.wide) {
        return Err("doubt_expansion");
    }
    let mut words = args.iter();
    let (mut in_place, mut scripts, mut files) = (false, Vec::new(), Vec::new());
    while let Some(word) = words.next() {
        match &*word.text {
            // On macOS it takes the next word, and the script is another one.
            "-i" if cfg!(not(target_os = "macos")) => in_place = true,
            "-e" => scripts.push(words.next().ok_or("doubt_option")?),
            option if option.starts_with('-') => {
                let known = option.bytes().skip(1).all(|b| b"nErsuz".contains(&b));
                if !known || option.len() == 1 {
                    return Err("doubt_option");
                }
            }
            _ => files.push(word),
        }
    }
    if scripts.is_empty() && !files.is_empty() {
        scripts.push(files.remove(0));
    }
    if !scripts.iter().all(|script| only_edits(&script.text)) {
        return Err("doubt_script");
    }
    Ok(if in_place { files } else { Vec::new() })
}

/// Whether a sed script has no command but `p`, `d`, `q`, `=` and `s`, and none of its
/// flags write (`w`) or run (`e`).
fn only_edits(script: &str) -> bool {
    let mut chars = script.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '/' => {
                if !past_delimiter(&mut chars, '/') {
                    return false;
                }
            }
            's' => {
                let Some(delimiter) = chars.next().filter(char::is_ascii_punctuation) else {
                    return false;
                };
                if delimiter == '\\'
                    || !past_delimiter(&mut chars, delimiter)
                    || !past_delimiter(&mut chars, delimiter)
                {
                    return false;
                }
                while chars
                    .next_if(|c| c.is_ascii_digit() || matches!(c, 'g' | 'p' | 'I'))
                    .is_some()
                {}
            }
            '0'..='9'
            | ' '
            | ','
            | ';'
            | '\n'
            | '$'
            | '+'
            | '!'
            | '{'
            | '}'
            | 'p'
            | 'd'
            | 'q'
            | '=' => {}
            _ => return false,
        }
    }
    true
}

/// Reads up to the next `delimiter`; false where it may stand for itself (in brackets), or is missing.
fn past_delimiter(chars: &mut std::iter::Peekable<std::str::Chars<'_>>, delimiter: char) -> bool {
    let mut bracket = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                chars.next();
            }
            _ if c == delimiter => return !bracket,
            // `[:alpha:]` in brackets; the other names there are left.
            '[' if bracket => {
                if chars.next_if_eq(&':').is_some() {
                    while chars.next_if(char::is_ascii_lowercase).is_some() {}
                    if chars.next() != Some(':') || chars.next() != Some(']') {
                        return false;
                    }
                } else if matches!(chars.peek(), Some('.' | '=')) {
                    return false;
                }
            }
            '[' => {
                chars.next_if_eq(&'^');
                // `[]…]` holds the bracket itself.
                if chars.peek() == Some(&']') {
                    return false;
                }
                bracket = true;
            }
            ']' => bracket = false,
            _ => {}
        }
    }
    false
}
