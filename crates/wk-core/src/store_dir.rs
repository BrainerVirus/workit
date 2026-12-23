//! Where the per-user store lives: `<data>/workit/store`. The data directory
//! follows `packages/workit-core/src/core/workit-paths.mjs`
//! (docs/agents/file-locations.md); change both together.

use std::ffi::OsString;
use std::path::PathBuf;

/// The store's directory, or `None` when nothing names a home.
///
/// `env` looks a variable up; `home` is the operating system's own record,
/// used when neither `HOME` nor `USERPROFILE` is set.
pub fn store_dir(
    env: impl Fn(&str) -> Option<OsString>,
    windows: bool,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    let var = |name: &str| {
        env(name)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    };
    if let Some(dir) = var("WORKIT_STORE_DIR") {
        return Some(dir);
    }
    // The XDG spec says to ignore a relative path.
    let xdg = var("XDG_DATA_HOME").filter(|base| base.is_absolute());
    let home = || var("HOME").or_else(|| var("USERPROFILE")).or(home);
    let base = match xdg {
        Some(base) => base,
        None if windows => match var("LOCALAPPDATA") {
            Some(local) => local,
            None => home()?.join("AppData").join("Local"),
        },
        None => home()?.join(".local").join("share"),
    };
    Some(base.join("workit").join("store"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    const ABSOLUTE: &str = if cfg!(windows) { r"C:\xdg" } else { "/xdg" };

    fn resolve(vars: &[(&str, &str)], windows: bool, home: Option<&str>) -> Option<PathBuf> {
        let env = |name: &str| {
            vars.iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| OsString::from(value))
        };
        store_dir(env, windows, home.map(PathBuf::from))
    }

    fn path(parts: &[&str]) -> Option<PathBuf> {
        Some(parts.iter().collect())
    }

    #[test]
    fn unix_defaults_to_local_share_under_home() {
        let found = resolve(&[("HOME", "home")], false, Some("record"));
        assert_eq!(found, path(&["home", ".local", "share", "workit", "store"]));
    }

    #[test]
    fn windows_uses_local_app_data_and_falls_back_to_the_profile() {
        let set = resolve(
            &[("LOCALAPPDATA", "local"), ("USERPROFILE", "me")],
            true,
            None,
        );
        assert_eq!(set, path(&["local", "workit", "store"]));
        let unset = resolve(&[("USERPROFILE", "me")], true, None);
        assert_eq!(unset, path(&["me", "AppData", "Local", "workit", "store"]));
    }

    #[test]
    fn an_absolute_xdg_data_home_wins_everywhere_and_a_relative_one_nowhere() {
        for windows in [false, true] {
            let vars = [
                ("XDG_DATA_HOME", ABSOLUTE),
                ("LOCALAPPDATA", "local"),
                ("HOME", "home"),
            ];
            let expected = Path::new(ABSOLUTE).join("workit").join("store");
            assert_eq!(resolve(&vars, windows, None), Some(expected));
        }
        let relative = resolve(&[("XDG_DATA_HOME", "xdg"), ("HOME", "home")], false, None);
        assert_eq!(
            relative,
            path(&["home", ".local", "share", "workit", "store"])
        );
    }

    #[test]
    fn the_override_names_the_store_itself() {
        let vars = [("WORKIT_STORE_DIR", "mounted"), ("XDG_DATA_HOME", ABSOLUTE)];
        assert_eq!(resolve(&vars, false, None), path(&["mounted"]));
    }

    #[test]
    fn an_empty_variable_counts_as_unset() {
        let vars = [("WORKIT_STORE_DIR", ""), ("HOME", "")];
        let found = resolve(&vars, false, Some("record"));
        assert_eq!(
            found,
            path(&["record", ".local", "share", "workit", "store"])
        );
        assert_eq!(resolve(&vars, false, None), None);
    }
}
