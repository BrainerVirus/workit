//! What a file system means for the store: SQLite's WAL needs shared memory,
//! which no network file system gives (<https://sqlite.org/wal.html>).

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The file system a path is on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileSystem {
    pub name: String,
    /// Another machine (or, for `9p`, another kernel) holds the files.
    pub network: bool,
}

/// Linux names of file systems whose files another kernel can change.
const LINUX_NETWORK: &[&str] = &[
    "9p",
    "afs",
    "ceph",
    "cifs",
    "davfs",
    "fuse.davfs2",
    "fuse.glusterfs",
    "fuse.rclone",
    "fuse.s3fs",
    "fuse.sshfs",
    "nfs",
    "nfs4",
    "smb3",
    "smbfs",
];

/// The file system of an absolute, resolved `path`, read from the text of
/// Linux's `/proc/self/mountinfo` (proc_pid_mountinfo(5)).
#[must_use]
pub fn from_mountinfo(mountinfo: &str, path: &Path) -> Option<FileSystem> {
    let mut best: Option<(usize, &str)> = None;
    for line in mountinfo.lines() {
        let Some((mount, source)) = line.split_once(" - ") else {
            continue;
        };
        let Some(point) = mount.split(' ').nth(4).map(unescape) else {
            continue;
        };
        let Some(name) = source.split(' ').next() else {
            continue;
        };
        let depth = point.components().count();
        // A later mount on the same point covers the earlier one.
        if path.starts_with(&point) && best.is_none_or(|(deepest, _)| depth >= deepest) {
            best = Some((depth, name));
        }
    }
    best.map(|(_, name)| FileSystem {
        name: name.to_owned(),
        network: LINUX_NETWORK.contains(&name),
    })
}

/// The kernel writes space, tab, newline and backslash as `\ooo`.
fn unescape(field: &str) -> PathBuf {
    let text = field
        .replace(r"\040", " ")
        .replace(r"\011", "\t")
        .replace(r"\012", "\n")
        .replace(r"\134", r"\");
    PathBuf::from(OsString::from(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MOUNTS: &str = r"22 1 253:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw
30 22 0:26 / /home rw,relatime - btrfs /dev/sda2 rw
31 30 0:40 / /home/alice/My\040Share rw shared:9 master:2 - nfs4 nas:/x rw
32 22 0:41 / /mnt/c rw - 9p C:\134 rw
33 22 0:42 / /data rw - ext4 /dev/sdb1 rw
34 33 0:43 / /data rw - xfs /dev/sdc1 rw";

    fn at(path: &str) -> (String, bool) {
        let found = from_mountinfo(MOUNTS, Path::new(path)).unwrap();
        (found.name, found.network)
    }

    #[test]
    fn the_deepest_mount_above_the_path_decides() {
        assert_eq!(at("/var/lib"), ("ext4".to_owned(), false));
        assert_eq!(at("/home/alice"), ("btrfs".to_owned(), false));
        // `/home2` only starts with the same letters as `/home`.
        assert_eq!(at("/home2"), ("ext4".to_owned(), false));
    }

    #[test]
    fn a_later_mount_covers_an_earlier_one_on_the_same_point() {
        assert_eq!(at("/data/x"), ("xfs".to_owned(), false));
    }

    #[test]
    fn network_mounts_are_named_as_such() {
        assert_eq!(at("/home/alice/My Share/store"), ("nfs4".to_owned(), true));
        assert_eq!(at("/mnt/c/Users"), ("9p".to_owned(), true));
    }

    #[test]
    fn text_that_is_no_mountinfo_gives_no_answer() {
        assert_eq!(from_mountinfo("", Path::new("/")), None);
        assert_eq!(from_mountinfo("one two - \n - ext4", Path::new("/")), None);
    }
}
