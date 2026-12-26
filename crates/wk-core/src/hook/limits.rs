//! Pre-parse safety caps for hook stdin payloads (#1254): raw byte length and
//! JSON nesting depth are bounded before a JSON parser allocates anything.

use std::fmt;

/// Default maximum raw hook payload size (512 KiB).
pub const DEFAULT_MAX_INPUT_BYTES: usize = 512 * 1024;

/// Default maximum JSON container nesting depth (`{` / `[`).
pub const DEFAULT_MAX_JSON_DEPTH: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputRejection {
    TooLarge { limit: usize },
    TooDeep { limit: usize },
}

impl InputRejection {
    #[must_use]
    pub const fn reason(self) -> &'static str {
        match self {
            Self::TooLarge { .. } => "input_too_large",
            Self::TooDeep { .. } => "input_too_deep",
        }
    }
}

impl fmt::Display for InputRejection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge { limit } => {
                write!(f, "hook input exceeds the {limit}-byte limit")
            }
            Self::TooDeep { limit } => {
                write!(f, "hook input exceeds the JSON nesting limit of {limit}")
            }
        }
    }
}

impl std::error::Error for InputRejection {}

/// Checks byte length and JSON container nesting depth in a single O(n) pass
/// with O(1) stack and zero heap allocation.
///
/// Brackets inside JSON string literals (respecting `\"` and `\\` escapes) do
/// not count toward nesting depth. Syntax errors other than exceeding the caps
/// are left to the JSON parser so fail-open invalid-JSON handling stays intact.
///
/// # Errors
/// Returns [`InputRejection::TooLarge`] when `bytes.len() > max_bytes`, or
/// [`InputRejection::TooDeep`] when unquoted `{` / `[` nesting exceeds
/// `max_depth`.
pub fn check_json_limits(
    bytes: &[u8],
    max_bytes: usize,
    max_depth: usize,
) -> Result<(), InputRejection> {
    if bytes.len() > max_bytes {
        return Err(InputRejection::TooLarge { limit: max_bytes });
    }
    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;

    for &byte in bytes {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' | b'[' => {
                depth += 1;
                if depth > max_depth {
                    return Err(InputRejection::TooDeep { limit: max_depth });
                }
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn given_payload_within_limits_when_checked_then_it_passes() {
        let payload = br#"{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"ls -la"}}"#;
        assert_eq!(
            check_json_limits(payload, DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_JSON_DEPTH),
            Ok(())
        );
    }

    #[test]
    fn given_payload_over_byte_limit_when_checked_then_it_is_rejected_as_too_large() {
        let payload = vec![b' '; 129];
        assert_eq!(
            check_json_limits(&payload, 128, DEFAULT_MAX_JSON_DEPTH),
            Err(InputRejection::TooLarge { limit: 128 })
        );
        let exact = vec![b' '; 128];
        assert_eq!(
            check_json_limits(&exact, 128, DEFAULT_MAX_JSON_DEPTH),
            Ok(())
        );
    }

    #[test]
    fn given_deeply_nested_json_when_checked_then_it_is_rejected_as_too_deep() {
        let mut deep = vec![b'['; 65];
        deep.extend(vec![b']'; 65]);
        assert_eq!(
            check_json_limits(&deep, DEFAULT_MAX_INPUT_BYTES, 64),
            Err(InputRejection::TooDeep { limit: 64 })
        );

        let mut exact = vec![b'['; 64];
        exact.extend(vec![b']'; 64]);
        assert_eq!(
            check_json_limits(&exact, DEFAULT_MAX_INPUT_BYTES, 64),
            Ok(())
        );
    }

    #[test]
    fn given_brackets_inside_strings_and_escapes_when_checked_then_they_do_not_count_as_nesting() {
        let payload = br#"{"cmd":"echo \"[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[\\\\\"{{{"}"#;
        assert_eq!(
            check_json_limits(payload, DEFAULT_MAX_INPUT_BYTES, 2),
            Ok(())
        );
    }

    #[test]
    fn given_sequential_siblings_when_checked_then_depth_resets_after_closing() {
        let payload = br#"{"a":[1,2],"b":{"c":[3]},"d":{"e":4}}"#;
        assert_eq!(
            check_json_limits(payload, DEFAULT_MAX_INPUT_BYTES, 3),
            Ok(())
        );
        assert_eq!(
            check_json_limits(payload, DEFAULT_MAX_INPUT_BYTES, 2),
            Err(InputRejection::TooDeep { limit: 2 })
        );
    }
}
