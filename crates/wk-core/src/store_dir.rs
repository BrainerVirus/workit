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

    fn join(self, base: OsString, names: &[&str]) -> OsString {
        let mut path = base;
        for name in names {
            let ends = path.as_encoded_bytes().last();
            if ends.is_some_and(|byte| !self.separates(*byte)) {
                path.push(if self == Self::Windows { r"\" } else { "/" });
            }
            path.push(name);
        }
        path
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
