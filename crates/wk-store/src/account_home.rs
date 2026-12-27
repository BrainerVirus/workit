//! OS account home lookup without reading caller-controlled environment
//! variables (`HOME`, `USERPROFILE`, `XDG_*`), matching
//! `packages/workit-core/src/core/account-home.ts` (#1254).

use std::path::PathBuf;
use std::process::Command;

#[cfg(windows)]
const WINDOWS_DIR: &str = r"C:\Windows";
#[cfg(windows)]
const PROFILES_KEY: &str = r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\";

#[must_use]
pub fn account_home() -> Option<PathBuf> {
    #[cfg(unix)]
    {
        unix_account_home()
    }
    #[cfg(windows)]
    {
        windows_account_home()
    }
    #[cfg(not(any(unix, windows)))]
    {
        None
    }
}

#[cfg(unix)]
fn unix_uid() -> Option<String> {
    if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("Uid:")
                && let Some(real) = rest.split_ascii_whitespace().next()
                && !real.is_empty()
                && real.bytes().all(|b| b.is_ascii_digit())
            {
                return Some(real.to_owned());
            }
        }
    }
    let output = Command::new("/usr/bin/id")
        .arg("-u")
        .env_clear()
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let trimmed = text.trim();
    if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

#[cfg(unix)]
fn unix_account_home() -> Option<PathBuf> {
    let uid = unix_uid()?;
    if let Ok(passwd) = std::fs::read_to_string("/etc/passwd")
        && let Some(home) = parse_passwd_field(&passwd, &uid, 5)
    {
        return Some(PathBuf::from(home));
    }
    let (output, col) = if cfg!(target_os = "macos") {
        (
            Command::new("/usr/bin/id")
                .arg("-P")
                .env_clear()
                .output()
                .ok()?,
            8,
        )
    } else {
        (
            Command::new("/usr/bin/getent")
                .args(["passwd", uid.as_str()])
                .env_clear()
                .output()
                .ok()?,
            5,
        )
    };
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    parse_passwd_field(&text, &uid, col).map(PathBuf::from)
}

#[cfg(windows)]
fn windows_account_home() -> Option<PathBuf> {
    let system32 = format!(r"{WINDOWS_DIR}\System32");
    let whoami = Command::new(format!(r"{system32}\whoami.exe"))
        .args(["/user", "/fo", "csv"])
        .env_clear()
        .env("SystemRoot", WINDOWS_DIR)
        .output()
        .ok()?;
    if !whoami.status.success() {
        return None;
    }
    let whoami_text = String::from_utf8(whoami.stdout).ok()?;
    let sid = extract_windows_sid(&whoami_text)?;
    let reg = Command::new(format!(r"{system32}\reg.exe"))
        .args([
            "query",
            &format!("{PROFILES_KEY}{sid}"),
            "/v",
            "ProfileImagePath",
        ])
        .env_clear()
        .env("SystemRoot", WINDOWS_DIR)
        .output()
        .ok()?;
    if !reg.status.success() {
        return None;
    }
    let reg_text = String::from_utf8(reg.stdout).ok()?;
    let raw = extract_profile_image_path(&reg_text)?;
    expand_windows_profile_path(raw).map(PathBuf::from)
}

#[must_use]
pub fn parse_passwd_field<'a>(text: &'a str, uid: &str, col: usize) -> Option<&'a str> {
    for line in text.lines() {
        if line.starts_with('#') || line.is_empty() {
            continue;
        }
        let Some(line_uid) = line.split(':').nth(2) else {
            continue;
        };
        if line_uid != uid {
            continue;
        }
        let Some(value) = line.split(':').nth(col) else {
            continue;
        };
        if !value.is_empty() {
            return Some(value);
        }
    }
    None
}

#[must_use]
pub fn extract_windows_sid(text: &str) -> Option<&str> {
    let start = text.find("S-1-")?;
    let rest = text.get(start..)?;
    let len = rest
        .bytes()
        .take_while(|b| b.is_ascii_digit() || *b == b'-' || *b == b'S')
        .count();
    let candidate = rest.get(..len)?;
    if candidate.len() > 4 && candidate.starts_with("S-1-") {
        Some(candidate)
    } else {
        None
    }
}

#[must_use]
pub fn extract_profile_image_path(reg_output: &str) -> Option<&str> {
    for line in reg_output.lines() {
        let trimmed = line.trim();
        let Some(after_key) = trimmed.strip_prefix("ProfileImagePath") else {
            continue;
        };
        let after_key = after_key.trim_start();
        let Some(after_reg) = after_key.strip_prefix("REG_") else {
            continue;
        };
        let mut parts = after_reg.splitn(2, |c: char| c.is_ascii_whitespace());
        let _reg_type = parts.next()?;
        let value = parts.next()?.trim();
        if !value.is_empty() {
            return Some(value);
        }
    }
    None
}

#[must_use]
pub fn expand_windows_profile_path(raw: &str) -> Option<String> {
    let replaced = replace_ascii_case_insensitive(raw, "%SystemDrive%", "C:");
    let replaced = replace_ascii_case_insensitive(&replaced, "%SystemRoot%", r"C:\Windows");
    let bytes = replaced.as_bytes();
    let on_drive = bytes.len() >= 3
        && bytes.first().is_some_and(u8::is_ascii_alphabetic)
        && bytes.get(1) == Some(&b':')
        && bytes.get(2) == Some(&b'\\');
    if on_drive && !replaced.contains('%') {
        Some(replaced)
    } else {
        None
    }
}

fn replace_ascii_case_insensitive(haystack: &str, needle: &str, replacement: &str) -> String {
    let lower = haystack.to_ascii_lowercase();
    let lower_needle = needle.to_ascii_lowercase();
    let mut out = String::with_capacity(haystack.len());
    let mut from = 0;
    while let Some(rel) = lower.get(from..).and_then(|s| s.find(&lower_needle)) {
        let at = from + rel;
        out.push_str(haystack.get(from..at).unwrap_or(""));
        out.push_str(replacement);
        from = at + needle.len();
    }
    out.push_str(haystack.get(from..).unwrap_or(""));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn given_passwd_lines_when_parsed_then_comments_and_short_lines_are_skipped_and_uid_matches() {
        let sample = "# comment\n  \n+::::::\nroot:x:0:0:root:/root:/bin/sh\nalice:x:501:20:Alice:/Users/alice:/bin/zsh\n";
        assert_eq!(parse_passwd_field(sample, "501", 5), Some("/Users/alice"));
        assert_eq!(parse_passwd_field(sample, "999", 5), None);
    }

    #[test]
    fn given_windows_profile_paths_when_expanded_then_unknown_env_vars_fail_closed() {
        assert_eq!(
            expand_windows_profile_path(r"%SystemDrive%\Users\alice").as_deref(),
            Some(r"C:\Users\alice")
        );
        assert_eq!(expand_windows_profile_path(r"%USERPROFILE%\evil"), None);
        assert_eq!(
            extract_windows_sid("\"HOST\\alice\",\"S-1-5-21-100-200-1001\"\r\n"),
            Some("S-1-5-21-100-200-1001")
        );
        assert_eq!(
            extract_profile_image_path(
                "    ProfileImagePath    REG_EXPAND_SZ    C:\\Users\\alice\r\n"
            ),
            Some(r"C:\Users\alice")
        );
    }
}
