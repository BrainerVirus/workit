//! Which repository a checkout is, on real git repositories.
#![allow(clippy::panic, clippy::unwrap_used)]

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use common::Temp;
use wk_store::Store;
use wk_store::identity::{By, Identity, resolve};

const UPSTREAM: &str = "https://git.example/acme/demo.git";
const FORK: &str = "https://git.example/alice/demo.git";

struct World {
    temp: Temp,
    store: Store,
}

impl World {
    fn new(name: &str) -> Self {
        let temp = Temp::new(name);
        let store = Store::open(&temp.join("store")).unwrap();
        Self { temp, store }
    }

    /// A repository with one commit and, unless `None`, an origin.
    fn repo(&self, name: &str, origin: Option<&str>) -> PathBuf {
        let dir = self.temp.join(name);
        git(&self.temp.0, &["init", "-q", dir.to_str().unwrap()]);
        // One root commit for all of them, as forks and templates have.
        git(&dir, &["commit", "-q", "--allow-empty", "-m", "root"]);
        if let Some(origin) = origin {
            git(&dir, &["remote", "add", "origin", origin]);
        }
        dir
    }

    fn see(&mut self, dir: &Path) -> Identity {
        let seen = resolve(&mut self.store, dir, "work").unwrap();
        assert!(seen.pointer.is_ok(), "{seen:?}");
        seen
    }

    fn count(&self, sql: &str) -> i64 {
        let db = self.store.connection();
        db.query_row(sql, [], |row| row.get(0)).unwrap()
    }
}

fn git(dir: &Path, args: &[&str]) {
    let mut command = Command::new("git");
    command.arg("-C").arg(dir).args([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
    ]);
    let done = command
        .args(args)
        .env("GIT_CONFIG_GLOBAL", dir.join("no-config"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_AUTHOR_DATE", "2026-01-01T00:00:00Z")
        .env("GIT_COMMITTER_DATE", "2026-01-01T00:00:00Z")
        .output()
        .unwrap();
    assert!(
        done.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&done.stderr)
    );
}

fn copy(from: &Path, to: &Path) {
    fs::create_dir(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

#[test]
fn a_renamed_or_moved_folder_stays_the_same_clone_even_without_a_remote() {
    let mut world = World::new("moved");
    let dir = world.repo("demo", None);
    let first = world.see(&dir);
    assert_eq!(first.by, By::New);
    let elsewhere = world.temp.join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    for place in [world.temp.join("renamed"), elsewhere.join("demo")] {
        let from = if place.ends_with("renamed") {
            dir.clone()
        } else {
            world.temp.join("renamed")
        };
        fs::rename(from, &place).unwrap();
        let seen = world.see(&place);
        assert_eq!((&seen.repo, &seen.clone), (&first.repo, &first.clone));
        assert_eq!(seen.by, By::CloneId);
    }
    assert_eq!(world.count("SELECT count(*) FROM clone"), 1);
}

#[test]
fn a_copied_folder_is_a_new_clone_and_its_remote_tells_the_repository() {
    let mut world = World::new("copied");
    let dir = world.repo("demo", Some(UPSTREAM));
    let first = world.see(&dir);
    let twin = world.temp.join("twin");
    copy(&dir, &twin);
    let copied = world.see(&twin);
    assert_eq!(copied.repo, first.repo);
    assert_ne!(copied.clone, first.clone);
    // Each keeps its own id from then on, whichever is asked first.
    assert_eq!(world.see(&twin).clone, copied.clone);
    assert_eq!(world.see(&dir).clone, first.clone);
}

#[test]
fn a_copied_folder_without_a_remote_is_a_new_repository() {
    let mut world = World::new("copied-local");
    let dir = world.repo("demo", None);
    let first = world.see(&dir);
    let twin = world.temp.join("twin");
    copy(&dir, &twin);
    let copied = world.see(&twin);
    assert_eq!(copied.by, By::New);
    assert_ne!(copied.repo, first.repo);
    assert_eq!(world.see(&dir).repo, first.repo);
}

#[test]
fn a_fork_is_another_repository_though_it_shares_the_root_commit() {
    let mut world = World::new("fork");
    let (upstream, fork) = (
        world.repo("demo", Some(UPSTREAM)),
        world.repo("fork", Some(FORK)),
    );
    let (upstream, fork) = (world.see(&upstream), world.see(&fork));
    assert_ne!(upstream.repo, fork.repo);
    // The hint is there for a person to link them.
    assert_eq!(
        world.count(
            "SELECT count(*) FROM repo_alias a JOIN repo_alias b USING (kind, value)
             WHERE a.repo < b.repo AND kind = 'root_commit'"
        ),
        1
    );
}

#[test]
fn repositories_without_a_remote_are_never_merged() {
    let mut world = World::new("no-remote");
    let (one, other) = (world.repo("one", None), world.repo("other", None));
    let (one, other) = (world.see(&one), world.see(&other));
    assert_ne!(one.repo, other.repo);
    assert_eq!(world.count("SELECT count(*) FROM repo"), 2);
}

#[test]
fn two_clones_are_one_repository_whatever_the_form_of_the_address() {
    let mut world = World::new("clones");
    let one = world.repo("one", Some(UPSTREAM));
    let other = world.repo("other", Some("git@git.example:Acme/Demo.git"));
    // A clone of a checkout on this machine: that one's origin counts.
    let local = world.temp.join("local");
    git(
        &world.temp.0,
        &[
            "clone",
            "-q",
            one.to_str().unwrap(),
            local.to_str().unwrap(),
        ],
    );
    let first = world.see(&one);
    for dir in [other, local] {
        let seen = world.see(&dir);
        assert_eq!(seen.by, By::Remote);
        assert_eq!(seen.repo, first.repo);
        assert_ne!(seen.clone, first.clone);
    }
    let (name, scope): (String, String) = world
        .store
        .connection()
        .query_row("SELECT name, scope FROM repo", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!((name.as_str(), scope.as_str()), ("demo", "work"));
}

#[test]
fn a_linked_worktree_is_its_clone() {
    let mut world = World::new("worktree");
    let dir = world.repo("demo", None);
    let first = world.see(&dir);
    let linked = world.temp.join("linked");
    git(
        &dir,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "next",
            linked.to_str().unwrap(),
        ],
    );
    let seen = world.see(&linked);
    assert_eq!((seen.repo, seen.clone), (first.repo, first.clone));
}

#[test]
fn a_changed_remote_adds_an_address_to_the_repository() {
    let mut world = World::new("changed-remote");
    let dir = world.repo("demo", Some(UPSTREAM));
    let first = world.see(&dir);
    let new = "https://git.example/acme/renamed.git";
    git(&dir, &["remote", "set-url", "origin", new]);
    assert_eq!(world.see(&dir).repo, first.repo);
    for (name, origin) in [("old-address", UPSTREAM), ("new-address", new)] {
        let clone = world.repo(name, Some(origin));
        assert_eq!(world.see(&clone).repo, first.repo, "{name}");
    }
}

#[test]
fn a_git_dir_without_its_id_is_known_by_the_directory_itself() {
    let mut world = World::new("folder");
    let dir = world.repo("demo", None);
    let first = world.see(&dir);
    let moved = world.temp.join("moved");
    for step in ["in place", "moved"] {
        let mut at = &dir;
        if step == "moved" {
            fs::rename(&dir, &moved).unwrap();
            at = &moved;
        }
        fs::remove_dir_all(at.join(".git/workit")).unwrap();
        let seen = world.see(at);
        assert_eq!((seen.by, &seen.clone), (By::Folder, &first.clone), "{step}");
    }
}

#[test]
fn another_repository_in_a_deleted_ones_folder_never_gets_its_history() {
    for (name, before, after) in [
        ("init-after-local", None, None),
        ("clone-after-local", None, Some(FORK)),
        ("known-after-local", None, Some(UPSTREAM)),
        ("init-after-clone", Some(UPSTREAM), None),
        ("clone-after-clone", Some(UPSTREAM), Some(FORK)),
    ] {
        let mut world = World::new(name);
        let personal = world.repo("personal", Some(UPSTREAM));
        let personal = world.see(&personal).repo;
        let dir = world.repo("work", before);
        let work = world.see(&dir).repo;
        fs::remove_dir_all(&dir).unwrap();
        let dir = world.repo("work", after);
        let seen = world.see(&dir).repo;
        assert_eq!(seen == personal, after == Some(UPSTREAM), "{name}");
        if before.is_none() {
            assert_ne!(seen, work, "{name}");
        }
        assert_eq!(
            world.count("SELECT count(*) FROM clone WHERE gone_at IS NOT NULL"),
            1,
            "{name}: the deleted clone's row stays"
        );
    }
}

#[test]
fn an_origin_that_names_a_known_repository_wins_over_the_clone_id() {
    let mut world = World::new("known-origin");
    let work = world.repo("work", None);
    let personal = world.repo("personal", Some(UPSTREAM));
    let (first, personal) = (world.see(&work), world.see(&personal));
    git(&work, &["remote", "add", "origin", UPSTREAM]);
    for _ in 0..2 {
        let seen = world.see(&work);
        assert_eq!(seen.repo, personal.repo);
        // Rows of the old repository keep a clone of their own.
        assert_ne!(seen.clone, first.clone);
    }
}

#[test]
fn a_fork_made_in_a_clone_is_a_new_repository_and_its_clones_join_it() {
    let mut world = World::new("gh-fork");
    let dir = world.repo("demo", Some(UPSTREAM));
    let upstream = world.see(&dir);
    // What `gh repo fork` does.
    git(&dir, &["remote", "rename", "origin", "upstream"]);
    git(&dir, &["remote", "add", "origin", FORK]);
    let fork = world.see(&dir);
    assert_eq!(fork.by, By::New);
    assert_ne!(fork.repo, upstream.repo);
    assert_eq!(world.see(&dir).repo, fork.repo);
    for (name, origin, expected) in [
        ("fork-clone", FORK, &fork.repo),
        ("upstream-clone", UPSTREAM, &upstream.repo),
    ] {
        let clone = world.repo(name, Some(origin));
        assert_eq!(&world.see(&clone).repo, expected, "{name}");
    }
}

#[test]
fn a_plain_folder_inside_a_repository_is_no_address() {
    let mut world = World::new("plain-folder");
    let outer = world.repo("outer", Some(UPSTREAM));
    let outer_repo = world.see(&outer).repo;
    let plain = outer.join("plain");
    fs::create_dir(&plain).unwrap();
    let inner = world.repo("inner", Some(plain.to_str().unwrap()));
    assert_ne!(world.see(&inner).repo, outer_repo);
}

#[test]
fn a_clone_the_store_does_not_know_keeps_its_id() {
    let mut world = World::new("unknown-id");
    let dir = world.repo("demo", None);
    let first = world.see(&dir);
    world.store = Store::open(&world.temp.join("new-store")).unwrap();
    let seen = world.see(&dir);
    assert_eq!((seen.by, &seen.clone), (By::New, &first.clone));
}

#[cfg(unix)]
#[test]
fn a_git_dir_that_cannot_be_written_says_so_and_is_still_known() {
    use std::os::unix::fs::PermissionsExt;
    let mut world = World::new("sandbox");
    let dir = world.repo("demo", None);
    let mode = |mode| fs::set_permissions(dir.join(".git"), fs::Permissions::from_mode(mode));
    mode(0o500).unwrap();
    let first = resolve(&mut world.store, &dir, "work");
    let again = resolve(&mut world.store, &dir, "work");
    mode(0o700).unwrap();
    let (first, again) = (first.unwrap(), again.unwrap());
    assert!(first.pointer.is_err());
    assert_eq!((again.by, again.clone), (By::Folder, first.clone));
}

#[test]
fn a_folder_outside_git_is_refused() {
    let mut world = World::new("outside");
    let outside = std::env::temp_dir();
    let error = resolve(&mut world.store, &outside, "work").unwrap_err();
    assert!(
        error.to_string().contains("not a git repository"),
        "{error}"
    );
    assert_eq!(world.count("SELECT count(*) FROM repo"), 0);
}

/// Not a test: `an_ssh_alias_is_the_host_behind_it` with another `ssh`.
#[cfg(unix)]
#[test]
fn with_own_ssh() {
    if std::env::var_os("WK_OWN_SSH").is_none() {
        return;
    }
    let mut world = World::new("own-ssh");
    let plain = world.repo("plain", Some("https://github.com/acme/demo"));
    let alias = world.repo("alias", Some("git@work-gh:acme/demo.git"));
    let unknown = world.repo("unknown", Some("git@elsewhere:acme/demo.git"));
    let repo = world.see(&plain).repo;
    assert_eq!(world.see(&alias).repo, repo);
    assert_ne!(world.see(&unknown).repo, repo);
}

#[cfg(unix)]
#[test]
fn an_ssh_alias_is_the_host_behind_it() {
    use std::os::unix::fs::PermissionsExt;
    let temp = Temp::new("fake-ssh");
    let ssh = temp.join("ssh");
    // As `ssh -G` answers; a host it cannot read makes it fail.
    let script = "#!/bin/sh\n[ \"$*\" = \"-G -- work-gh\" ] && echo hostname github.com\n";
    fs::write(&ssh, script).unwrap();
    fs::set_permissions(&ssh, fs::Permissions::from_mode(0o755)).unwrap();
    let mut path = temp.0.clone().into_os_string();
    path.push(":");
    path.push(std::env::var_os("PATH").unwrap());
    let done = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "with_own_ssh"])
        .env("WK_OWN_SSH", "1")
        .env("PATH", path)
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&done.stdout);
    assert!(done.status.success(), "{said}");
}
