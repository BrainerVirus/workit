#!/bin/sh
# run-node.sh <script> [arguments…]: starts a script of this plugin where the app has no `node`
# on its PATH. The desktop app takes the PATH of the login shell; when that shell has none, or
# answers too late, hooks.json comes here. The order is that of node-resolve.mjs: $WORKIT_NODE,
# the node that `workit setup` recorded, the newest one of a version manager; then `agy-node`,
# the desktop app's own. With none it says so where the app and `workit doctor` can see it.
# hooks.json also comes here after a `node` that ran and failed: its payload is read by then.
if command -v node >/dev/null 2>&1; then
  printf '{}\n'
  exit 0
fi
# The state dir as core/workit-paths.mjs resolves it (STATE_DIR_SH; a test holds it verbatim).
workit_state_dir() {
  if [ -n "${WORKIT_STATE_DIR:-}" ]; then printf '%s\n' "$WORKIT_STATE_DIR"; return; fi
  case "${XDG_STATE_HOME:-}" in /*) printf '%s\n' "$XDG_STATE_HOME/workit"; return ;; esac
  case "$(uname -s 2>/dev/null)" in
    MINGW*|MSYS*|CYGWIN*) printf '%s\n' "${LOCALAPPDATA:-$HOME/AppData/Local}/workit" ;;
    *) printf '%s\n' "$HOME/.local/state/workit" ;;
  esac
}
floor=24
state=$(workit_state_dir)
found=""
if [ -n "${WORKIT_NODE:-}" ] && [ -x "$WORKIT_NODE" ]; then found="$WORKIT_NODE"; fi
if [ -z "$found" ]; then
  recorded=$(sed -n 's/.*"path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$state/node.json" 2>/dev/null | head -n 1)
  version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"v\{0,1\}\([0-9]*\).*/\1/p' "$state/node.json" 2>/dev/null | head -n 1)
  if [ -n "$recorded" ] && [ -x "$recorded" ] && [ "${version:-0}" -ge "$floor" ]; then
    found="$recorded"
  fi
fi
if [ -z "$found" ]; then
  found=$(
    for spec in \
      "${FNM_DIR:-$HOME/.local/share/fnm}/node-versions|installation/bin/node" \
      "$HOME/Library/Application Support/fnm/node-versions|installation/bin/node" \
      "${NVM_DIR:-$HOME/.nvm}/versions/node|bin/node" \
      "${VOLTA_HOME:-$HOME/.volta}/tools/image/node|bin/node" \
      "${MISE_DATA_DIR:-$HOME/.local/share/mise}/installs/node|bin/node" \
      "${ASDF_DATA_DIR:-$HOME/.asdf}/installs/nodejs|bin/node"; do
      for dir in "${spec%%|*}"/*; do
        name=${dir##*/}
        name=${name#v}
        case "${name%%.*}" in ''|*[!0-9]*) continue ;; esac
        if [ "${name%%.*}" -ge "$floor" ] && [ -x "$dir/${spec#*|}" ]; then
          printf '%s %s\n' "$name" "$dir/${spec#*|}"
        fi
      done
    done | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 | sed 's/^[^ ]* //'
  )
fi
if [ -z "$found" ]; then found=$(command -v agy-node 2>/dev/null); fi
if [ -n "$found" ]; then exec "$found" "$@"; fi

cause="no Node $floor or newer was found: none on the PATH of the app, none recorded by workit setup"
printf '[workit] Antigravity hook unavailable: %s\n' "$cause" >&2
event=$(sed -n 's/.*"hookEventName"[[:space:]]*:[[:space:]]*"\([A-Za-z]*\)".*/\1/p' | head -n 1)
host=antigravity_cli
if [ -n "${T3CODE_THREAD_ID:-}" ]; then host=antigravity_t3; fi
# The failure row of workit-core hooks/hook-runs.ts, which `workit doctor` (hook_runs) reads.
row="$state/hook-runs/${host}__${event:-unknown}__failed.json"
count=$(sed -n 's/.*"count":\([0-9]*\).*/\1/p' "$row" 2>/dev/null | head -n 1)
mkdir -p "$state/hook-runs" 2>/dev/null &&
  printf '{"host":"%s","event":"%s","at":"%s","count":%s,"failure":"%s"}' \
    "$host" "${event:-unknown}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$((${count:-0} + 1))" "$cause" \
    2>/dev/null >"$row"
case "$event" in
  SessionStart | PreInvocation)
    text="Workit hooks are off: $cause. Branch policy, task context and verifier sessions are off until one is. Install Node $floor, run workit setup in a terminal, then start the app again; workit doctor shows it."
    printf '{"injectSteps":[{"systemMessage":{"systemMessage":"%s","metadata":{"user_markdown":"%s"}}}]}\n' "$text" "$text"
    ;;
  *) printf '{}\n' ;;
esac
