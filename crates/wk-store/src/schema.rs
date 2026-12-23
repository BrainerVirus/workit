//! The migrations and what an older or newer build may do with the file.

use rusqlite::{Connection, OptionalExtension};

/// What a migration does to a build that does not know it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    /// Only adds tables, columns or indexes such a build never reads; it goes
    /// on reading and writing the file correctly.
    Additive,
    /// Anything else. Such a build refuses the file.
    Breaking,
}

/// One step forward; there is none back.
#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub change: Change,
    pub sql: &'static str,
}

/// Entry `n` makes version `n + 1`.
pub const MIGRATIONS: &[Migration] = &[Migration {
    change: Change::Breaking,
    sql: include_str!("schema/v1.sql"),
}];

/// The versions a file says it has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Versions {
    /// The newest migration it has had; 0 for an empty database.
    pub schema: usize,
    /// The oldest build, by its own schema version, that may write it.
    pub compat: usize,
}

impl Versions {
    /// What a file has after all of `migrations`.
    #[must_use]
    pub fn after(migrations: &[Migration]) -> Self {
        let breaking = migrations
            .iter()
            .rposition(|step| step.change == Change::Breaking);
        Self {
            schema: migrations.len(),
            compat: breaking.map_or(migrations.len().min(1), |at| at + 1),
        }
    }

    /// Whether a build that knows `known` migrations may use the file.
    #[must_use]
    pub fn usable_by(self, known: usize) -> bool {
        self.schema <= known || self.compat <= known
    }

    /// Reads them without writing. `None`: a database, but not Workit's.
    ///
    /// # Errors
    /// When the file cannot be read as a database.
    pub fn read(db: &Connection) -> rusqlite::Result<Option<Self>> {
        let (tables, meta): (i64, i64) = db.query_row(
            "SELECT count(*), count(*) FILTER (WHERE type = 'table' AND name = 'meta')
             FROM sqlite_schema",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if tables == 0 {
            return Ok(Some(Self {
                schema: 0,
                compat: 0,
            }));
        }
        if meta == 0 {
            return Ok(None);
        }
        let value = |key: &str| -> rusqlite::Result<Option<usize>> {
            let text: Option<String> = db
                .query_row(
                    "SELECT CAST(value AS TEXT) FROM meta WHERE key = ?1",
                    [key],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(text.and_then(|text| text.parse().ok()))
        };
        Ok(value("schema_version")?
            .zip(value("compat_version")?)
            .filter(|(schema, _)| *schema > 0)
            .map(|(schema, compat)| Self { schema, compat }))
    }
}

/// Runs what `db` lacks and records the versions; inside the caller's
/// transaction. A newer file that is still usable keeps its versions.
pub(crate) fn migrate(
    db: &Connection,
    from: Versions,
    migrations: &[Migration],
) -> rusqlite::Result<()> {
    let missing = migrations.get(from.schema..).unwrap_or_default();
    if missing.is_empty() {
        return Ok(());
    }
    for step in missing {
        db.execute_batch(step.sql)?;
    }
    let now = Versions::after(migrations);
    for (key, value) in [
        ("schema_version", now.schema),
        ("compat_version", now.compat),
    ] {
        db.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            (key, value.to_string()),
        )?;
    }
    Ok(())
}
