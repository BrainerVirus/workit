//! Which directory a path leads to. A path can come to hold another
//! directory; the file system's own number for it does not lie.

use std::io;
use std::path::Path;

/// Whether two paths lead to one directory now, a bind mount included.
pub fn same(one: &Path, other: &Path) -> bool {
    matches!((number(one), number(other)), (Ok(one), Ok(other)) if one == other)
}

/// What tells this directory from any other, also from one made later. File
/// systems give a deleted directory's number out again, so its time of birth
/// is part of it. `None` where the system does not tell both.
pub fn proof(dir: &Path) -> Option<String> {
    let born = born(dir)?;
    let (device, file) = number(dir).ok()?;
    Some(format!("{device}:{file}:{born}"))
}

/// Nanoseconds since 1970. Asks the kernel itself: Rust's `created()` does not
/// with musl.
#[cfg(target_os = "linux")]
fn born(dir: &Path) -> Option<i128> {
    use rustix::fs::{AtFlags, CWD, StatxFlags, statx};
    let found = statx(CWD, dir, AtFlags::empty(), StatxFlags::BTIME).ok()?;
    let has_it = found.stx_mask & StatxFlags::BTIME.bits() != 0;
    has_it.then(|| {
        i128::from(found.stx_btime.tv_sec) * 1_000_000_000 + i128::from(found.stx_btime.tv_nsec)
    })
}

#[cfg(not(target_os = "linux"))]
fn born(dir: &Path) -> Option<u128> {
    let born = std::fs::metadata(dir).ok()?.created().ok()?;
    Some(born.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos())
}

#[cfg(unix)]
fn number(dir: &Path) -> io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let found = std::fs::metadata(dir)?;
    Ok((found.dev(), found.ino()))
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn number(dir: &Path) -> io::Result<(u64, u64)> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, GetFileInformationByHandle,
    };

    // Asks for no access, which the number does not need; the flag is what
    // opens a directory at all.
    let open = std::fs::OpenOptions::new()
        .access_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(dir)?;
    let mut found = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle is open until the end of this function and `found`
    // is writable.
    if unsafe { GetFileInformationByHandle(open.as_raw_handle(), &raw mut found) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let file = (u64::from(found.nFileIndexHigh) << 32) | u64::from(found.nFileIndexLow);
    Ok((u64::from(found.dwVolumeSerialNumber), file))
}
