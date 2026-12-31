//! The shell commands the binary answers for itself, and what they write (#1254).
//!
//! An allow-list: a command is read only when every program in it, every option
//! and every name it sets is in the tables below, in a spelling known here.
//! Everything else is a [`Doubt`], and the call goes to the TypeScript judge:
//! an unknown program is not harmless, it is unknown. So a rule that is missing
//! here can only cost time.
//!
//! None of the programs below runs another one, commits, pushes, builds or
//! installs. What is left to judge is where a command writes, and that is in
//! `workit-native` (`shell_state.rs`).

use std::collections::{BTreeMap, BTreeSet};

use super::shell_words::{Segment, SegmentOptions, ShellDialect, segments_of};
use super::shell_wrappers::{lookup_wrapper, parse_assignment};

/// Why a command is left to the TypeScript judge.
pub type Doubt = &'static str;

/// Past this many commands or written files a script is not judged in time.
const MAX_SEGMENTS: usize = 1024;
const MAX_WRITES: usize = 256;
/// The words of a loop, and the lines one line with loop names stands for.
const MAX_LINES: usize = 16;
/// The longest text a known name stands for.
const MAX_VALUE: usize = 4096;

/// Programs that only read, whatever they are told: no option or operand makes them
/// write a file or run something.
const READS: &str = " cat head tail wc ls echo cut tr grep egrep fgrep pwd stat du df basename \
dirname readlink realpath test [ [[ sleep seq true false : exit break continue wait type which \
cmp diff comm paste nl tac fold rev od strings expr column jq ps pgrep free uptime nproc \
whoami id uname md5sum sha1sum sha256sum cksum printenv ";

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
    /// Its operands create something unless it is told to list.
    Lists,
    /// `+format` alone: any other operand sets the clock.
    Formats,
    /// `a:b` would write a branch, and an address may name a program.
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
    known("git stash show", LOG, Does::Reads),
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
        "git describe",
        "- tags always abbrev long dirty match exact-match all contains first-parent",
        Does::Reads,
    ),
    known(
        "git show-ref",
        "sdq heads tags hash verify head quiet",
        Does::Reads,
    ),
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
    known("file", "biLh brief mime-type mime", Does::Reads),
    known("tree", "adfihsL:I:P: noreport dirsfirst", Does::Reads),
    known("ss", "tulnpaHx4", Does::Reads),
    known(
        "rg",
        "#nilcowvFSsuUNHIhg:t:T:A:B:C:e:m: files hidden no-ignore glob: type: count only-matching \
         no-heading line-number no-line-number ignore-case files-with-matches fixed-strings \
         multiline context: color: max-count: no-messages sort:",
        Does::Reads,
    ),
    known("mkdir", "pv parents", Does::Writes),
    known("touch", "camd:r:t: date: reference:", Does::Writes),
    known("rm", "rRfvd recursive force", Does::Writes),
    known("rmdir", "pv", Does::Writes),
    known("tee", "a append", Does::Writes),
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
const SET: &str = " -e -u -x -o pipefail -eu -eo -uo -euo -ex -eux -euxo +e +u +x ";

/// Names a script may set: no program and no shell reads one of them. A name of one or
/// two characters is known to be one too.
const NAMES: &str = " LC_ALL LANG TZ NO_COLOR COLUMNS OUT SRC BASE IDX REF LOG sha pid base kind run \
tmp tree tag name file dir line msg rest repo branch slug first ";

/// Words that open or go on with a compound command, and the ones that end it.
const OPENS: &[&str] = &["if", "while", "until", "{"];
const GOES_ON: &[&str] = &["then", "elif", "else", "do", "!", "time"];
const CLOSES: &[&str] = &["fi", "done", "}"];

/// A file a command writes, and the directory it stands in then.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Write {
    pub dir: Option<String>,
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
        removes: false,
    };
    let values = Values::from([("HOME".to_owned(), vec![setting.home.to_owned()])]);
    reader.script(command, Some(setting.cwd.to_owned()), values)?;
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
}

struct Reader<'a> {
    setting: &'a Setting<'a>,
    segments: usize,
    writes: Vec<Write>,
    /// A folder may be gone, so a `cd` may fail.
    removes: bool,
}

impl Reader<'_> {
    fn script(
        &mut self,
        text: &str,
        mut dir: Option<String>,
        mut values: Values,
    ) -> Result<(), Doubt> {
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
            if !segment.stdin.is_empty() && opens_heredoc(text, segment) {
                return Err("doubt_heredoc");
            }
            for sub in &segment.subs {
                if !is_arithmetic(sub) {
                    self.script(sub, dir.clone(), values.clone())?;
                }
            }
            // `/dev/null` and the like are not files, but only a redirect says that.
            let device = |file: &str| matches!(file, "/dev/null" | "/dev/stdout" | "/dev/stderr");
            for (file, span) in segment.redirects.iter().zip(&segment.redirect_spans) {
                if device(file) {
                    continue;
                }
                let raw = text.get(span.0..span.1).unwrap_or("");
                let expands = raw.contains(['$', '`', '*', '?', '[']);
                let files = self.settle(file, raw, expands, &values);
                for file in files {
                    self.write(dir.as_ref(), &file)?;
                }
            }
            if self.is_heavy(&segment.words) {
                return Err("heavy");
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
                    self.settle(word, raw_of(at), segment.expands.contains(&at), &values)
                })
                .collect();
            let first = segment.words.get(at).map_or("", String::as_str);
            if first == "for" && raw_of(at) == first {
                let (name, turns) = loop_of(segment.words.get(at..).unwrap_or(&[]), &words)?;
                if let Some(turns) = turns.filter(|_| !set.assigned.contains(&name)) {
                    values.insert(name.clone(), turns);
                }
                around.push(Some(name));
                continue;
            }
            let certain = around.is_empty() && !segment.conditional;
            let exports = usize::from(first == "export");
            let line = segment.words.get(at + exports..).unwrap_or(&[]);
            let assigns = assignments(line, |word| raw_of(at + exports + word))?;
            if assigns == line.len() {
                for (word, at) in line.iter().zip(at + exports..) {
                    let name = parse_assignment(word).map_or("", |(name, _)| name);
                    if certain && set.once(name) {
                        let expands = segment.expands.contains(&at);
                        let value = self.value(word, raw_of(at), expands, &values);
                        values.extend(value.map(|value| (name.to_owned(), vec![value])));
                    }
                }
                continue;
            }
            if first == "cd" {
                dir = self.moved(dir, &words, certain, !around.is_empty())?;
                continue;
            }
            // After `export` a word that sets nothing is no known program either.
            for line in lines_of(words.get(assigns..).unwrap_or(&[]))? {
                self.run(&line, dir.as_ref())?;
            }
        }
        Ok(())
    }

    /// What `word` stands for: its text with every known name written out.
    fn settle(&self, word: &str, raw: &str, expands: bool, values: &Values) -> Vec<Word> {
        let closed = |text: String| Word { text, open: false };
        if let Some(rest) = raw.strip_prefix('~') {
            let settled = !expands && (rest.is_empty() || rest.starts_with('/'));
            let rest = word.get(1..).unwrap_or("");
            return vec![Word {
                text: format!("{}{rest}", self.setting.home),
                open: !settled,
            }];
        }
        if !expands || matches!(word, "[" | "[[") {
            return vec![closed(word.to_owned())];
        }
        let as_written = vec![Word {
            text: word.to_owned(),
            open: true,
        }];
        // Beside a quote a `$` may be meant as it is.
        if word.contains('$') && raw.contains(['\'', '\\']) {
            return as_written;
        }
        let Some(texts) = expanded(word, values) else {
            return as_written;
        };
        let open = |text: &str| text.contains(['$', '`', '*', '?', '[', '(']);
        texts
            .into_iter()
            .map(|text| Word {
                open: open(&text),
                text,
            })
            .collect()
    }

    /// The value the assignment `word` gives, when it is one plain text.
    fn value(&self, word: &str, raw: &str, expands: bool, values: &Values) -> Option<String> {
        let (_, value) = parse_assignment(word)?;
        let raw = raw.split_once('=')?.1;
        let [word] = self.settle(value, raw, expands, values).try_into().ok()?;
        is_plain(&word).then_some(word.text)
    }

    fn is_heavy(&self, words: &[String]) -> bool {
        self.setting.heavy.iter().any(|pattern| {
            pattern
                .split_whitespace()
                .next()
                .is_some_and(|first| first.contains('*') || words.iter().any(|word| word == first))
        })
    }

    fn moved(
        &self,
        dir: Option<String>,
        words: &[Vec<Word>],
        certain: bool,
        nested: bool,
    ) -> Result<Option<String>, Doubt> {
        // In a loop it moves the lines before it too.
        if nested {
            return Err("doubt_directory");
        }
        let target = match words {
            [_] => Some(self.setting.home),
            [_, target] => match target.as_slice() {
                [target] if !target.open && !target.text.starts_with('-') => Some(&*target.text),
                _ => None,
            },
            _ => None,
        };
        Ok(dir
            .filter(|_| certain && !self.removes)
            .and_then(|dir| (self.setting.enter)(&dir, target?)))
    }

    fn write(&mut self, dir: Option<&String>, file: &Word) -> Result<(), Doubt> {
        if file.open || !is_path(&file.text) {
            return Err("doubt_target");
        }
        if dir.is_none() && !file.text.starts_with('/') {
            return Err("doubt_directory");
        }
        if self.writes.len() >= MAX_WRITES {
            return Err("doubt_long");
        }
        self.writes.push(Write {
            dir: dir.cloned(),
            file: file.text.clone(),
        });
        Ok(())
    }

    /// One program with its words, past the wrappers that only bound it.
    fn run(&mut self, line: &[Word], dir: Option<&String>) -> Result<(), Doubt> {
        let mut line = line;
        while let Some(wrapper) = line
            .first()
            .filter(|word| matches!(&*word.text, "nice" | "timeout"))
            .and_then(|word| lookup_wrapper(&word.text))
        {
            let mut at = 1;
            while let Some(option) = line.get(at).filter(|word| word.text.starts_with('-')) {
                if !wrapper.values.contains(&&*option.text) {
                    return Err("doubt_option");
                }
                at += 2;
            }
            at += wrapper.operands;
            let skipped = line.get(1..at).ok_or("doubt_program")?;
            if skipped.iter().any(|word| word.open) {
                return Err("doubt_expansion");
            }
            line = line.get(at..).unwrap_or(&[]);
        }
        let Some((program, args)) = line.split_first() else {
            return Ok(());
        };
        if program.open {
            return Err("doubt_program");
        }
        match &*program.text {
            "sed" => {
                for file in sed_writes(args)? {
                    self.write(dir, file)?;
                }
                return Ok(());
            }
            "awk" => return awk(args),
            "find" => return find(args),
            // `-v` would set a name.
            "printf" => {
                return match args.first() {
                    Some(first) if !first.open && !first.text.starts_with('-') => Ok(()),
                    _ => Err("doubt_option"),
                };
            }
            "command" if args.first().is_some_and(|word| word.text == "-v") => return Ok(()),
            // It sets names, which `names_set` took for unknown.
            "read" => {
                let names = operands_of(args, "rst:n:d:p:")?;
                return if names.iter().all(|name| is_harmless(&name.text)) {
                    Ok(())
                } else {
                    Err("doubt_environment")
                };
            }
            "set" => {
                let plain = |word: &Word| !word.open && listed(SET, &word.text);
                return if !args.is_empty() && args.iter().all(plain) {
                    Ok(())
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
        self.does(known, args, &operands, dir)
    }

    fn does(
        &mut self,
        known: &Known,
        args: &[Word],
        operands: &[&Word],
        dir: Option<&String>,
    ) -> Result<(), Doubt> {
        let allowed = match known.does {
            Does::Reads => true,
            Does::ReadsAtMost(most) => operands.len() <= most,
            Does::Lists => {
                operands.is_empty()
                    || args
                        .iter()
                        .any(|word| matches!(&*word.text, "-l" | "--list"))
            }
            Does::Formats => operands.iter().all(|word| word.text.starts_with('+')),
            Does::Fetches => operands.iter().all(|word| !word.text.contains(':')),
            Does::Writes => {
                self.removes |= known.name.starts_with("rm");
                for file in operands {
                    self.write(dir, file)?;
                }
                true
            }
            Does::Copies => {
                let Some((into, from)) = operands.split_last() else {
                    return Ok(());
                };
                self.write(dir, into)?;
                for file in from {
                    let name = file.text.rsplit('/').next().unwrap_or("");
                    let text = format!("{}/{name}", into.text);
                    self.write(dir, &Word { text, open: false })?;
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

/// Whether a script may set `name`, and nothing else reads it.
fn is_harmless(name: &str) -> bool {
    let word = !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    word && (name.len() <= 2 || listed(NAMES, name))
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
            } else if word == "read" {
                for name in words.by_ref() {
                    set.add(name);
                    set.add(name);
                }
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
        if !raw_of(count).starts_with(name) {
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
    let plain = turns.len() <= MAX_LINES && turns.iter().all(|word| is_plain(word));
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
fn is_plain(word: &Word) -> bool {
    !word.open && word.text.len() <= MAX_VALUE && is_path(&word.text) && !word.text.contains(' ')
}

/// A path with nothing in it that a shell may read otherwise.
fn is_path(text: &str) -> bool {
    !text.is_empty()
        && !text.starts_with(['=', '-'])
        && text
            .chars()
            .all(|c| c.is_alphanumeric() || "_./:@%+,=- ~".contains(c))
}

/// Every text of `word` with its `$NAME` and `${NAME}` written out; one that is not known stays.
fn expanded(word: &str, values: &Values) -> Option<Vec<String>> {
    let mut texts = vec![String::new()];
    let mut rest = word;
    while let Some(at) = rest.find('$') {
        let (before, tail) = rest.split_at(at);
        let after = tail.get(1..)?;
        let inner = after.strip_prefix('{').unwrap_or(after);
        let len = inner
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
            .count();
        let (name, mut end) = inner.split_at(len);
        if inner.len() != after.len() {
            end = end.strip_prefix('}')?;
        }
        let known = values.get(name)?;
        if texts.len() * known.len() > MAX_LINES {
            return None;
        }
        texts = texts
            .iter()
            .flat_map(|text| {
                known
                    .iter()
                    .map(move |value| format!("{text}{before}{value}"))
            })
            .collect();
        rest = end;
    }
    for text in &mut texts {
        text.push_str(rest);
    }
    Some(texts)
}

/// Whether the inside of `$(…)` is a sum: `$((…))` that sets no name.
fn is_arithmetic(sub: &str) -> bool {
    sub.starts_with('(')
        && sub.ends_with(')')
        && !sub.contains("++")
        && !sub.contains("--")
        && sub
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_ +-*/%()$".contains(c))
}

/// Whether a text given on standard input may hold a command: the shell reads it unless
/// its end word is quoted.
fn opens_heredoc(text: &str, segment: &Segment) -> bool {
    let reads = text.split("<<").skip(1).any(|after| {
        !after
            .trim_start_matches(['-', ' ', '\t'])
            .starts_with(['\'', '"'])
    });
    reads
        && segment
            .stdin
            .iter()
            .any(|body| body.contains(['$', '`', '\\']))
}

/// The words after `name` (`git stash list`), when `line` begins with it.
fn past_name<'a>(line: &'a [Word], name: &str) -> Option<&'a [Word]> {
    let mut at = 0;
    for part in name.split(' ') {
        let word = line.get(at)?;
        if word.open || word.text != part {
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
        at += match &*word.text {
            "-C" if line.get(at + 1).is_some_and(|dir| !dir.open) => 2,
            "--no-pager" => 1,
            _ => break,
        };
    }
    let (git, rest) = line.split_at_checked(at).ok_or("doubt_option")?;
    Ok(git.iter().take(1).chain(rest).cloned().collect())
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
                .is_none_or(|value| value.open || value.text.starts_with('-'))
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

/// awk writes and runs only by `>`, `|`, `system` and what `@` loads.
fn awk(args: &[Word]) -> Result<(), Doubt> {
    let operands = operands_of(args, "F:v:")?;
    let program = operands.first().ok_or("doubt_option")?;
    let acts = ["system", ">", "|", "@", "getline"]
        .iter()
        .any(|part| program.text.contains(part));
    if acts { Err("doubt_script") } else { Ok(()) }
}

/// The files `sed` edits, when its scripts only print, delete and substitute.
fn sed_writes(args: &[Word]) -> Result<Vec<&Word>, Doubt> {
    let mut words = args.iter();
    let (mut in_place, mut scripts, mut files) = (false, Vec::new(), Vec::new());
    while let Some(word) = words.next() {
        match &*word.text {
            "-i" => in_place = true,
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
    if files.iter().any(|file| file.open) {
        return Err("doubt_expansion");
    }
    if !scripts.iter().all(|script| only_edits(script)) {
        return Err("doubt_script");
    }
    Ok(if in_place { files } else { Vec::new() })
}

/// Whether a sed script has no command but `p`, `d`, `q`, `=` and `s`, and none of its
/// flags write (`w`) or run (`e`).
fn only_edits(script: &Word) -> bool {
    let mut text = script.text.clone();
    if script.open {
        // A sum is a number; any other text of the shell's may be a command.
        while let Some((before, after)) = text.split_once("$((") {
            let Some((_, after)) = after.split_once("))") else {
                return false;
            };
            text = format!("{before}1{after}");
        }
        if text.contains(['$', '`']) {
            return false;
        }
    }
    let mut chars = text.chars().peekable();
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
                if chars
                    .peek()
                    .is_some_and(|c| !matches!(c, ';' | '\n' | ' ' | '}'))
                {
                    return false;
                }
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
