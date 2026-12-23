//! Which SQLite may write the store.

/// 3.51.3, the first release without the WAL-reset corruption
/// (<https://sqlite.org/wal.html>), as `sqlite3_libversion_number` writes it.
pub const MIN_VERSION_NUMBER: i32 = 3_051_003;

/// Whether this SQLite may open the store for writing.
#[must_use]
pub fn may_write_store(version_number: i32) -> bool {
    version_number >= MIN_VERSION_NUMBER
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_the_releases_with_the_wal_reset_bug() {
        assert!(!may_write_store(3_050_002));
        assert!(!may_write_store(3_051_002));
        assert!(may_write_store(3_051_003));
        assert!(may_write_store(3_055_000));
    }
}
