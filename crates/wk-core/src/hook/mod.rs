//! Pure hook input guards and pre-filter rules (#1254).
//!
//! No I/O and no external dependencies: every function operates on values so
//! the same tests hold on Linux, macOS, Windows and (later) WebAssembly.

pub mod delivery_verbs;
pub mod limits;
pub mod prefilter;
pub mod raw_git;
pub mod shell_judge;
pub mod shell_read;
pub mod shell_words;
pub mod shell_wrappers;
