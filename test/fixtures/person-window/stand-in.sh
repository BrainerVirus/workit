#!/bin/sh
# Stands in for zenity, kdialog, osascript and PowerShell: keeps what it was
# asked, one argument per record, and ends as the file beside it says
# (test/shared/person-window.ts). It gets no variable of the caller, as the real
# programs do not.
asked=/dev/null stdout='' stderr='' sleep='' status=0
. "$0.says"
{ printf '%s\0' "$@"; printf '%s\0' "${WORKIT_WINDOW_TEXT:-}"; } > "$asked.part"
env > "$asked.env"
mv "$asked.part" "$asked"
if [ -n "$sleep" ]; then exec sleep "$sleep"; fi
printf '%s' "$stdout"
printf '%s' "$stderr" >&2
exit "$status"
