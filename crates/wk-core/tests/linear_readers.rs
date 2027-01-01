//! The binary's readers take a time in step with the command's length, as the TypeScript
//! ones do (`test/workit-core/hooks/linear-readers.test.ts`). Measured by the thread's own CPU time at two
//! sizes, so a busy machine does not matter; only Linux tells it without a library.
#![cfg(target_os = "linux")]

use wk_core::hook::prefilter::maybe_gated;
use wk_core::hook::shell_read::read_shell;
use wk_core::hook::shell_words::{SegmentOptions, ShellDialect, segments_of};

const SIZE: usize = 16_000;
const GROWTH: usize = 4;

/// Nanoseconds this thread has run, or nothing where the kernel does not count them.
fn cpu_ns() -> Option<u64> {
    std::fs::read_to_string("/proc/thread-self/schedstat")
        .ok()?
        .split(' ')
        .next()?
        .parse()
        .ok()
}

/// A command's start, and what it then says again and again.
type Shape = (fn(&str), &'static str, &'static str);

fn filled((_, start, part): Shape, size: usize) -> String {
    format!("{start}{}", part.repeat(size / part.len()))
}

/// The least of three readings of `command`.
fn reading(read: fn(&str), command: &str) -> Option<u64> {
    (0..3)
        .map(|_| {
            let before = cpu_ns()?;
            read(command);
            Some(cpu_ns()?.saturating_sub(before))
        })
        .min()?
}

fn tokenized(command: &str) {
    let segments = segments_of(command, ShellDialect::Posix, SegmentOptions::default());
    assert!(
        segments
            .iter()
            .all(|segment| segment.unanalyzable.is_none())
    );
}

fn judged(command: &str) {
    let _ = read_shell(command, "/home/u", &[]);
}

fn gated(command: &str) {
    let _ = maybe_gated(command);
}

#[test]
fn given_a_command_four_times_as_long_when_read_then_the_work_grows_about_as_much() {
    let shapes: [Shape; 6] = [
        (tokenized, "echo ", "'a' "),
        (tokenized, "env ", "A='1' "),
        (tokenized, "", "cat <<E\na\nE\n"),
        (judged, "echo ", "'a' "),
        (judged, "", "cat <<'E'\na\nE\n"),
        (gated, "echo ", "1"),
    ];
    for shape in shapes {
        let small = reading(shape.0, &filled(shape, SIZE));
        let large = reading(shape.0, &filled(shape, SIZE * GROWTH));
        let (Some(small), Some(large)) = (small, large) else {
            return;
        };
        // A reader that starts again at each word takes sixteen times; below 2 ms only noise is measured.
        let most = small.max(2_000_000) * 10;
        assert!(
            large < most,
            "many {:?}: {small} ns, then {large} ns",
            shape.2
        );
    }
}
