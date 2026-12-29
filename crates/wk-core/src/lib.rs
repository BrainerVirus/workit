//! Workit's rules without I/O: every function takes what it needs as a value,
//! so one set of tests holds on every system.
#![forbid(unsafe_code)]

pub mod filesystem;
pub mod forge;
pub mod hook;
pub mod remote;
pub mod sha256;
pub mod sqlite;
pub mod store_dir;
