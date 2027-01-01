#!/bin/sh
# start.sh <claude-code|codex|antigravity> [mcp]: starts a hook of this plugin, or its MCP server,
# on a system that may have no Node. The three plugins hold the same file (a test compares them).
#
# A hook asks, in this order, and the first that can judge the call answers:
#   1. the Rust binary, which answers the calls nobody has anything to say about;
#   2. the compiled program, where it is on (docs/agents/compiled.md);
#   3. Node: the one on the PATH, $WORKIT_NODE, the one `workit setup` recorded, the newest of a
#      version manager, and Antigravity's own;
#   4. the program of another version, with its own code for the whole call: this plugin only says
#      which host it is for.
# When none can: with the program off the hooks are off, as they always were without a Node, and
# the session is told. With it on, a tool call is refused where Workit itself was installed, since
# nobody judged it; with a plugin alone the hooks are off there too (wk_refuses).
# On Windows Claude Code does not come here, and for the others Node goes first and alone.
# The hooks files start it through `env -u`, without the variables that change how a shell itself
# reads a file. Every name here starts with wk_.
# macOS reads it with bash 3.2, which ends $( ) at the `)` of a case pattern without its `(`, and
# takes an apostrophe of a comment in there for a quote.

# This file works alike in every environment: with no function, and none of its own names, from
# outside, with the tools of the system first. A new variable here belongs in the lists below (a test
# compares them). What no hook needs is taken away before a hook asks anyone ("A hook").
unset -f cat command date echo env head id kill mkdir node printf read sed set sleep sort tail test
unset -f uname unset wait
case ${BASH_VERSION:-} in
  # These take a name like this one away only while they do not keep to POSIX.
  3.* | 4.*) if (set +o posix) 2>/dev/null; then set +o posix && unset -f [ && set -o posix; fi ;;
  *) unset -f [ ;;
esac
unset FUNCNEST IFS TMOUT WORKIT_HOOK_ASKED WORKIT_HOOK_REEXEC WORKIT_PROGRAM_ASKED
unset WORKIT_PROGRAM_STARTED
unset wk_again wk_answered wk_asked wk_began wk_both wk_cause wk_child wk_count wk_dir wk_end wk_event
unset wk_failed wk_file wk_flag wk_floor wk_found wk_given wk_home wk_host wk_host_path wk_id
unset wk_install wk_key wk_label wk_left wk_limit wk_line wk_major wk_name wk_native wk_newest
unset wk_other wk_out wk_own wk_packages wk_path wk_payload wk_program wk_record wk_rest wk_root wk_script
unset wk_secs wk_sleep wk_spec wk_spent wk_state wk_target wk_targets wk_text wk_user wk_v
unset wk_tools_path wk_watch wk_what
# The time zone by its name, not by a file, which may never end: before any command reads it.
case ${TZ:-} in :* | /* | *..*) unset TZ ;; esac
wk_host_path=${PATH:-/usr/bin:/bin}
# For what is started here: the PATH as it came, and then the system's own tools, for a `git`.
wk_tools_path=$wk_host_path:/usr/bin:/bin
PATH=/usr/bin:/bin${PATH:+:$PATH}

# wk_which <name>: where the PATH of the host has it.
wk_which() { (PATH=$wk_host_path && command -v "$1") 2>/dev/null; }

wk_host=$1
wk_what=${2:-hook}
case $0 in */bin/*) wk_root=${0%/bin/*} ;; *) wk_root=. ;; esac
# What only Workit's own tests set counts only in its checkout: TEST_VARIABLES of program-bin.mjs.
if [ ! -f "$wk_root/../workit-core/src/hooks/index.ts" ]; then
  unset WORKIT_HOOK_DEADLINE_MS WORKIT_HOOK_NODE_VERSION WORKIT_NATIVE_BIN WORKIT_PROGRAM_BIN
fi
# The seconds after which the program gives way to Node, within the time the host waits.
wk_limit=16
case $wk_host in
  claude-code)
    wk_label=claude_code wk_name="Claude Code" wk_limit=8 wk_what=hook
    wk_script=$wk_root/bin/workit-hook.mjs
    ;;
  codex)
    wk_label=codex_cli wk_name=Codex
    if [ "${CODEX_INTERNAL_ORIGINATOR_OVERRIDE:-}" = "Codex Desktop" ] ||
      [ -n "${CODEX_ELECTRON_RESOURCES_PATH:-}" ]; then wk_label=codex_desktop; fi
    wk_script=$wk_root/dist/workit-hook.js
    ;;
  *)
    wk_label=antigravity_cli wk_name=Antigravity
    if [ -n "${T3CODE_THREAD_ID:-}" ]; then wk_label=antigravity_t3; fi
    wk_script=$wk_root/dist/workit-hook.js
    ;;
esac

# On Windows Antigravity's hooks.json goes on with `node` itself, which still has the payload. The
# others have nothing behind this file.
if [ "$wk_name:${OS:-}" = Antigravity:Windows_NT ]; then
  case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) if wk_which node >/dev/null; then exit 1; fi ;; esac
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

# Without $HOME, the account's own, as os.homedir() finds it.
wk_home=${HOME:-}
if [ -z "$wk_home" ]; then
  wk_user=$(id -un 2>/dev/null)
  case $wk_user in '' | *[!A-Za-z0-9._-]*) ;; *) eval "wk_home=~$wk_user" ;; esac
fi
# The Workit-owned install (core/cli-locate.ts installRoot).
case "${XDG_DATA_HOME:-}" in /*) wk_install=$XDG_DATA_HOME/workit ;; *) wk_install=$wk_home/.local/share/workit ;; esac
wk_install=${WORKIT_INSTALL_ROOT:-$wk_install}
wk_packages=$wk_install/current/node_modules/@workit-dev

# wk_wait <seconds>: how the last background process ended; past the limit it is killed (137).
# The clock holds no file of the host: a `sleep` left over would keep the host waiting.
wk_wait() {
  wk_child=$!
  (
    wk_sleep=
    trap 'kill $wk_sleep; exit' TERM
    sleep "$1" &
    wk_sleep=$!
    wait $wk_sleep && kill -9 $wk_child
  ) </dev/null >/dev/null 2>&1 3>&- 4>&- &
  wk_watch=$!
  wait $wk_child
  wk_end=$?
  kill $wk_watch
  return $wk_end
}

# wk_ask <seconds> <command…>: gives it the payload, keeps what it prints in $wk_out and passes on
# its own words; what the shell says when it crashes goes nowhere. Both are read up to a last line
# that is written when it has ended, not up to the end of the pipe: a process that it left behind
# can hold that open for as long as it likes.
wk_ask() {
  wk_secs=$1
  shift
  wk_out=$(
    exec 5>&2 2>/dev/null
    {
      {
        printf '%s' "$wk_payload" | PATH=$wk_tools_path "$@" 2>&4 3>&- 4>&- &
        wk_wait "$wk_secs"
        wk_end=$?
        printf '\nwk-ended %s\n' "$wk_end" >&4
        printf '\nwk-ended %s\n' "$wk_end"
      } 4>&1 >&3 5>&- | while IFS= read -r wk_line; do
        case $wk_line in ('wk-ended '*) exit ;; (?*) printf '%s\n' "$wk_line" >&5 ;; esac
      done 3>&-
    } 3>&1 | while IFS= read -r wk_line; do
      case $wk_line in ('wk-ended '*) exit "${wk_line#wk-ended }" ;; esac
      printf '%s\n' "$wk_line"
    done
  )
}

# wk_row <event> <cause>: a failure row of workit-core hooks/hook-runs.ts, which doctor reads.
wk_row() {
  if [ -z "${HOME:-}" ]; then HOME=$wk_home; fi
  wk_state=$(workit_state_dir)
  wk_file=$wk_state/hook-runs/${wk_label}__$1__failed.json
  if [ -e "$wk_file" ] && [ ! -f "$wk_file" ]; then return; fi
  wk_count=$(sed -n 's/.*"count":\([0-9]*\).*/\1/p' "$wk_file" 2>/dev/null | head -n 1)
  # A number that no shell counts with ends the shell.
  case $wk_count in 0* | ?????????*) wk_count=0 ;; esac
  wk_cause=$2
  case $wk_cause in *[\"\\]*) wk_cause="the path holds a character that is not written here" ;; esac
  mkdir -p "$wk_state/hook-runs" 2>/dev/null &&
    { printf '{"host":"%s","event":"%s","at":"%s","count":%s,"failure":"%s"}' \
      "$wk_label" "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$((${wk_count:-0} + 1))" "$wk_cause" \
      >"$wk_file"; } 2>/dev/null
}

# wk_ended <status>: the same in words.
wk_ended() {
  if [ "$1" -gt 128 ]; then printf 'was stopped by signal %s' "$(($1 - 128))"; else printf 'exited %s' "$1"; fi
}

# wk_says <text>: whether the payload holds it. Inside a JSON string a quote is escaped, so a
# quoted word is found only where the host wrote it, or a tool's input has it as a value.
wk_says() {
  case $wk_payload in *"$1"*) return 0 ;; esac
  return 1
}
# Claude Code reads what these print as plain words, or as nothing to say.
wk_compacts() { wk_says '"PreCompact"' || wk_says '"PostCompact"'; }

# --- 2. The compiled program ---------------------------------------------------------------------
# PROGRAM_TARGETS of core/program-bin.mjs (a test compares them), and its two other constants.
wk_targets="linux-x64 linux-arm64 darwin-arm64 darwin-x64"
wk_answered=90
wk_program=
# Bun reads these before any code of the program, the options of its engine by any name that starts so.
unset BUN_OPTIONS BUN_BE_BUN
case $(export -p) in
  *JSC_*)
    for wk_v in $(env | sed -n -e 's/^\(BUN_JSC_[A-Za-z0-9_]*\)=.*/\1/p' -e 's/^\(JSC_[A-Za-z0-9_]*\)=.*/\1/p'); do
      unset "$wk_v"
    done
    ;;
esac

# Whether the program is on for <system>: programOn() of core/program-bin.mjs.
wk_on() {
  wk_flag=${WORKIT_PROGRAM:-}
  wk_flag=${wk_flag# }
  case ${wk_flag% } in
    0 | [Ff][Aa][Ll][Ss][Ee] | [Oo][Ff][Ff] | [Nn][Oo]) return 1 ;;
    1 | [Tt][Rr][Uu][Ee] | [Oo][Nn] | [Yy][Ee][Ss]) return 0 ;;
  esac
  if [ -z "$wk_targets" ]; then return 1; fi
  wk_target=$1
  if [ -z "$wk_target" ]; then
    case "$(uname -s)" in Linux) wk_target=linux ;; Darwin) wk_target=darwin ;; *) return 1 ;; esac
    case "$(uname -m)" in x86_64 | amd64) wk_target=$wk_target-x64 ;; *) wk_target=$wk_target-arm64 ;; esac
  fi
  case " $wk_targets " in *" $wk_target "*) return 0 ;; esac
  return 1
}

# wk_version <package.json>
wk_version() {
  wk_found=
  if [ ! -f "$1" ] || [ ! -r "$1" ]; then return 1; fi
  while IFS= read -r wk_line || [ -n "$wk_line" ]; do
    case $wk_line in
      *'"version"'*)
        wk_found=${wk_line#*\"version\"}
        wk_found=${wk_found#*\"}
        wk_found=${wk_found%%\"*}
        return 0
        ;;
    esac
  done <"$1"
  return 1
}

# The program to start in $wk_program: one of this plugin's own version, of the install or of a
# version that it kept, for the sessions that were open at an upgrade.
wk_find_program() {
  if [ -n "${WORKIT_PROGRAM_BIN:-}" ]; then
    if ! wk_on ''; then return 1; fi
    wk_program=$WORKIT_PROGRAM_BIN
    return 0
  fi
  wk_version "$wk_root/package.json"
  wk_own=$wk_found
  for wk_dir in "$wk_packages"/program-* "$wk_install"/versions/*/node_modules/@workit-dev/program-*; do
    if [ ! -f "$wk_dir/bin/workit-program" ] || ! wk_on "${wk_dir##*/program-}"; then continue; fi
    if wk_version "$wk_dir/package.json" && [ "$wk_found" = "$wk_own" ]; then
      wk_program=$wk_dir/bin/workit-program
      return 0
    fi
  done
  return 1
}

# wk_newest_of <folder…>: the version of the newest program in them, and its folder.
wk_newest_of() {
  for wk_dir in "$@"; do
    if [ -f "$wk_dir/bin/workit-program" ] && wk_on "${wk_dir##*/program-}" &&
      wk_version "$wk_dir/package.json"; then printf '%s %s\n' "$wk_found" "$wk_dir"; fi
  done | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1
}

# The program of another version in $wk_program, and its version in $wk_other: that of the install,
# else the newest that it kept.
wk_find_other() {
  wk_other=$(wk_newest_of "$wk_packages"/program-*)
  if [ -z "$wk_other" ]; then
    wk_other=$(wk_newest_of "$wk_install"/versions/*/node_modules/@workit-dev/program-*)
  fi
  if [ -z "$wk_other" ]; then return 1; fi
  wk_program=${wk_other#* }/bin/workit-program
  wk_other=${wk_other%% *}
  wk_version "$wk_root/package.json"
  wk_own=$wk_found
}

# --- 3. Node -------------------------------------------------------------------------------------
# wk_nodes <function>: calls it with one Node after the other, in the order of node-resolve.mjs.
wk_floor=24
wk_nodes() {
  "$1" "$(wk_which node)"
  "$1" "${WORKIT_NODE:-}"
  wk_record=$(HOME=$wk_home; workit_state_dir)/node.json
  wk_path=$(sed -n 's/.*"path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$wk_record" 2>/dev/null | head -n 1)
  wk_major=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"v\{0,1\}\([0-9]*\).*/\1/p' "$wk_record" 2>/dev/null | head -n 1)
  if [ "${wk_major:-0}" -ge "$wk_floor" ]; then "$1" "$wk_path"; fi
  wk_newest=$(
    for wk_spec in \
      "${FNM_DIR:-$wk_home/.local/share/fnm}/node-versions|installation/bin/node" \
      "$wk_home/Library/Application Support/fnm/node-versions|installation/bin/node" \
      "${NVM_DIR:-$wk_home/.nvm}/versions/node|bin/node" \
      "${VOLTA_HOME:-$wk_home/.volta}/tools/image/node|bin/node" \
      "${MISE_DATA_DIR:-$wk_home/.local/share/mise}/installs/node|bin/node" \
      "${ASDF_DATA_DIR:-$wk_home/.asdf}/installs/nodejs|bin/node"; do
      for wk_dir in "${wk_spec%%|*}"/*; do
        wk_v=${wk_dir##*/}
        wk_v=${wk_v#v}
        case "${wk_v%%.*}" in ('' | *[!0-9]*) continue ;; esac
        if [ "${wk_v%%.*}" -ge "$wk_floor" ] && [ -x "$wk_dir/${wk_spec#*|}" ]; then
          printf '%s %s\n' "$wk_v" "$wk_dir/${wk_spec#*|}"
        fi
      done
    done | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 | sed 's/^[^ ]* //'
  )
  "$1" "$wk_newest"
  if [ "$wk_label" = antigravity_cli ] || [ "$wk_label" = antigravity_t3 ]; then
    "$1" "$(wk_which agy-node)"
  fi
}

# --- The MCP server: its stdin is the conversation, so one process is chosen and becomes it. ------
if [ "$wk_what" = mcp ]; then
  if wk_find_program; then
    wk_payload=
    wk_ask 10 "$wk_program" --program-version 2>/dev/null
    wk_version "$wk_root/package.json"
    # One of another version refuses this plugin's files, and nothing could follow it.
    if [ "$wk_out" = "workit-program $wk_found" ]; then
      PATH=$wk_tools_path
      exec "$wk_program" "$wk_root/dist/launch-mcp.js"
    fi
    printf '[workit] the compiled program %s does not start, or is not of version %s; Node runs the MCP server\n' \
      "$wk_program" "$wk_found" >&2
  fi
  wk_serve() {
    if [ -x "$1" ] && PATH=$wk_tools_path "$1" -v >/dev/null 2>&1 </dev/null; then
      PATH=$wk_tools_path
      exec "$1" "$wk_root/bin/launch-mcp.mjs"
    fi
  }
  wk_nodes wk_serve
  if wk_find_other; then
    wk_ask 10 "$wk_program" --program-version 2>/dev/null
    if [ "$wk_out" = "workit-program $wk_other" ]; then
      printf '[workit] this plugin is %s, the installed Workit is %s: run workit upgrade\n' \
        "$wk_own" "$wk_other" >&2
      PATH=$wk_tools_path
      exec "$wk_program" --for-plugin "$wk_host" mcp "$wk_root"
    fi
  fi
  wk_cause="no Node $wk_floor or newer was found; run \`workit setup\` in a terminal"
  if wk_on ''; then wk_cause="neither Workit's own program nor a Node $wk_floor or newer starts"; fi
  printf '[workit] %s MCP server unavailable: %s\n' "$wk_name" "$wk_cause" >&2
  exit 1
fi

# --- A hook ----------------------------------------------------------------------------------------
# No hook needs these: its texts are in no language of LANG, and it asks no network through Node.
# What a person set for the network (proxies, NODE_EXTRA_CA_CERTS) goes on to git and gh.
unset GLIBC_TUNABLES LANG LC_ALL LC_MESSAGES MALLOC_TOP_PAD_ NODE_CHANNEL_FD NODE_OPTIONS NODE_PATH
unset NODE_COMPILE_CACHE NODE_USE_ENV_PROXY NODE_V8_COVERAGE OPENSSL_CONF TZDIR

# The hook's own deadline, in whole seconds, where it is a shorter one than this.
case ${WORKIT_HOOK_DEADLINE_MS:-} in
  '' | 0* | *[!0-9]* | ??????*) ;;
  *)
    wk_given=$(((WORKIT_HOOK_DEADLINE_MS + 999) / 1000))
    if [ "$wk_given" -lt "$wk_limit" ]; then wk_limit=$wk_given; fi
    ;;
esac

# Whether a tool call that nobody judged is refused: where the program is on, and Workit has an
# install of its own or had one with the program in it. The CLI then left `issued-install` in the
# state dir, which the registry guard keeps from agents as all of `issued*`. A variable can only add
# a place to look in.
wk_refuses() {
  if ! wk_on ''; then return 1; fi
  if [ -n "$wk_program" ]; then return 0; fi
  for wk_dir in "$wk_install" "$wk_home/.local/share/workit"; do
    if [ -L "$wk_dir/current" ]; then return 0; fi
  done
  for wk_dir in "$(HOME=$wk_home; workit_state_dir)" \
    "$(HOME=$wk_home WORKIT_STATE_DIR='' XDG_STATE_HOME=''; workit_state_dir)"; do
    if [ -e "$wk_dir/issued-install" ]; then return 0; fi
  done
  return 1
}

# wk_refuse <reason>: the answer that stops a tool call.
wk_refuse() {
  if [ "$wk_name" = Antigravity ]; then
    printf '{"decision":"deny","reason":"%s"}\n' "$1"
  else
    printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$1"
  fi
}

# wk_give_up <cause> <what to do>: the answer of a hook that nobody judged.
wk_give_up() {
  printf '[workit] %s hook unavailable: %s\n' "$wk_name" "$1" >&2
  wk_event=unknown
  for wk_key in hook_event_name hookEventName; do
    if wk_says "\"$wk_key\""; then
      wk_event=${wk_payload#*"\"$wk_key\""}
      wk_event=${wk_event#*\"}
      wk_event=${wk_event%%\"*}
      break
    fi
  done
  case $wk_event in '' | *[!A-Za-z]*) wk_event=unknown ;; esac
  wk_row "$wk_event" "$1"
  if wk_says '"PreToolUse"' && wk_refuses; then
    wk_refuse "workit: nobody judged this call, so it does not run: $1. Ask the person: $2"
    exit 0
  fi
  wk_text="Workit hooks are off: $1. Branch policy, task context and verifier sessions are off until one runs. $2"
  case $wk_name:$wk_event in
    Antigravity:SessionStart | Antigravity:PreInvocation)
      printf '{"injectSteps":[{"systemMessage":{"systemMessage":"%s","metadata":{"user_markdown":"%s"}}}]}\n' "$wk_text" "$wk_text"
      ;;
    *:SessionStart | *:UserPromptSubmit | *:SubagentStart)
      printf '{"systemMessage":"%s","hookSpecificOutput":{"hookEventName":"%s","additionalContext":"%s"}}\n' "$wk_text" "$wk_event" "$wk_text"
      ;;
    *:PreCompact | *:PostCompact) ;;
    *) printf '{}\n' ;;
  esac
  exit 0
}

exec 3<&0
wk_payload=$(
  exec 2>/dev/null
  cat <&3 3<&- &
  wk_wait "$wk_limit"
)
case $? in
  0) ;;
  137)
    printf '[workit] workit context skipped: host under load (the call did not arrive within %s s)\n' "$wk_limit" >&2
    wk_state=$(HOME=$wk_home; workit_state_dir)
    mkdir -p "$wk_state" 2>/dev/null &&
      { printf '{"at":"%s","host":"%s","event":null,"outcome":"skip","stage":"input","elapsedMs":%s}\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$wk_label" "$((wk_limit * 1000))" >>"$wk_state/hook-skips.jsonl"; } 2>/dev/null
    if wk_says '"PreToolUse"' && wk_refuses; then
      wk_refuse "workit: host under load, this call was not judged. Retry once; if it repeats, stop and report."
    else
      printf '{}\n'
    fi
    exit 0
    ;;
  *)
    # No `cat` on this PATH.
    while IFS= read -r wk_line <&3 || [ -n "$wk_line" ]; do wk_payload=$wk_payload$wk_line; done
    ;;
esac
exec 3<&-

wk_asked=
wk_spent=0

# --- 1. The Rust binary ----------------------------------------------------------------------------
# It answers here only what it says nothing about, word for word; any other output is no answer.
wk_silence() {
  case $wk_out in
    '{}') return 0 ;;
    '') [ "$wk_host" = claude-code ] && wk_compacts ;;
    '{"hookSpecificOutput":{"hookEventName":"'*'"}}')
      wk_event=${wk_out#'{"hookSpecificOutput":{"hookEventName":"'}
      wk_event=${wk_event%'"}}'}
      case $wk_event in '' | *[!A-Za-z]*) return 1 ;; esac
      wk_says "\"$wk_event\""
      ;;
    *) return 1 ;;
  esac
}

# A helper's turn in Antigravity is Node's or the program's: the binary does not know one that is
# done or has not read its orders. The lead is in the payload alone; the binary reads it here.
wk_lead() {
  if [ "$wk_name" != Antigravity ] || ! wk_says rootConversationId; then return 0; fi
  for wk_key in rootConversationId conversationId; do
    wk_rest=${wk_payload#*"\"$wk_key\":\""}
    if [ "$wk_rest" = "$wk_payload" ]; then return 1; fi
    case $wk_rest in *"\"$wk_key\""*) return 1 ;; esac
    wk_rest=${wk_rest%%\"*}
    case $wk_rest in '' | *[!A-Za-z0-9_-]*) return 1 ;; esac
    if [ "$wk_key" = rootConversationId ]; then wk_id=$wk_rest; fi
  done
  if [ "$wk_id" != "$wk_rest" ]; then return 1; fi
  ANTIGRAVITY_ROOT_CONVERSATION_ID=$wk_id
  export ANTIGRAVITY_ROOT_CONVERSATION_ID
}

wk_native=
# A switch in any other form is read by the launcher, which then asks the binary itself.
case "${WORKIT_NATIVE_HOOK:-}:${WORKIT_NATIVE:-}" in
  : | :1 | :true | :on | :yes | 1:* | true:* | on:* | yes:*)
    if [ -n "${WORKIT_NATIVE_BIN:-}" ]; then
      if [ -f "$WORKIT_NATIVE_BIN" ]; then wk_native=$WORKIT_NATIVE_BIN; fi
    else
      for wk_file in "$wk_packages"/native-*/bin/workit-native "$wk_root/bin/workit-native"; do
        if [ -f "$wk_file" ]; then
          wk_native=$wk_file
          break
        fi
      done
    fi
    ;;
esac
if [ -n "$wk_native" ] && wk_lead; then
  if [ "$wk_host" = claude-code ]; then
    WORKIT_PLUGIN_ROOT=$wk_root
    export WORKIT_PLUGIN_ROOT
  fi
  wk_ask 2 "$wk_native" hook run --host "$wk_host" 2>/dev/null
  wk_end=$?
  if [ "$wk_end" = 0 ] && wk_silence; then
    if [ -n "$wk_out" ]; then printf '%s\n' "$wk_out"; fi
    exit 0
  fi
  case $wk_end in
    4) ;;
    0) wk_row native_fallback "workit-native printed no hook answer on exit 0" ;;
    *) wk_row native_fallback "workit-native $(wk_ended "$wk_end")" ;;
  esac
  wk_asked=native
  if [ "$wk_end" = 137 ]; then wk_spent=2; fi
fi

# --- 2. The compiled program -----------------------------------------------------------------------
# A Claude Code plugin in a checkout runs its sources, which no program holds.
wk_from_source() {
  if [ "$wk_host" != claude-code ]; then return 1; fi
  if [ "${WORKIT_CLAUDE_RUNTIME:-}" = dist ]; then return 1; fi
  [ -f "$wk_root/src/run.ts" ] && [ -f "$wk_root/../workit-core/src/hooks/index.ts" ]
}

# wk_judge <argument…>: has the program judge the call, and ends with its answer; else $wk_failed
# says why there is none. It ends with $wk_answered only when it judged the call, which no other
# file here does.
wk_judge() {
  WORKIT_PROGRAM_ASKED=1
  export WORKIT_PROGRAM_ASKED
  wk_ask "$wk_limit" "$wk_program" "$@"
  wk_end=$?
  unset WORKIT_PROGRAM_ASKED
  if [ "$wk_end" = "$wk_answered" ]; then
    case $wk_out in
      '{'*'}')
        printf '%s\n' "$wk_out"
        exit 0
        ;;
      *)
        if [ "$wk_host" = claude-code ] && wk_compacts; then
          if [ -n "$wk_out" ]; then printf '%s\n' "$wk_out"; fi
          exit 0
        fi
        ;;
    esac
    wk_failed="$wk_program gave no answer"
  elif [ "$wk_end" = 0 ]; then
    wk_failed="$wk_program gave no answer"
  else
    wk_failed="$wk_program $(wk_ended "$wk_end")"
  fi
  wk_row program_fallback "$wk_failed"
}

wk_failed=
wk_began=
if wk_find_program && ! wk_from_source; then
  wk_began=$(($(date +%s) - wk_spent))
  wk_judge "$wk_script"
  wk_asked="$wk_asked program"
fi

# --- 3. Node ---------------------------------------------------------------------------------------
# wk_node <node>: the launcher is told what was asked, so that it does not ask again, and since when:
# that time counts for its own (takeAsked in core/program-bin.mjs).
if [ -n "$wk_asked" ] && [ -z "$wk_began" ] && [ "$wk_spent" -gt 0 ]; then
  wk_began=$(($(date +%s) - wk_spent))
fi
wk_node() {
  if [ -n "$wk_asked" ]; then
    set -- "$1" "$wk_script" --asked "$wk_asked" "$((${wk_began:-0} * 1000))"
  else
    set -- "$1" "$wk_script"
  fi
  if [ -n "$wk_both" ]; then wk_ask "$wk_left" "$@"; else printf '%s' "$wk_payload" | PATH=$wk_tools_path "$@"; fi
}
# After a program that gave no answer Node has a limit too: when the host ends a hook that is late,
# the call goes on, judged by nobody. These seconds are for both, and less than the host waits.
wk_both=
if [ -n "$wk_failed" ] && wk_says '"PreToolUse"'; then wk_both=$((wk_limit + 5)); fi

# Where a call may be refused, a Node below the floor ends with no answer (handleBelowFloor of
# core/node-resolve.mjs), and the next is asked: its "nothing to say" would let the call go on.
if wk_refuses; then wk_asked="${wk_asked:+$wk_asked }next"; fi
wk_old() { [ "${wk_v%%.*}" -lt "$wk_floor" ] 2>/dev/null && wk_refuses; }

# After a Node failed: one that starts has run the hook, so its end counts and no other judges the
# call again; one that cannot start, as a version manager's shim without a version, is passed over.
wk_run() {
  if [ -z "$1" ] || [ ! -x "$1" ]; then return 0; fi
  if [ -n "$wk_failed" ]; then
    wk_ask 2 "$1" -v 2>/dev/null
    wk_v=${wk_out#v}
    if wk_old; then return 0; fi
    printf '[workit] the compiled program did not answer (%s); Node does. `workit doctor` says more.\n' "$wk_failed" >&2
    wk_failed=
  fi
  if [ -n "$wk_both" ]; then
    wk_left=$((wk_both - $(date +%s) + wk_began))
    if [ "$wk_left" -lt 1 ]; then wk_left=1; fi
    wk_node "$1"
    wk_end=$?
    if [ "$wk_end" = 137 ]; then
      wk_row PreToolUse "the compiled program gave no answer, and Node none in time"
      wk_refuse "workit: nobody judged this call in time, so it does not run. Retry once; if it repeats, stop and report. workit doctor shows it."
      exit 0
    fi
    if [ "$wk_end" = 0 ]; then
      printf '%s\n' "$wk_out"
      exit 0
    fi
  else
    wk_node "$1"
    wk_end=$?
    if [ "$wk_end" = 0 ]; then exit 0; fi
  fi
  wk_v=$(PATH=$wk_tools_path "$1" -v 2>/dev/null </dev/null) || return 0
  wk_v=${wk_v#v}
  if wk_old; then return 0; fi
  if [ "$wk_name" != Antigravity ] && { [ "$wk_end" = 2 ] || ! wk_refuses; }; then exit "$wk_end"; fi
  wk_give_up "the hook ran on Node ${wk_v%%[!0-9.]*} and failed" \
    "Run workit upgrade in a terminal, then start a new session; workit doctor shows it."
}
wk_nodes wk_run
# A folder of libraries with which no Node starts.
if [ -n "${LD_LIBRARY_PATH:-}" ]; then
  unset LD_LIBRARY_PATH
  wk_nodes wk_run
fi

# Without a program and a Node the command does not run either.
wk_again="Install Workit again in a terminal (curl -fsSL https://raw.githubusercontent.com/BrainerVirus/workit/main/scripts/install.sh | sh), or remove the Workit plugin from this app."
# --- 4. The program of another version ---------------------------------------------------------------
# A session that was open at an upgrade, or a plugin that came before its command or after it.
if [ -z "$wk_program" ] && ! wk_from_source && wk_find_other; then
  wk_judge --for-plugin "$wk_host" hook "$wk_root"
  wk_give_up "this plugin is $wk_own, the installed Workit is $wk_other, and that did not answer: $wk_failed" \
    "$wk_again"
fi

if [ -n "$wk_failed" ]; then
  wk_give_up "the compiled program did not answer and there is no Node $wk_floor or newer" "$wk_again"
fi
if wk_refuses; then
  wk_give_up "the compiled program of this Workit is missing, and there is no Node $wk_floor or newer" \
    "$wk_again"
fi
wk_give_up "no Node $wk_floor or newer was found: none on the PATH of the app, none recorded by workit setup" \
  "Install Node $wk_floor, run workit setup in a terminal, then start the app again; workit doctor shows it."
