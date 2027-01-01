// The launcher PATH finds as `workit`: it picks a Node >= 24 in the same order
// as core/node-resolve.mjs (WORKIT_NODE, the node `workit setup`/`upgrade`
// recorded, then the version-manager installs), never just whichever Node the
// shell's version manager put first, and runs <install root>/current.
import { STATE_DIR_SH } from "@workit-dev/core/src/core/workit-paths.mjs";
import { KEPT_BUN_OPTIONS } from "@workit-dev/core/src/core/compiled";
import { PROGRAM_ENV, STARTED_SUFFIX } from "@workit-dev/core/src/core/program-bin.mjs";
import { LAUNCHER_MARKER, entryOf } from "./paths";
import { INSTALL_SH } from "./program";

const FLOOR_MAJOR = 24;

/** Where a Windows swap keeps the old `current` until the new one is in place (owned.ts swapCurrent). */
export const CURRENT_OLD = ".current-old";

const shSingle = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** The compiled program inside `current`; absent where it is off or was not installed (musl). */
type Program = { program?: string };

/** The line by which a launcher names its program. */
export const programLine = (program: string, platform: NodeJS.Platform): string =>
  platform === "win32"
    ? `set "WORKIT_EXE=${program.replaceAll("/", "\\")}"`
    : `program=${shSingle(program)}`;

/**
 * A program that is missing, damaged or blocked cannot say so once the shell has become it, so the
 * first time it starts for its version alone. After that, once: the shell empties `started` and the
 * program, as soon as it runs, fills it (program.ts). Empty, or older than the program, it starts
 * for its version again. So one that a system blocks later costs one command, and Node does the next.
 */
const programSh = (program: string): string => `${programLine(program, "linux")}
started=$program${STARTED_SUFFIX}
lost=
# Bun reads both variables before any code of the program. The commands that Workit starts get the
# first one back (core/compiled.ts).
become() {
  if [ -n "\${BUN_OPTIONS:-}" ]; then ${KEPT_BUN_OPTIONS}=$BUN_OPTIONS; export ${KEPT_BUN_OPTIONS}; fi
  unset BUN_OPTIONS BUN_BE_BUN
  exec "$program" "$@"
}
case \${${PROGRAM_ENV}:-} in 0|false|off|no) ;; *)
  if [ -s "$started" ] && [ "$started" -nt "$program" ] && [ -x "$program" ] && { true >"$started"; } 2>/dev/null; then
    become "$entry" "$@"
  fi
  # The braces, and a command after it in them, keep the shell's own word on a crash off the screen.
  case $({ (become --program-version); true; } 2>/dev/null) in
    "workit-program "*) { true >"$started"; } 2>/dev/null; become "$entry" "$@";;
  esac
  lost="the compiled program $program does not start";;
esac
`;
/** What is then left: a Node, or nothing. */
const withoutProgramSh = `if [ -n "$lost" ]; then
  if [ -z "$pick" ]; then
    echo "workit: $lost and there is no Node ${FLOOR_MAJOR}+; install Workit again: ${INSTALL_SH}" >&2
    exit 127
  fi
  echo "workit: $lost; Node runs Workit instead (workit upgrade installs it again)" >&2
fi
`;

/**
 * cmd.exe hands a file that is no program to the desktop, whose dialog waits for a click: an
 * empty or cut-short one must be found by its size, never by starting it.
 */
const programCmd = (program: string): string[] => [
  programLine(program, "win32"),
  `for %%V in (0 false off no) do if /i "%${PROGRAM_ENV}%"=="%%V" goto node`,
  'set "WORKIT_SIZE="',
  'set "WORKIT_WANT=?"',
  'for %%F in ("%WORKIT_EXE%") do set "WORKIT_SIZE=%%~zF"',
  'if exist "%WORKIT_EXE%.size" set /p WORKIT_WANT=<"%WORKIT_EXE%.size"',
  'if not "%WORKIT_SIZE%"=="%WORKIT_WANT%" goto noprogram',
  // As in the POSIX launcher: Bun reads both before the program does.
  `if defined BUN_OPTIONS set "${KEPT_BUN_OPTIONS}=%BUN_OPTIONS%"`,
  'set "BUN_OPTIONS="',
  'set "BUN_BE_BUN="',
  '"%WORKIT_EXE%" --program-version >nul 2>&1',
  // Not `if errorlevel`: a crash ends in a negative code, which that takes for a good one.
  'if "%ERRORLEVEL%"=="0" (',
  '  set "WORKIT_PICK=%WORKIT_EXE%"',
  "  goto run",
  ")",
  ":noprogram",
  "echo workit: the compiled program does not start; Node runs Workit instead (workit doctor says more) 1>&2",
  ":node",
];

/**
 * The POSIX launcher. The compiled program first, where there is one, then a Node. Order: $WORKIT_NODE; the recorded node.json (its
 * version >= 24); the PATH `node` when it is >= 24; the highest >= 24 under
 * fnm, nvm, volta, mise or asdf; last, the node that installed this version.
 */
export const launcherScript = (
  options: { root: string; installNode: string } & Program,
): string => `#!/bin/sh
# ${LAUNCHER_MARKER} 1: written by \`workit upgrade\`; runs the Workit-owned install.
root=${shSingle(options.root)}
entry=${shSingle(entryOf(`${options.root}/current`))}
if [ ! -f "$entry" ]; then
  echo "workit: no current install under $root; reinstall with: npx -y @workit-dev/cli@latest upgrade --cli --hosts=none --yes (without Node: ${INSTALL_SH})" >&2
  exit 127
fi
${options.program ? programSh(options.program) : ""}vnum() {
  _v=\${1#v}
  case $_v in ''|[!0-9]*) echo 0; return;; esac
  _a=\${_v%%.*}; _r=\${_v#"$_a"}; _r=\${_r#.}
  _b=\${_r%%.*}; _c=\${_r#"$_b"}; _c=\${_c#.}; _c=\${_c%%[!0-9]*}
  case $_a in *[!0-9]*) echo 0; return;; esac
  case $_b in ''|*[!0-9]*) _b=0;; esac
  echo $(( _a * 1000000 + _b * 1000 + \${_c:-0} ))
}
ok() { [ "$(vnum "$1")" -ge ${FLOOR_MAJOR * 1000000} ]; }
${STATE_DIR_SH}
pick=
if [ -n "\${WORKIT_NODE:-}" ] && [ -x "$WORKIT_NODE" ]; then pick=$WORKIT_NODE; fi
if [ -z "$pick" ]; then
  state=$(workit_state_dir)
  if [ -f "$state/node.json" ]; then
    p=$(sed -n 's/.*"path"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$state/node.json" | head -n 1)
    v=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$state/node.json" | head -n 1)
    if [ -n "$p" ] && [ -x "$p" ] && ok "$v"; then pick=$p; fi
  fi
fi
if [ -z "$pick" ] && command -v node >/dev/null 2>&1; then
  if ok "$(node --version 2>/dev/null)"; then pick=$(command -v node); fi
fi
if [ -z "$pick" ]; then
  best=0
  for n in "\${FNM_DIR:-$HOME/.local/share/fnm}"/node-versions/*/installation/bin/node \\
    "\${XDG_DATA_HOME:-$HOME/.local/share}"/fnm/node-versions/*/installation/bin/node \\
    "$HOME/Library/Application Support/fnm"/node-versions/*/installation/bin/node \\
    "$HOME/.fnm"/node-versions/*/installation/bin/node \\
    "\${NVM_DIR:-$HOME/.nvm}"/versions/node/*/bin/node \\
    "\${VOLTA_HOME:-$HOME/.volta}"/tools/image/node/*/bin/node \\
    "\${MISE_DATA_DIR:-$HOME/.local/share/mise}"/installs/node/*/bin/node \\
    "\${ASDF_DATA_DIR:-$HOME/.asdf}"/installs/nodejs/*/bin/node; do
    [ -x "$n" ] || continue
    d=\${n%/bin/node}; d=\${d%/installation}; v=$(vnum "\${d##*/}")
    if [ "$v" -ge ${FLOOR_MAJOR * 1000000} ] && [ "$v" -gt "$best" ]; then best=$v; pick=$n; fi
  done
fi
if [ -z "$pick" ] && [ -x ${shSingle(options.installNode)} ]; then pick=${shSingle(options.installNode)}; fi
${options.program ? withoutProgramSh : ""}if [ -z "$pick" ]; then
  echo "workit: needs Node ${FLOOR_MAJOR}+ and found none (install one: fnm install ${FLOOR_MAJOR}), or set WORKIT_NODE" >&2
  exit 127
fi
exec "$pick" "$entry" "$@"
`;

/**
 * The Windows launcher (a .cmd: no version-manager scan in batch). Order: the compiled program,
 * %WORKIT_NODE%, the node that installed this version, then the PATH `node`.
 * Without `current` (an install killed inside its swap) it runs the old one.
 */
export const launcherCmd = (options: { root: string; installNode: string } & Program): string =>
  [
    "@echo off",
    `rem ${LAUNCHER_MARKER} 1: written by workit upgrade; runs the Workit-owned install.`,
    "setlocal",
    `set "WORKIT_ENTRY=${entryOf(`${options.root}\\current`).replaceAll("/", "\\")}"`,
    `if not exist "%WORKIT_ENTRY%" set "WORKIT_ENTRY=${entryOf(`${options.root}\\${CURRENT_OLD}`).replaceAll("/", "\\")}"`,
    'set "WORKIT_PICK="',
    ...(options.program ? programCmd(options.program) : []),
    'if defined WORKIT_NODE if exist "%WORKIT_NODE%" set "WORKIT_PICK=%WORKIT_NODE%"',
    `if not defined WORKIT_PICK if exist "${options.installNode}" set "WORKIT_PICK=${options.installNode}"`,
    'if not defined WORKIT_PICK set "WORKIT_PICK=node"',
    ...(options.program ? [":run"] : []),
    // As npm's shims do: the goto leaves this file before the CLI starts, so
    // `workit uninstall` may remove it, and the CLI's exit code is the last one.
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%WORKIT_PICK%" "%WORKIT_ENTRY%" %*',
    "",
  ].join("\r\n");
