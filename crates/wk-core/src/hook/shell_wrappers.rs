//! Shared command-wrapper table and unwrapping logic (#1254).
//!
//! Mirrors `packages/workit-core/src/hooks/shell-wrappers.ts`: pure string
//! handling, zero I/O, zero external dependencies.

use std::collections::BTreeMap;

/// Nested scripts (`bash -c`, `eval`, `flock ... -c`) are followed this deep.
pub const MAX_SCRIPT_DEPTH: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Wrapper {
    pub values: &'static [&'static str],
    pub operands: usize,
}

const SUDO_VALUES: &[&str] = &[
    "-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-r", "-t", "-U", "--user", "--group",
    "--host", "--prompt", "--chdir",
];
const DOAS_VALUES: &[&str] = &["-u", "-C"];
const ENV_VALUES: &[&str] = &["-u", "-C", "--unset", "--chdir"];
const TIME_VALUES: &[&str] = &["-f", "-o", "--format", "--output"];
const EXEC_VALUES: &[&str] = &["-a"];
const NICE_VALUES: &[&str] = &["-n", "--adjustment"];
const IONICE_VALUES: &[&str] = &["-c", "-n", "-p", "--class", "--classdata"];
const STDBUF_VALUES: &[&str] = &["-i", "-o", "-e", "--input", "--output", "--error"];
const WSL_VALUES: &[&str] = &["-d", "-u", "--cd", "--distribution", "--user"];
const TIMEOUT_VALUES: &[&str] = &["-s", "-k", "--signal", "--kill-after"];
const FLOCK_VALUES: &[&str] = &["-w", "-E", "--timeout", "--conflict-exit-code"];
const CHRT_VALUES: &[&str] = &["-T", "-P", "-D"];
const WATCH_VALUES: &[&str] = &["-n", "-d", "--interval", "--differences", "-q", "--equexit"];
const NPX_VALUES: &[&str] = &["-p", "--package"];

#[must_use]
pub fn lookup_wrapper(name: &str) -> Option<Wrapper> {
    let w = match name {
        "sudo" => Wrapper {
            values: SUDO_VALUES,
            operands: 0,
        },
        "doas" => Wrapper {
            values: DOAS_VALUES,
            operands: 0,
        },
        "command" | "builtin" | "nohup" | "setsid" | "chronic" | "unbuffer" | "coproc"
        | "busybox" | "!" | "&" => Wrapper {
            values: &[],
            operands: 0,
        },
        "env" => Wrapper {
            values: ENV_VALUES,
            operands: 0,
        },
        "time" => Wrapper {
            values: TIME_VALUES,
            operands: 0,
        },
        "exec" => Wrapper {
            values: EXEC_VALUES,
            operands: 0,
        },
        "nice" => Wrapper {
            values: NICE_VALUES,
            operands: 0,
        },
        "ionice" => Wrapper {
            values: IONICE_VALUES,
            operands: 0,
        },
        "stdbuf" => Wrapper {
            values: STDBUF_VALUES,
            operands: 0,
        },
        "wsl" => Wrapper {
            values: WSL_VALUES,
            operands: 0,
        },
        "timeout" => Wrapper {
            values: TIMEOUT_VALUES,
            operands: 1,
        },
        "flock" => Wrapper {
            values: FLOCK_VALUES,
            operands: 1,
        },
        "chrt" => Wrapper {
            values: CHRT_VALUES,
            operands: 1,
        },
        "taskset" => Wrapper {
            values: &[],
            operands: 1,
        },
        "watch" => Wrapper {
            values: WATCH_VALUES,
            operands: 0,
        },
        "npx" | "bunx" => Wrapper {
            values: NPX_VALUES,
            operands: 0,
        },
        _ => return None,
    };
    Some(w)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Unwrapped {
    pub at: usize,
    pub env: BTreeMap<String, String>,
    pub wrappers: Vec<String>,
    pub chdir: Option<String>,
    pub split: Option<String>,
}

#[must_use]
pub fn wrapper_name(word: Option<&str>) -> String {
    let base = word
        .and_then(|w| w.rsplit(['/', '\\']).next())
        .unwrap_or("")
        .to_lowercase();
    base.strip_suffix(".exe").unwrap_or(&base).to_owned()
}

#[must_use]
pub fn takes_value(values: &[&str], option: &str) -> bool {
    if values.contains(&option) {
        return true;
    }
    if let Some(rest) = option.strip_prefix('-')
        && rest.len() >= 2
        && rest.bytes().all(|b| b.is_ascii_alphabetic())
        && let Some(last) = rest.chars().next_back()
    {
        let mut short = [0u8; 2];
        short[0] = b'-';
        short[1] = last as u8;
        if let Ok(flag) = std::str::from_utf8(&short) {
            return values.contains(&flag);
        }
    }
    false
}

#[must_use]
pub fn unwrap(words: &[&str]) -> Unwrapped {
    let mut found = Unwrapped::default();
    loop {
        let Some(&word) = words.get(found.at) else {
            return found;
        };
        if let Some((key, value)) = parse_assignment(word) {
            found.env.insert(key.to_owned(), value.to_owned());
            found.at += 1;
            continue;
        }
        if is_lead_keyword(word) {
            found.at += 1;
            continue;
        }
        let name = wrapper_name(Some(word));
        let Some(wrapper) = lookup_wrapper(&name) else {
            return found;
        };
        found.wrappers.push(name.clone());
        found.at += 1;
        while let Some(&option) = words.get(found.at) {
            if !option.starts_with('-') || option == "--" {
                break;
            }
            if name == "env"
                && let Some(inline_split) = parse_env_split_string(option)
            {
                let mut parts = Vec::new();
                let tail_start = if inline_split.is_empty() {
                    if let Some(&next_word) = words.get(found.at + 1) {
                        parts.push(next_word);
                    }
                    found.at + 2
                } else {
                    parts.push(inline_split);
                    found.at + 1
                };
                if let Some(tail) = words.get(tail_start..) {
                    parts.extend_from_slice(tail);
                }
                found.split = Some(parts.join(" "));
                found.at = words.len();
                return found;
            }
            if let Some((flag, value)) = parse_long_option_value(option) {
                if is_chdir_flag(flag) {
                    found.chdir = Some(value.to_owned());
                }
                found.at += 1;
            } else if takes_value(wrapper.values, option) {
                if is_chdir_flag(option)
                    && let Some(&next_word) = words.get(found.at + 1)
                {
                    found.chdir = Some(next_word.to_owned());
                }
                found.at += 2;
            } else {
                found.at += 1;
            }
        }
        if words.get(found.at) == Some(&"--") {
            found.at += 1;
        }
        if name == "env" || name == "sudo" {
            while let Some((key, value)) = words.get(found.at).copied().and_then(parse_assignment) {
                found.env.insert(key.to_owned(), value.to_owned());
                found.at += 1;
            }
        }
        found.at = words.len().min(found.at + wrapper.operands);
    }
}

fn is_lead_keyword(word: &str) -> bool {
    matches!(
        word,
        "if" | "then" | "else" | "elif" | "while" | "until" | "do" | "{"
    )
}

fn is_chdir_flag(flag: &str) -> bool {
    matches!(flag, "-C" | "-D" | "--chdir" | "--cd")
}

pub(crate) fn parse_assignment(word: &str) -> Option<(&str, &str)> {
    let eq = word.find('=')?;
    let lhs = word.get(..eq)?;
    let key = lhs.strip_suffix('+').unwrap_or(lhs);
    let first = key.as_bytes().first().copied()?;
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return None;
    }
    if !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return None;
    }
    let value = word.get(eq + 1..)?;
    Some((key, value))
}

fn parse_env_split_string(option: &str) -> Option<&str> {
    if let Some(rest) = option.strip_prefix("--split-string") {
        return Some(rest.strip_prefix('=').unwrap_or(rest));
    }
    let rest = option.strip_prefix('-')?;
    let s_pos = rest.find('S')?;
    if rest.get(..s_pos)?.contains('-') {
        return None;
    }
    rest.get(s_pos + 1..)
}

fn parse_long_option_value(option: &str) -> Option<(&str, &str)> {
    let eq = option.find('=')?;
    let flag = option.get(..eq)?;
    let name = flag.strip_prefix("--")?;
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    let value = option.get(eq + 1..)?;
    Some((flag, value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn given_nested_wrappers_with_env_and_chdir_when_unwrapped_then_command_index_and_metadata_match()
     {
        let res = unwrap(&[
            "FOO=1", "sudo", "-iu", "root", "-D", "/srv/app", "env", "-i", "BAR=2", "timeout",
            "30", "git", "push",
        ]);
        assert_eq!(res.at, 11);
        assert_eq!(res.wrappers, vec!["sudo", "env", "timeout"]);
        assert_eq!(res.chdir.as_deref(), Some("/srv/app"));
        assert_eq!(res.env.get("FOO").map(String::as_str), Some("1"));
        assert_eq!(res.env.get("BAR").map(String::as_str), Some("2"));
        assert_eq!(res.split, None);
    }

    #[test]
    fn given_env_split_string_when_unwrapped_then_split_payload_is_captured() {
        let res = unwrap(&["env", "-iS", "git push origin main"]);
        assert_eq!(res.at, 3);
        assert_eq!(res.split.as_deref(), Some("git push origin main"));
    }
}
