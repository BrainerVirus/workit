#!/bin/sh
# Stands in for zenity, kdialog, osascript and PowerShell: keeps what it was
# asked, one argument per record, and ends as STAND_IN_* says.
{ printf '%s\0' "$@"; printf '%s\0' "${WORKIT_WINDOW_TEXT:-}"; } > "$STAND_IN_ASKED"
if [ -n "${STAND_IN_SLEEP:-}" ]; then exec sleep "$STAND_IN_SLEEP"; fi
printf '%s' "${STAND_IN_STDOUT:-}"
printf '%s' "${STAND_IN_STDERR:-}" >&2
exit "${STAND_IN_EXIT:-0}"
