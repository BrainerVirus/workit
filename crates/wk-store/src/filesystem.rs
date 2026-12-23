//! Asks each system which file system a path is on.

use std::path::Path;

use wk_core::filesystem::FileSystem;

use crate::Failure;

#[cfg(target_os = "linux")]
/// The file system `path`, which must exist, is on.
///
/// # Errors
/// When the system does not say.
pub fn of(path: &Path) -> Result<FileSystem, Failure> {
    let mounts = std::fs::read("/proc/self/mountinfo")?;
    let mounts = String::from_utf8_lossy(&mounts);
    wk_core::filesystem::from_mountinfo(&mounts, &path.canonicalize()?)
        .ok_or_else(|| format!("no mount holds {}", path.display()).into())
}

#[cfg(target_os = "macos")]
/// The file system `path`, which must exist, is on.
///
/// # Errors
/// When the system does not say.
pub fn of(path: &Path) -> Result<FileSystem, Failure> {
    /// `MNT_LOCAL` in <sys/mount.h>: the files are on this machine.
    const MNT_LOCAL: u32 = 0x1000;
    let info = rustix::fs::statfs(path)?;
    let name = info.f_fstypename.iter().take_while(|byte| **byte != 0);
    Ok(FileSystem {
        name: name.map(|byte| char::from(byte.to_ne_bytes()[0])).collect(),
        network: info.f_flags & MNT_LOCAL == 0,
    })
}

#[cfg(windows)]
#[allow(unsafe_code)]
/// The file system `path`, which must exist, is on.
///
/// # Errors
/// When the system does not say.
pub fn of(path: &Path) -> Result<FileSystem, Failure> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::Storage::FileSystem::{
        GetDriveTypeW, GetVolumeInformationW, GetVolumePathNameW,
    };

    /// `DRIVE_REMOTE` in winbase.h. The name alone does not tell: a share
    /// answers with the server's own file system, such as NTFS.
    const DRIVE_REMOTE: u32 = 4;

    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // The longest path Windows takes, so the volume's always fits.
    let mut root = vec![0u16; 32_768];
    let mut name = [0u16; 261];
    // SAFETY: `path` ends in NUL; `root` and `name` are writable for the
    // lengths passed; the null pointers are outputs documented as optional.
    let drive = unsafe {
        if GetVolumePathNameW(path.as_ptr(), root.as_mut_ptr(), 32_768) == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        let found = GetVolumeInformationW(
            root.as_ptr(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            null_mut(),
            name.as_mut_ptr(),
            261,
        );
        if found == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        GetDriveTypeW(root.as_ptr())
    };
    let name: Vec<u16> = name.into_iter().take_while(|unit| *unit != 0).collect();
    Ok(FileSystem {
        name: String::from_utf16_lossy(&name),
        network: drive == DRIVE_REMOTE,
    })
}
