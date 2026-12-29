//! Workit's per-user store: `<data>/workit/store/workit.db`, one SQLite
//! database for every repository of a user (docs/specs/store.md). Nothing in
//! the product opens it yet.

pub mod account_home;
mod backup;
mod error;
pub mod filesystem;
mod folder;
pub mod identity;
pub mod import;
pub mod inspect;
pub mod journal;
mod open;
pub mod query;
pub mod schema;

pub use error::{StoreError, Why};
pub use open::{Store, open_read_only};

type Failure = Box<dyn std::error::Error>;
