//! Where the per-user store lives: `<data>/workit/store`. The data directory
//! is the one `packages/workit-core/src/core/workit-paths.mjs` names
//! (docs/agents/file-locations.md); `test/fixtures/store-dir.json` holds both
//! to the same answers.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

/// Whose rules a path follows. A value, so each system's tests cover all three.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Linux,
    Macos,
    Windows,
}

impl Platform {
    /// The one this binary was built for.
    pub const CURRENT: Self = if cfg!(windows) {
        Self::Windows
    } else if cfg!(target_os = "macos") {
        Self::Macos
    } else {
        Self::Linux
    };

    fn separates(self, byte: u8) -> bool {
        byte == b'/' || (self == Self::Windows && byte == b'\\')
    }

    /// As Node's `path.isAbsolute`. Rust's own asks the system it runs on, and
    /// calls `\data` relative on Windows, where Node does not.
    fn is_absolute(self, path: &OsStr) -> bool {
        match path.as_encoded_bytes() {
            [first, ..] if self.separates(*first) => true,
            [drive, b':', next, ..] if self == Self::Windows => {
                drive.is_ascii_alphabetic() && self.separates(*next)
            }
            _ => false,
        }
    }

    /// As Node's `path.join`, which also folds `.`, `..` and double
    /// separators. A path that is no Unicode stays as it is spelled.
    fn join(self, base: OsString, names: &[&str]) -> OsString {
        let separator = if self == Self::Windows { r"\" } else { "/" };
        let mut path = base;
        for name in names {
            path.push(separator);
            path.push(name);
        }
        match path.to_str() {
            Some(text) => self.folded(text, separator).into(),
            None => path,
        }
    }

    fn folded(self, path: &str, separator: &str) -> String {
        let is_separator = |c: char| c.is_ascii() && self.separates(c as u8);
        let (root, rest) = self.split_root(path);
        let below_root = rest.starts_with(is_separator);
        let mut names: Vec<&str> = Vec::new();
        for name in rest.split(is_separator) {
            match name {
                "" | "." => {}
                ".." if names.last().is_some_and(|last| *last != "..") => {
                    names.pop();
                }
                ".." if below_root => {}
                name => names.push(name),
            }
        }
        let start = if below_root { separator } else { "" };
        format!(
            "{}{start}{}",
            root.replace('/', separator),
            names.join(separator)
        )
    }

    /// On Windows a drive (`C:`) or a share (`\\server\share`), which `..` does
    /// not leave, and the rest.
    fn split_root(self, path: &str) -> (&str, &str) {
        let is_separator = |c: char| matches!(c, '/' | '\\');
        let end = match path.as_bytes() {
            _ if self != Self::Windows => 0,
            [drive, b':', ..] if drive.is_ascii_alphabetic() => 2,
            [b'/' | b'\\', b'/' | b'\\', ..] => path
                .match_indices(is_separator)
                .map(|(at, _)| at)
                .nth(3)
                .unwrap_or(0),
            _ => 0,
        };
        path.split_at(end)
    }
}

/// `dataDir`: the directory of Workit's data, or `None` when nothing names a
/// home.
///
/// `env` looks a variable up; `home` is the operating system's own record,
/// used when neither `HOME` nor `USERPROFILE` is set.
pub fn data_dir(
    platform: Platform,
    env: impl Fn(&str) -> Option<OsString>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    let var = |name: &str| env(name).filter(|value| !value.is_empty());
    let home = || {
        var("HOME")
            .or_else(|| var("USERPROFILE"))
            .or_else(|| home.map(|home| home.as_os_str().to_owned()))
            .filter(|home| !home.is_empty())
    };
    // The XDG spec says to ignore a relative path.
    let xdg = var("XDG_DATA_HOME").filter(|base| platform.is_absolute(base));
    let base = match xdg {
        Some(base) => base,
        None if platform == Platform::Windows => match var("LOCALAPPDATA") {
            Some(local) => local,
            None => platform.join(home()?, &["AppData", "Local"]),
        },
        None => platform.join(home()?, &[".local", "share"]),
    };
    Some(platform.join(base, &["workit"]).into())
}

/// The store's directory: `WORKIT_STORE_DIR`, else `store` in [`data_dir`].
pub fn store_dir(
    platform: Platform,
    env: impl Fn(&str) -> Option<OsString>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(dir) = env("WORKIT_STORE_DIR").filter(|dir| !dir.is_empty()) {
        return Some(dir.into());
    }
    let data = data_dir(platform, env, home)?;
    Some(platform.join(data.into(), &["store"]).into())
}

/// Where a gate reads and where every verdict is also written: the default
/// place, whatever the variables say, since whoever runs a command sets them
/// (docs/specs/store.md, "What a gate reads").
///
/// `account_home` is the home in the system's account record
/// (`account-home.ts`), never `HOME` and never `std::env::home_dir`, which
/// reads it.
#[must_use]
pub fn gate_dir(platform: Platform, account_home: &Path) -> Option<PathBuf> {
    store_dir(platform, |_| None, Some(account_home))
}

/// `stateDir`: `$WORKIT_STATE_DIR`, else `$XDG_STATE_HOME/workit`, else
/// `~/.local/state/workit` (Unix) or `%LOCALAPPDATA%\workit` (Windows).
pub fn state_dir(
    platform: Platform,
    env: impl Fn(&str) -> Option<OsString>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    let var = |name: &str| env(name).filter(|value| !value.is_empty());
    if let Some(dir) = var("WORKIT_STATE_DIR") {
        return Some(dir.into());
    }
    let home = || {
        var("HOME")
            .or_else(|| var("USERPROFILE"))
            .or_else(|| home.map(|home| home.as_os_str().to_owned()))
            .filter(|home| !home.is_empty())
    };
    let xdg = var("XDG_STATE_HOME").filter(|base| platform.is_absolute(base));
    let base = match xdg {
        Some(base) => base,
        None if platform == Platform::Windows => match var("LOCALAPPDATA") {
            Some(local) => local,
            None => platform.join(home()?, &["AppData", "Local"]),
        },
        None => platform.join(home()?, &[".local", "state"]),
    };
    Some(platform.join(base, &["workit"]).into())
}

/// `configDir`: `$WORKIT_CONFIG`, else `$WORKIT_CONFIG_DIR`, else
/// `$XDG_CONFIG_HOME/workit`, else `~/.config/workit` (Unix) or
/// `%APPDATA%\workit` (Windows).
pub fn config_dir(
    platform: Platform,
    env: impl Fn(&str) -> Option<OsString>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    let var = |name: &str| env(name).filter(|value| !value.is_empty());
    if let Some(dir) = var("WORKIT_CONFIG").or_else(|| var("WORKIT_CONFIG_DIR")) {
        return Some(dir.into());
    }
    let home = || {
        var("HOME")
            .or_else(|| var("USERPROFILE"))
            .or_else(|| home.map(|home| home.as_os_str().to_owned()))
            .filter(|home| !home.is_empty())
    };
    let xdg = var("XDG_CONFIG_HOME").filter(|base| platform.is_absolute(base));
    let base = match xdg {
        Some(base) => base,
        None if platform == Platform::Windows => match var("APPDATA") {
            Some(roaming) => roaming,
            None => platform.join(home()?, &["AppData", "Roaming"]),
        },
        None => platform.join(home()?, &[".config"]),
    };
    Some(platform.join(base, &["workit"]).into())
}

#[must_use]
pub fn folder_slug(platform: Platform, canonical: &str) -> String {
    let key = if platform == Platform::Windows {
        canonical.to_lowercase()
    } else {
        canonical.to_owned()
    };
    let trimmed =
        key.trim_end_matches(|c| c == '/' || (platform == Platform::Windows && c == '\\'));
    let basename = trimmed
        .rsplit(|c| c == '/' || (platform == Platform::Windows && c == '\\'))
        .next()
        .unwrap_or("");
    let basename = if platform == Platform::Windows
        && basename.len() == 2
        && basename.as_bytes().get(1) == Some(&b':')
    {
        ""
    } else {
        basename
    };
    let mut safe = String::with_capacity(40);
    for ch in basename.chars() {
        if safe.len() >= 40 {
            break;
        }
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            safe.push(ch);
        } else {
            for _ in 0..ch.len_utf16() {
                if safe.len() >= 40 {
                    break;
                }
                safe.push('_');
            }
        }
    }
    let label = if safe.is_empty() { "root" } else { &safe };
    let digest = crate::sha256::hex(key.as_bytes());
    let short = digest.get(..12).unwrap_or(&digest);
    format!("{label}-{short}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn given_root_paths_when_slugged_then_label_falls_back_to_root() {
        assert_eq!(folder_slug(Platform::Linux, "/"), "root-8a5edab28263");
        assert!(folder_slug(Platform::Windows, "C:\\").starts_with("root-"));
    }
}
