//! Pure POSIX and PowerShell shell tokenizer shared by hook judges (#1254).
//!
//! Mirrors `packages/workit-core/src/hooks/shell-words.ts` with zero I/O and
//! zero external dependencies: quoted words, operators, redirects, heredoc
//! bodies, comments, brace expansion, substitutions and `( ... )` groups,
//! bounded by nesting depth (`MAX_NESTING`) and a scanning step budget.

use std::collections::{HashMap, HashSet, VecDeque};

use crate::hook::prefilter::is_js_whitespace;

/// Substitutions and quotes nest at most this deep.
pub const MAX_NESTING: usize = 64;

/// Base scanning-step budget before `STEPS_PER_CHAR * command.len()`.
pub const STEP_BASE: usize = 1_000_000;

/// Additional scanning steps allowed per UTF-16 code unit of input.
pub const STEPS_PER_CHAR: usize = 16;

const OPEN: char = '\u{E000}';
const COMMA: char = '\u{E001}';
const CLOSE: char = '\u{E002}';

const BRACE_LIMIT: usize = 64;
const BRACE_PENDING: usize = 512;
const BRACE_DEPTH: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellDialect {
    Posix,
    PowerShell,
}

impl ShellDialect {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Posix => "posix",
            Self::PowerShell => "powershell",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupKind {
    Open,
    Close,
}

impl GroupKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Close => "close",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SegmentOptions {
    pub spans: bool,
    pub budget: Option<usize>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Segment {
    pub words: Vec<String>,
    pub redirects: Vec<String>,
    pub group: Option<GroupKind>,
    pub pipe: bool,
    pub conditional: bool,
    pub stdin: Vec<String>,
    pub inputs: Vec<String>,
    pub expands: Vec<usize>,
    pub subs: Vec<String>,
    pub unanalyzable: Option<String>,
    pub spans: Vec<(usize, usize)>,
    pub redirect_spans: Vec<(usize, usize)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AnalysisError(String);

impl AnalysisError {
    fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

struct State {
    steps: usize,
    step_limit: usize,
    ends: HashMap<usize, Option<usize>>,
    offset: usize,
}

impl State {
    fn new(step_limit: usize) -> Self {
        Self {
            steps: 0,
            step_limit,
            ends: HashMap::new(),
            offset: 0,
        }
    }

    fn step(&mut self) -> Result<(), AnalysisError> {
        self.steps = self.steps.saturating_add(1);
        if self.steps > self.step_limit {
            return Err(AnalysisError::new(
                "the command takes too much work to read",
            ));
        }
        Ok(())
    }

    fn remembered<F>(
        &mut self,
        command: &str,
        start: usize,
        find: F,
    ) -> Result<Option<usize>, AnalysisError>
    where
        F: FnOnce(&mut Self) -> Result<Option<usize>, AnalysisError>,
    {
        let key = self.offset + start;
        if let Some(known) = self.ends.get(&key).copied() {
            return Ok(known.map(|end| end.saturating_sub(self.offset).min(command.len())));
        }
        let end = find(self)?;
        self.ends.insert(key, end.map(|e| self.offset + e));
        Ok(end)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pending {
    Redirect,
    Input,
    Heredoc,
    Herestring,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HeredocOwner {
    Current,
    Pushed(usize),
    Detached(usize),
}

struct PendingHeredoc {
    delimiter: String,
    owner: HeredocOwner,
    expands: bool,
}

#[must_use]
pub fn segments_of(command: &str, dialect: ShellDialect, options: SegmentOptions) -> Vec<Segment> {
    let utf16_len = command.encode_utf16().count();
    let step_limit = options
        .budget
        .unwrap_or_else(|| STEP_BASE.saturating_add(STEPS_PER_CHAR.saturating_mul(utf16_len)));
    let mut state = State::new(step_limit);
    match tokenize(command, dialect, options.spans, 0, &mut state) {
        Ok(segments) => segments,
        Err(AnalysisError(why)) => vec![Segment {
            unanalyzable: Some(why),
            ..Segment::default()
        }],
    }
}

fn char_at(text: &str, index: usize) -> Option<(char, usize)> {
    let ch = text.get(index..)?.chars().next()?;
    Some((ch, index + ch.len_utf8()))
}

fn byte_at(text: &str, index: usize) -> Option<u8> {
    text.as_bytes().get(index).copied()
}

fn has_markers(word: &str) -> bool {
    word.chars().any(|c| matches!(c, OPEN | COMMA | CLOSE))
}

fn literal(word: &str) -> String {
    let mut out = String::with_capacity(word.len());
    for ch in word.chars() {
        match ch {
            OPEN => out.push('{'),
            COMMA => out.push(','),
            CLOSE => out.push('}'),
            other => out.push(other),
        }
    }
    out
}

fn brace_group(word: &str) -> Option<(usize, usize, Vec<usize>)> {
    let mut start = 0;
    while let Some((ch, next)) = char_at(word, start) {
        if ch != OPEN {
            start = next;
            continue;
        }
        let mut depth = 0usize;
        let mut end = start;
        let mut commas = Vec::new();
        while let Some((inner, inner_next)) = char_at(word, end) {
            if inner == OPEN {
                depth += 1;
            } else if inner == CLOSE {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    break;
                }
            } else if inner == COMMA && depth == 1 {
                commas.push(end);
            }
            end = inner_next;
        }
        if end < word.len() && !commas.is_empty() {
            return Some((start, end, commas));
        }
        start = next;
    }
    None
}

fn expand_braces(word: &str) -> Vec<String> {
    let mut depth = 0usize;
    for ch in word.chars() {
        if ch == OPEN {
            depth += 1;
            if depth > BRACE_DEPTH {
                return vec![literal(word)];
            }
        } else if ch == CLOSE && depth > 0 {
            depth -= 1;
        }
    }
    let mut done = Vec::new();
    let mut done_set = HashSet::new();
    let mut queue = vec![word.to_owned()];
    let mut queued = HashSet::new();
    queued.insert(word.to_owned());
    let mut at = 0usize;
    while let Some(current) = queue.get(at).cloned() {
        at += 1;
        let Some((start, end, commas)) = brace_group(&current) else {
            let text = literal(&current);
            if !text.is_empty() && done_set.insert(text.clone()) {
                done.push(text);
            }
            if done.len() > BRACE_LIMIT {
                return vec![literal(word)];
            }
            continue;
        };
        let pre = current.get(..start).unwrap_or("");
        let post = current.get(end + CLOSE.len_utf8()..).unwrap_or("");
        let mut from = start + OPEN.len_utf8();
        for sep in commas.into_iter().chain(std::iter::once(end)) {
            let part = current.get(from..sep).unwrap_or("");
            let mut next_word = String::with_capacity(pre.len() + part.len() + post.len());
            next_word.push_str(pre);
            next_word.push_str(part);
            next_word.push_str(post);
            from = sep + COMMA.len_utf8();
            if queued.insert(next_word.clone()) {
                queue.push(next_word);
            }
        }
        if queue.len().saturating_sub(at - 1) > BRACE_PENDING {
            return vec![literal(word)];
        }
    }
    done
}

fn closing_quote(
    command: &str,
    start: usize,
    dialect: ShellDialect,
    nesting: usize,
    state: &mut State,
) -> Result<Option<usize>, AnalysisError> {
    let Some(quote) = byte_at(command, start) else {
        return Ok(None);
    };
    if dialect == ShellDialect::PowerShell && quote == b'"' {
        return powershell_string_end(command, start, nesting, state);
    }
    let mut index = start + 1;
    while let Some((ch, next)) = char_at(command, index) {
        state.step()?;
        if quote == b'\'' {
            if ch != '\'' {
                index = next;
                continue;
            }
            if dialect == ShellDialect::PowerShell && byte_at(command, next) == Some(b'\'') {
                index = next + 1;
                continue;
            }
            return Ok(Some(index));
        }
        if (dialect == ShellDialect::Posix && ch == '\\')
            || (dialect == ShellDialect::PowerShell && ch == '`')
        {
            index = char_at(command, next).map_or(command.len(), |(_, after)| after);
            continue;
        }
        if dialect == ShellDialect::Posix && ch == '$' && byte_at(command, next) == Some(b'(') {
            let end = substitution_end(command, next, nesting + 1, state)?;
            index = (end + 1).min(command.len());
            continue;
        }
        if dialect == ShellDialect::Posix && ch == '`' {
            let end = backtick_end(command, index, state)?;
            index = (end + 1).min(command.len());
            continue;
        }
        if ch == '"' {
            return Ok(Some(index));
        }
        index = next;
    }
    Ok(None)
}

fn backtick_end(command: &str, start: usize, state: &mut State) -> Result<usize, AnalysisError> {
    let mut index = start + 1;
    while let Some((ch, next)) = char_at(command, index) {
        state.step()?;
        if ch == '\\' {
            index = char_at(command, next).map_or(command.len(), |(_, after)| after);
        } else if ch == '`' {
            return Ok(index);
        } else {
            index = next;
        }
    }
    Ok(command.len())
}

fn is_heredoc_delim_break(ch: char) -> bool {
    is_js_whitespace(ch) || matches!(ch, ';' | '&' | '|' | '<' | '>' | '(' | ')')
}

fn heredoc_delimiter(command: &str, start: usize) -> (String, usize) {
    let mut index = start;
    if byte_at(command, index) == Some(b'-') {
        index += 1;
    }
    while matches!(byte_at(command, index), Some(b' ' | b'\t')) {
        index += 1;
    }
    let mut delimiter = String::new();
    while let Some((ch, next)) = char_at(command, index) {
        if is_heredoc_delim_break(ch) {
            break;
        }
        if ch == '\'' || ch == '"' {
            let Some(rel) = command.get(next..).and_then(|s| s.find(ch)) else {
                break;
            };
            let end = next + rel;
            delimiter.push_str(command.get(next..end).unwrap_or(""));
            index = end + 1;
        } else if ch == '\\' {
            if let Some((escaped, after)) = char_at(command, next) {
                delimiter.push(escaped);
                index = after;
            } else {
                index = next;
            }
        } else {
            delimiter.push(ch);
            index = next;
        }
    }
    (delimiter, index)
}

fn skip_heredocs(
    command: &str,
    newline: usize,
    delimiters: &mut VecDeque<String>,
    state: &mut State,
) -> Result<usize, AnalysisError> {
    let mut index = newline;
    while let Some(delimiter) = delimiters.pop_front() {
        loop {
            state.step()?;
            let rest = command.get(index + 1..).unwrap_or("");
            let line_end = rest.find('\n').map(|rel| index + 1 + rel);
            let line = match line_end {
                Some(end) => command.get(index + 1..end).unwrap_or(""),
                None => rest,
            };
            index = line_end.unwrap_or(command.len());
            if line.trim_matches(is_js_whitespace) == delimiter || line_end.is_none() {
                break;
            }
        }
    }
    Ok(index)
}

fn substitution_end(
    command: &str,
    start: usize,
    nesting: usize,
    state: &mut State,
) -> Result<usize, AnalysisError> {
    if nesting > MAX_NESTING {
        return Err(AnalysisError::new("substitutions nest too deep"));
    }
    let mut depth = 0usize;
    let mut word_start = true;
    let mut heredocs: VecDeque<String> = VecDeque::new();
    let mut index = start;
    while let Some((ch, next)) = char_at(command, index) {
        state.step()?;
        let at_word_start = word_start;
        word_start = is_js_whitespace(ch) || matches!(ch, ';' | '&' | '|' | '(' | ')');
        if ch == '\\' {
            index = char_at(command, next).map_or(command.len(), |(_, after)| after);
        } else if ch == '\n' && !heredocs.is_empty() {
            let end = skip_heredocs(command, index, &mut heredocs, state)?;
            index = (end + 1).min(command.len());
            word_start = true;
        } else if ch == '\'' || ch == '"' {
            let Some(end) = closing_quote(command, index, ShellDialect::Posix, nesting, state)?
            else {
                return Ok(command.len());
            };
            index = end + 1;
        } else if ch == '`' {
            let end = backtick_end(command, index, state)?;
            index = (end + 1).min(command.len());
        } else if ch == '#' && at_word_start {
            index = command
                .get(index..)
                .and_then(|s| s.find('\n'))
                .map_or(command.len(), |rel| index + rel);
        } else if ch == '<'
            && byte_at(command, next) == Some(b'<')
            && byte_at(command, next + 1) != Some(b'<')
        {
            let (delimiter, after) = heredoc_delimiter(command, next + 1);
            if !delimiter.is_empty() {
                heredocs.push_back(delimiter);
            }
            index = after;
        } else if ch == '<' && byte_at(command, next) == Some(b'<') {
            index = (next + 2).min(command.len());
        } else if ch == '$' && byte_at(command, next) == Some(b'(') {
            let end = substitution_end(command, next, nesting + 1, state)?;
            index = (end + 1).min(command.len());
        } else if ch == '(' {
            depth += 1;
            index = next;
        } else if ch == ')' {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return Ok(index);
            }
            index = next;
        } else {
            index = next;
        }
    }
    Ok(command.len())
}

/// Where the `(` that `text` begins with is closed, as the tokenizer sees it.
#[must_use]
pub fn substitution_close(text: &str) -> Option<usize> {
    let end = substitution_end(text, 0, 0, &mut State::new(STEP_BASE)).ok()?;
    (end < text.len()).then_some(end)
}

fn powershell_sub_end(
    command: &str,
    start: usize,
    nesting: usize,
    state: &mut State,
) -> Result<usize, AnalysisError> {
    let found = state.remembered(command, start, |st| {
        scan_subexpression(command, start, nesting, st).map(Some)
    })?;
    Ok(found.unwrap_or(command.len()))
}

fn scan_subexpression(
    command: &str,
    start: usize,
    nesting: usize,
    state: &mut State,
) -> Result<usize, AnalysisError> {
    if nesting > MAX_NESTING {
        return Err(AnalysisError::new("substitutions nest too deep"));
    }
    let mut depth = 0usize;
    let mut index = start;
    while let Some((ch, next)) = char_at(command, index) {
        state.step()?;
        if ch == '`' {
            index = char_at(command, next).map_or(command.len(), |(_, after)| after);
        } else if ch == '\'' || ch == '"' {
            let end = if let Some(here) = here_string(command, index, nesting, state)? {
                Some(here.end)
            } else {
                closing_quote(command, index, ShellDialect::PowerShell, nesting, state)?
            };
            let Some(end) = end else {
                return Ok(command.len());
            };
            index = end + 1;
        } else if ch == '(' {
            depth += 1;
            index = next;
        } else if ch == ')' {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return Ok(index);
            }
            index = next;
        } else {
            index = next;
        }
    }
    Ok(command.len())
}

fn powershell_string_end(
    command: &str,
    start: usize,
    nesting: usize,
    state: &mut State,
) -> Result<Option<usize>, AnalysisError> {
    state.remembered(command, start, |st| {
        scan_string(command, start, nesting, st)
    })
}

fn scan_string(
    command: &str,
    start: usize,
    nesting: usize,
    state: &mut State,
) -> Result<Option<usize>, AnalysisError> {
    let mut index = start + 1;
    while let Some((ch, next)) = char_at(command, index) {
        state.step()?;
        if ch == '`' {
            index = char_at(command, next).map_or(command.len(), |(_, after)| after);
        } else if ch == '$' && byte_at(command, next) == Some(b'(') {
            let end = powershell_sub_end(command, next, nesting + 1, state)?;
            index = (end + 1).min(command.len());
        } else if ch == '"' {
            return Ok(Some(index));
        } else {
            index = next;
        }
    }
    Ok(None)
}

struct HereString {
    from: usize,
    to: usize,
    end: usize,
}

fn here_string(
    command: &str,
    quote: usize,
    nesting: usize,
    state: &mut State,
) -> Result<Option<HereString>, AnalysisError> {
    if quote == 0 || byte_at(command, quote - 1) != Some(b'@') {
        return Ok(None);
    }
    if quote >= 2
        && let Some(prev_char) = command.get(..quote - 1).and_then(|s| s.chars().next_back())
        && !is_js_whitespace(prev_char)
        && prev_char != '('
    {
        return Ok(None);
    }
    let quote_byte = byte_at(command, quote).unwrap_or(b'\'');
    let mut scan = quote + 1;
    while matches!(byte_at(command, scan), Some(b' ' | b'\t')) {
        scan += 1;
    }
    if byte_at(command, scan) == Some(b'\r') {
        scan += 1;
    }
    if byte_at(command, scan) != Some(b'\n') {
        return Ok(None);
    }
    let newline = scan;
    let footer = if quote_byte == b'"' { "\n\"@" } else { "\n'@" };
    let Some(rel) = command.get(newline..).and_then(|s| s.find(footer)) else {
        return Err(AnalysisError::new("an unterminated here-string"));
    };
    let plain = newline + rel;
    if quote_byte == b'"' {
        let mut index = newline;
        while let Some((ch, next)) = char_at(command, index) {
            state.step()?;
            if ch == '\n' && command.get(index..).is_some_and(|s| s.starts_with(footer)) {
                break;
            }
            if ch == '`' {
                index = char_at(command, next).map_or(command.len(), |(_, after)| after);
            } else if ch == '$' && byte_at(command, next) == Some(b'(') {
                let end = powershell_sub_end(command, next, nesting + 1, state)?;
                index = (end + 1).min(command.len());
            } else {
                index = next;
            }
        }
        if index != plain {
            return Err(AnalysisError::new("a here-string whose end is unclear"));
        }
    }
    let from = newline + 1;
    Ok(Some(HereString {
        from,
        to: plain.max(from),
        end: plain + 2,
    }))
}

fn is_js_line_terminator(ch: char) -> bool {
    matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

fn unquote(body: &str, quote: char, dialect: ShellDialect) -> String {
    if quote == '\'' {
        return if dialect == ShellDialect::PowerShell {
            body.replace("''", "'")
        } else {
            body.to_owned()
        };
    }
    let mut out = String::with_capacity(body.len());
    let mut index = 0;
    while let Some((ch, next)) = char_at(body, index) {
        if dialect == ShellDialect::Posix {
            if ch == '\\'
                && let Some((escaped, after)) = char_at(body, next)
            {
                if escaped == '\n' {
                    index = after;
                    continue;
                }
                if matches!(escaped, '"' | '\\' | '$' | '`') {
                    out.push(escaped);
                    index = after;
                    continue;
                }
            }
            out.push(ch);
            index = next;
        } else if ch == '`' {
            if let Some((escaped, after)) = char_at(body, next) {
                if is_js_line_terminator(escaped) {
                    out.push('`');
                    out.push(escaped);
                } else {
                    out.push(escaped);
                }
                index = after;
            } else {
                out.push(ch);
                index = next;
            }
        } else {
            out.push(ch);
            index = next;
        }
    }
    out
}

fn ansi_c(
    command: &str,
    start: usize,
    state: &mut State,
) -> Result<(String, usize), AnalysisError> {
    let mut text = String::new();
    let mut index = start + 1;
    while let Some((ch, next)) = char_at(command, index) {
        if ch == '\'' {
            return Ok((text, index));
        }
        state.step()?;
        if ch != '\\' || next >= command.len() {
            text.push(ch);
            index = next;
            continue;
        }
        let rest = command.get(next..).unwrap_or("");
        if let Some(after_x) = rest.strip_prefix('x') {
            let hex_len = after_x
                .bytes()
                .take(2)
                .take_while(u8::is_ascii_hexdigit)
                .count();
            if hex_len > 0 {
                let digits = after_x.get(..hex_len).unwrap_or("");
                if let Ok(code) = u32::from_str_radix(digits, 16)
                    && let Some(decoded) = char::from_u32(code)
                {
                    text.push(decoded);
                }
                index = next + 1 + hex_len;
                continue;
            }
        }
        let oct_len = rest
            .bytes()
            .take(3)
            .take_while(|b| matches!(b, b'0'..=b'7'))
            .count();
        if oct_len > 0 {
            let digits = rest.get(..oct_len).unwrap_or("");
            if let Ok(code) = u32::from_str_radix(digits, 8)
                && let Some(decoded) = char::from_u32(code)
            {
                text.push(decoded);
            }
            index = next + oct_len;
            continue;
        }
        if let Some((esc, after)) = char_at(command, next) {
            let decoded = match esc {
                'n' => '\n',
                't' => '\t',
                'r' => '\r',
                'a' => '\x07',
                'b' => '\x08',
                'e' | 'E' => '\x1b',
                'f' => '\x0c',
                'v' => '\x0b',
                other => other,
            };
            text.push(decoded);
            index = after;
        } else {
            index = next;
        }
    }
    Err(AnalysisError::new("an unterminated $' quote"))
}

fn strip_backslash_any(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while let Some((ch, next)) = char_at(text, index) {
        if ch == '\\'
            && let Some((escaped, after)) = char_at(text, next)
            && !is_js_line_terminator(escaped)
        {
            out.push(escaped);
            index = after;
            continue;
        }
        out.push(ch);
        index = next;
    }
    out
}

fn substitutions(body: &str, state: &mut State) -> Result<Vec<String>, AnalysisError> {
    let mut found = Vec::new();
    let mut index = 0;
    while let Some((ch, next)) = char_at(body, index) {
        state.step()?;
        if ch == '\\' {
            index = char_at(body, next).map_or(body.len(), |(_, after)| after);
        } else if ch == '`' {
            let end = backtick_end(body, index, state)?;
            let inner = body.get(next..end).unwrap_or("");
            found.push(strip_backslash_any(inner));
            index = (end + 1).min(body.len());
        } else if ch == '$' && byte_at(body, next) == Some(b'(') {
            let end = substitution_end(body, next, 0, state)?;
            found.push(body.get(next + 1..end).unwrap_or("").to_owned());
            index = (end + 1).min(body.len());
        } else {
            index = next;
        }
    }
    Ok(found)
}

fn is_plain_char(ch: char, posix: bool) -> bool {
    if is_js_whitespace(ch) {
        return false;
    }
    if posix {
        !matches!(
            ch,
            '\'' | '"'
                | '\\'
                | '`'
                | '$'
                | '('
                | ')'
                | '{'
                | '}'
                | ','
                | '<'
                | '>'
                | '|'
                | ';'
                | '&'
                | '#'
        )
    } else {
        !matches!(
            ch,
            '\'' | '"' | '`' | '(' | ')' | '{' | '}' | '<' | '>' | '|' | ';' | '&' | '#'
        )
    }
}

fn expands_in_quotes(body: &str, dialect: ShellDialect) -> bool {
    let escape = if dialect == ShellDialect::Posix {
        '\\'
    } else {
        '`'
    };
    let mut index = 0;
    while let Some((ch, next)) = char_at(body, index) {
        if ch == escape {
            index = char_at(body, next).map_or(body.len(), |(_, after)| after);
        } else if ch == '$' || (dialect == ShellDialect::Posix && ch == '`') {
            return true;
        } else {
            index = next;
        }
    }
    false
}

fn arithmetic_end(
    command: &str,
    start: usize,
    state: &mut State,
) -> Result<Option<usize>, AnalysisError> {
    let end = substitution_end(command, start, 0, state)?;
    if end > start + 2 && byte_at(command, end - 1) == Some(b')') {
        Ok(Some(end))
    } else {
        Ok(None)
    }
}

fn is_fd_dup_target(text: &str) -> bool {
    if text == "-" {
        return true;
    }
    let digits = text.strip_suffix('-').unwrap_or(text);
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

fn is_env_value_flag(word: &str) -> bool {
    if matches!(word, "--unset" | "--chdir" | "--split-string") {
        return true;
    }
    if let Some(rest) = word.strip_prefix('-')
        && !rest.is_empty()
        && !rest.contains('-')
        && let Some(last) = rest.as_bytes().last().copied()
    {
        return matches!(last, b'u' | b'C' | b'S');
    }
    false
}

/// Whether the word after `word` is still `env`'s, given `open`, the same for `word` itself, and
/// `before` it: after `env` and only its options and assignments. Told word by word, so many
/// assignments cost one look each.
fn env_goes_on(open: bool, word: &str, before: Option<&String>) -> bool {
    word.rsplit(['/', '\\']).next() == Some("env")
        || (open
            && (word.starts_with('-')
                || word.contains('=')
                || before.is_some_and(|before| is_env_value_flag(before))))
}

fn is_env_assignment_shape(word: &str) -> bool {
    let Some(first) = word.chars().next() else {
        return false;
    };
    first != '=' && first != '-' && word.contains('=')
}

fn sanitize_env_assignment(word: &str) -> String {
    let Some(eq) = word.find('=') else {
        return word.to_owned();
    };
    let name = word.get(..eq).unwrap_or("");
    let rest = word.get(eq..).unwrap_or("");
    let mut out = String::with_capacity(word.len());
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    out.push_str(rest);
    out
}

fn shifted(mut segments: Vec<Segment>, start: usize) -> Vec<Segment> {
    for segment in &mut segments {
        for (a, b) in &mut segment.spans {
            *a += start;
            *b += start;
        }
        for (a, b) in &mut segment.redirect_spans {
            *a += start;
            *b += start;
        }
    }
    segments
}

struct Tokenizer<'a> {
    command: &'a str,
    dialect: ShellDialect,
    spans: bool,
    nesting: usize,
    segments: Vec<Segment>,
    detached: Vec<Option<Segment>>,
    current: Segment,
    word: String,
    in_word: bool,
    /// Whether `word` holds an `OPEN`.
    braced: bool,
    /// Whether the next word is still `env`'s.
    env: bool,
    word_start: Option<usize>,
    cursor: usize,
    expanding: bool,
    after_operator: bool,
    pending: Option<Pending>,
    duplicate: bool,
    heredocs: VecDeque<PendingHeredoc>,
}

impl<'a> Tokenizer<'a> {
    fn new(command: &'a str, dialect: ShellDialect, spans: bool, nesting: usize) -> Self {
        Self {
            command,
            dialect,
            spans,
            nesting,
            segments: Vec::new(),
            detached: Vec::new(),
            current: Segment::default(),
            word: String::new(),
            in_word: false,
            braced: false,
            env: false,
            word_start: None,
            cursor: 0,
            expanding: false,
            after_operator: false,
            pending: None,
            duplicate: false,
            heredocs: VecDeque::new(),
        }
    }

    fn flush_word(&mut self) {
        if !self.in_word {
            return;
        }
        let posix = self.dialect == ShellDialect::Posix;
        let word = std::mem::take(&mut self.word);
        let text = if has_markers(&word) {
            literal(&word)
        } else {
            word.clone()
        };
        let span = (self.word_start.unwrap_or(self.cursor), self.cursor);
        match self.pending {
            Some(Pending::Redirect) => {
                if !self.duplicate || !is_fd_dup_target(&text) {
                    self.current.redirects.push(text);
                    if self.spans {
                        self.current.redirect_spans.push(span);
                    }
                }
            }
            Some(Pending::Heredoc) => {
                let raw = self.command.get(span.0..span.1).unwrap_or("");
                let expands = !raw.chars().any(|c| matches!(c, '\'' | '"' | '\\'));
                let delimiter = text.strip_prefix('-').unwrap_or(&text).to_owned();
                self.heredocs.push_back(PendingHeredoc {
                    delimiter,
                    owner: HeredocOwner::Current,
                    expands,
                });
            }
            Some(Pending::Herestring) => {
                self.current.stdin.push(text);
            }
            Some(Pending::Input) => {
                self.current.inputs.push(text);
            }
            None => {
                let at0 = self.current.words.len();
                let word = if is_env_assignment_shape(&word) && self.env {
                    sanitize_env_assignment(&word)
                } else {
                    word
                };
                let starts_at = word.starts_with('@');
                let expanded = if has_markers(&word) {
                    expand_braces(&word)
                } else {
                    vec![word]
                };
                for text in expanded {
                    self.env = env_goes_on(self.env, &text, self.current.words.last());
                    self.current.words.push(text);
                }
                let added = self.current.words.len() - at0;
                if self.spans {
                    self.current.spans.extend(std::iter::repeat_n(span, added));
                }
                if self.expanding || (!posix && starts_at) {
                    self.current.expands.extend(at0..self.current.words.len());
                }
            }
        }
        self.pending = None;
        self.duplicate = false;
        self.in_word = false;
        self.braced = false;
        self.word_start = None;
        self.expanding = false;
    }

    fn flush_segment(&mut self) {
        self.flush_word();
        self.env = false;
        let has_content = !self.current.words.is_empty()
            || !self.current.redirects.is_empty()
            || !self.current.stdin.is_empty()
            || !self.current.subs.is_empty();
        if has_content {
            if self.after_operator {
                self.current.conditional = true;
            }
            let idx = self.segments.len();
            self.segments.push(std::mem::take(&mut self.current));
            for hd in &mut self.heredocs {
                if hd.owner == HeredocOwner::Current {
                    hd.owner = HeredocOwner::Pushed(idx);
                }
            }
        } else if self
            .heredocs
            .iter()
            .any(|hd| hd.owner == HeredocOwner::Current)
        {
            let d_idx = self.detached.len();
            self.detached.push(Some(std::mem::take(&mut self.current)));
            for hd in &mut self.heredocs {
                if hd.owner == HeredocOwner::Current {
                    hd.owner = HeredocOwner::Detached(d_idx);
                }
            }
        } else {
            self.current = Segment::default();
        }
    }

    fn push_group(&mut self, kind: GroupKind) {
        self.flush_segment();
        self.pending = None;
        self.segments.push(Segment {
            group: Some(kind),
            ..Segment::default()
        });
    }

    fn push_substitution(&mut self, inner: String, text: String) {
        self.current.subs.push(inner);
        self.expanding = true;
        self.word.push_str(&text);
        self.in_word = true;
    }

    fn subexpressions(
        &mut self,
        from: usize,
        length: usize,
        state: &mut State,
    ) -> Result<(), AnalysisError> {
        let end_bound = from + length;
        let mut at = from;
        while at < end_bound
            && let Some((ch, next)) = char_at(self.command, at)
        {
            state.step()?;
            if ch == '`' {
                at = char_at(self.command, next).map_or(end_bound, |(_, after)| after);
            } else if ch == '$' && byte_at(self.command, next) == Some(b'(') {
                let close = powershell_sub_end(self.command, next, self.nesting + 1, state)?;
                let inner_start = next + 1;
                let inner_src = self.command.get(inner_start..close).unwrap_or("");
                state.offset += inner_start;
                let inner_res =
                    tokenize(inner_src, self.dialect, self.spans, self.nesting + 1, state);
                state.offset -= inner_start;
                let inner = inner_res?;
                self.segments.push(Segment {
                    group: Some(GroupKind::Open),
                    ..Segment::default()
                });
                self.segments.extend(shifted(inner, inner_start));
                self.segments.push(Segment {
                    group: Some(GroupKind::Close),
                    ..Segment::default()
                });
                at = (close + 1).min(end_bound);
            } else {
                at = next;
            }
        }
        Ok(())
    }

    fn consume_heredocs(
        &mut self,
        newline_index: usize,
        state: &mut State,
    ) -> Result<usize, AnalysisError> {
        let mut index = newline_index;
        while let Some(hd) = self.heredocs.pop_front() {
            let from = (index + 1).min(self.command.len());
            let mut line = from;
            let (end, closed) = loop {
                state.step()?;
                let rest = self.command.get(line..).unwrap_or("");
                let length = rest.find('\n');
                let end = length.map_or(self.command.len(), |length| line + length);
                let text = self.command.get(line..end).unwrap_or("");
                let closed = text.trim_matches(is_js_whitespace) == hd.delimiter;
                if closed || length.is_none() {
                    break (end, closed);
                }
                line = end + 1;
            };
            // Without its delimiter line the body runs to the end.
            let to = if closed {
                line.saturating_sub(1).max(from)
            } else {
                end
            };
            let body = self.command.get(from..to).unwrap_or("").to_owned();
            let runs = if hd.expands && (body.contains("$(") || body.contains('`')) {
                substitutions(&body, state)?
            } else {
                Vec::new()
            };
            match hd.owner {
                HeredocOwner::Pushed(seg_idx) => {
                    if let Some(seg) = self.segments.get_mut(seg_idx) {
                        seg.stdin.push(body);
                        seg.subs.extend(runs);
                    }
                }
                HeredocOwner::Detached(d_idx) => {
                    if let Some(slot) = self.detached.get_mut(d_idx)
                        && let Some(seg) = slot.as_mut()
                    {
                        seg.stdin.push(body);
                        if !runs.is_empty() {
                            seg.subs.extend(runs);
                            if let Some(moved) = slot.take() {
                                let new_idx = self.segments.len();
                                self.segments.push(moved);
                                for rem in &mut self.heredocs {
                                    if rem.owner == HeredocOwner::Detached(d_idx) {
                                        rem.owner = HeredocOwner::Pushed(new_idx);
                                    }
                                }
                            }
                        }
                    }
                }
                HeredocOwner::Current => {
                    self.current.stdin.push(body);
                    self.current.subs.extend(runs);
                }
            }
            index = end;
        }
        Ok(index)
    }

    fn run(mut self, state: &mut State) -> Result<Vec<Segment>, AnalysisError> {
        let posix = self.dialect == ShellDialect::Posix;
        let escape = if posix { '\\' } else { '`' };
        let mut index = 0usize;
        while index < self.command.len() {
            state.step()?;
            self.cursor = index;

            let mut run_end = index;
            while let Some((c, n)) = char_at(self.command, run_end) {
                if !is_plain_char(c, posix) {
                    break;
                }
                run_end = n;
            }
            if run_end > index {
                let run = self.command.get(index..run_end).unwrap_or("");
                if self.word_start.is_none() {
                    self.word_start = Some(index);
                }
                self.word.push_str(run);
                self.in_word = true;
                if run.contains(['*', '?', '[']) {
                    self.expanding = true;
                }
                index = run_end;
                continue;
            }

            let Some((ch, next_idx)) = char_at(self.command, index) else {
                break;
            };
            let next_byte = byte_at(self.command, next_idx);
            let next2_byte = byte_at(self.command, next_idx + 1);

            if ch == escape
                && (next_byte == Some(b'\n')
                    || (next_byte == Some(b'\r') && next2_byte == Some(b'\n')))
            {
                index = if next_byte == Some(b'\r') {
                    next_idx + 2
                } else {
                    next_idx + 1
                };
            } else if ch == '#' && !self.in_word {
                index = self
                    .command
                    .get(index..)
                    .and_then(|s| s.find('\n'))
                    .map_or(self.command.len(), |rel| index + rel);
            } else if !posix && ch == '<' && next_byte == Some(b'#') {
                index = self
                    .command
                    .get(next_idx + 1..)
                    .and_then(|s| s.find("#>"))
                    .map_or(self.command.len(), |rel| next_idx + 1 + rel + 2);
            } else if posix && ch == '$' && next_byte == Some(b'\'') {
                let (text, end) = ansi_c(self.command, next_idx, state)?;
                self.word.push_str(&text);
                self.in_word = true;
                index = end + 1;
            } else if posix && ch == '$' && next_byte == Some(b'"') {
                if self.word_start.is_none() {
                    self.word_start = Some(index);
                }
                index = next_idx;
                continue;
            } else if !posix
                && (ch == '\'' || ch == '"')
                && let Some(here) = here_string(self.command, index, self.nesting, state)?
            {
                let body = self.command.get(here.from..here.to).unwrap_or("");
                self.word.pop();
                if ch == '"' {
                    self.subexpressions(here.from, body.len(), state)?;
                    if expands_in_quotes(body, self.dialect) {
                        self.expanding = true;
                    }
                }
                if ch == '"' {
                    self.word.push_str(&unquote(body, ch, self.dialect));
                } else {
                    self.word.push_str(body);
                }
                self.in_word = true;
                index = (here.end + 1).min(self.command.len());
            } else if ch == '\'' || ch == '"' {
                let Some(end) =
                    closing_quote(self.command, index, self.dialect, self.nesting, state)?
                else {
                    return Err(AnalysisError::new(format!("an unterminated {ch} quote")));
                };
                let body = self.command.get(next_idx..end).unwrap_or("");
                if posix && ch == '"' && (body.contains("$(") || body.contains('`')) {
                    self.current.subs.extend(substitutions(body, state)?);
                }
                if !posix && ch == '"' {
                    self.subexpressions(next_idx, body.len(), state)?;
                }
                if ch == '"' && expands_in_quotes(body, self.dialect) {
                    self.expanding = true;
                }
                self.word.push_str(&unquote(body, ch, self.dialect));
                self.in_word = true;
                index = end + 1;
            } else if posix && ch == '`' {
                let end = backtick_end(self.command, index, state)?;
                let inner = self.command.get(next_idx..end).unwrap_or("");
                self.push_substitution(strip_backslash_any(inner), format!("`{inner}`"));
                index = (end + 1).min(self.command.len());
            } else if ch == escape && next_idx < self.command.len() {
                if let Some((escaped, after)) = char_at(self.command, next_idx) {
                    self.word.push(escaped);
                    self.in_word = true;
                    index = after;
                } else {
                    index = next_idx;
                }
            } else if ch == '\n' {
                self.flush_segment();
                self.after_operator = false;
                let end = self.consume_heredocs(index, state)?;
                index = (end + 1).min(self.command.len());
            } else if is_js_whitespace(ch) {
                self.flush_word();
                index = next_idx;
            } else if posix && ch == '(' && self.in_word && self.word.ends_with('$') {
                let end = substitution_end(self.command, index, 0, state)?;
                let inner = self.command.get(next_idx..end).unwrap_or("").to_owned();
                let text = format!("({inner})");
                self.push_substitution(inner, text);
                index = (end + 1).min(self.command.len());
            } else if posix
                && ch == '('
                && matches!(self.pending, Some(Pending::Input | Pending::Redirect))
            {
                let sign = if self.pending == Some(Pending::Input) {
                    "<"
                } else {
                    ">"
                };
                self.word_start = index.checked_sub(1);
                self.pending = None;
                let end = substitution_end(self.command, index, 0, state)?;
                let inner = self.command.get(next_idx..end).unwrap_or("").to_owned();
                let text = format!("{sign}({inner})");
                self.push_substitution(inner, text);
                index = (end + 1).min(self.command.len());
            } else if posix
                && ch == '('
                && next_byte == Some(b'(')
                && !self.in_word
                && let Some(end) = arithmetic_end(self.command, index, state)?
            {
                self.flush_segment();
                index = (end + 1).min(self.command.len());
            } else if ch == '(' || ch == ')' {
                if ch == '(' && self.in_word && self.word.ends_with('$') {
                    self.word.pop();
                    self.in_word = !self.word.is_empty();
                    if !self.in_word {
                        self.expanding = false;
                        self.word_start = None;
                    }
                }
                self.push_group(if ch == '(' {
                    GroupKind::Open
                } else {
                    GroupKind::Close
                });
                index = next_idx;
            } else if !posix && (ch == '{' || ch == '}') {
                if ch == '{' && self.in_word && self.word.ends_with('@') {
                    self.word.push('{');
                    index = next_idx;
                    continue;
                }
                self.flush_segment();
                index = next_idx;
            } else if matches!(ch, ';' | '&' | '|') {
                if ch == '&' && next_byte == Some(b'>') {
                    index = next_idx;
                    continue;
                }
                let prev_byte = index.checked_sub(1).and_then(|p| byte_at(self.command, p));
                if ch == '&' && next_byte != Some(b'&') && prev_byte != Some(b'&') {
                    self.flush_word();
                    if !self.current.words.is_empty() {
                        self.current.conditional = true;
                    }
                }
                let mut advance = next_idx;
                if ch == '|' && next_byte == Some(b'|') {
                    advance = next_idx + 1;
                } else if ch == '|' {
                    self.flush_word();
                    if !self.current.words.is_empty() {
                        self.current.pipe = true;
                        self.current.conditional = true;
                    } else if let Some(last) = self.segments.last_mut()
                        && last.group == Some(GroupKind::Close)
                    {
                        last.pipe = true;
                    }
                    if next_byte == Some(b'&') {
                        advance = next_idx + 1;
                    }
                }
                self.flush_segment();
                self.after_operator = ch == '&' || ch == '|';
                index = advance;
            } else if ch == '>' {
                if self.in_word
                    && self.word.len() == 1
                    && self.word.as_bytes().first().is_some_and(u8::is_ascii_digit)
                {
                    self.word.clear();
                    self.in_word = false;
                    self.word_start = None;
                } else {
                    self.flush_word();
                }
                let mut advance = next_idx;
                if byte_at(self.command, advance) == Some(b'>') {
                    advance += 1;
                }
                self.duplicate = byte_at(self.command, advance) == Some(b'&');
                if self.duplicate {
                    advance += 1;
                }
                // `>|`, zsh's `>&|`: the file is written over, nothing is piped.
                if posix && byte_at(self.command, advance) == Some(b'|') {
                    advance += 1;
                }
                self.pending = Some(Pending::Redirect);
                index = advance;
            } else if ch == '<' && posix {
                self.flush_word();
                if next_byte == Some(b'<') && next2_byte == Some(b'<') {
                    self.pending = Some(Pending::Herestring);
                    index = next_idx + 2;
                } else if next_byte == Some(b'<') {
                    self.pending = Some(Pending::Heredoc);
                    index = next_idx + 1;
                } else {
                    self.pending = Some(Pending::Input);
                    index = next_idx;
                }
            } else if posix && ch == '{' && !self.word.ends_with('$') {
                self.word.push(OPEN);
                self.braced = true;
                self.in_word = true;
                index = next_idx;
            } else if posix && ch == ',' && self.braced {
                self.word.push(COMMA);
                index = next_idx;
            } else if posix && ch == '}' && self.braced {
                self.word.push(CLOSE);
                index = next_idx;
            } else {
                if ch == '$' {
                    self.expanding = true;
                }
                self.word.push(ch);
                self.in_word = true;
                index = next_idx;
            }

            if self.in_word && self.word_start.is_none() {
                self.word_start = Some(self.cursor);
            }
        }
        self.cursor = self.command.len();
        self.flush_segment();
        Ok(self.segments)
    }
}

fn tokenize(
    command: &str,
    dialect: ShellDialect,
    spans: bool,
    nesting: usize,
    state: &mut State,
) -> Result<Vec<Segment>, AnalysisError> {
    if nesting > MAX_NESTING {
        return Err(AnalysisError::new("substitutions nest too deep"));
    }
    Tokenizer::new(command, dialect, spans, nesting).run(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn given_basic_posix_pipeline_and_redirects_when_tokenized_then_segments_match() {
        let segs = segments_of(
            "git status | grep modified > out.txt 2>&1",
            ShellDialect::Posix,
            SegmentOptions {
                spans: true,
                budget: None,
            },
        );
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].words, vec!["git", "status"]);
        assert!(segs[0].pipe);
        assert!(segs[0].conditional);
        assert_eq!(segs[1].words, vec!["grep", "modified"]);
        assert_eq!(segs[1].redirects, vec!["out.txt"]);
        assert_eq!(segs[1].spans, vec![(13, 17), (18, 26)]);
    }

    #[test]
    fn given_deeply_nested_substitutions_when_tokenized_then_it_returns_unanalyzable() {
        let mut cmd = String::new();
        for _ in 0..=MAX_NESTING + 2 {
            cmd.push_str("$(");
        }
        cmd.push_str("echo x");
        for _ in 0..=MAX_NESTING + 2 {
            cmd.push(')');
        }
        let segs = segments_of(&cmd, ShellDialect::Posix, SegmentOptions::default());
        assert_eq!(segs.len(), 1);
        assert_eq!(
            segs[0].unanalyzable.as_deref(),
            Some("substitutions nest too deep")
        );
    }

    #[test]
    fn given_tight_step_budget_when_tokenized_then_it_returns_budget_error() {
        let segs = segments_of(
            "echo a b c d e f g h i j",
            ShellDialect::Posix,
            SegmentOptions {
                spans: false,
                budget: Some(5),
            },
        );
        assert_eq!(segs.len(), 1);
        assert_eq!(
            segs[0].unanalyzable.as_deref(),
            Some("the command takes too much work to read")
        );
    }
}
