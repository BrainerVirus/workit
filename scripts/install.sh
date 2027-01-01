#!/bin/sh
# Installs the `workit` command on macOS or Linux without Node or npm
# (docs/agents/compiled.md): fetches the CLI and its compiled program from the
# npm registry and lets the program install itself. It changes no agent.
set -eu

fail() {
  echo "workit: $1" >&2
  exit 1
}

main() {
  registry=${npm_config_registry:-https://registry.npmjs.org}
  registry=${registry%/}
  with_node="Install Node 24 or newer and run: npx -y @workit-dev/cli@latest upgrade --cli --hosts=none --yes"
  case $(uname -s) in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "no compiled program for $(uname -s). $with_node" ;;
  esac
  case $(uname -m) in
    x86_64 | amd64) cpu=x64 ;;
    arm64 | aarch64) cpu=arm64 ;;
    *) fail "no compiled program for $(uname -m). $with_node" ;;
  esac
  for musl in /lib/ld-musl-*; do
    [ ! -e "$musl" ] || fail "no compiled program for a Linux of musl. $with_node"
  done

  version=$(curl -fsSL "$registry/@workit-dev/cli/latest" |
    grep -o '"version":"[^"]*"' | head -n 1 | cut -d '"' -f 4) || version=
  [ -n "$version" ] || fail "$registry does not say which version is the latest"
  temp=$(mktemp -d)
  trap 'rm -rf "$temp"' EXIT
  for name in cli "program-$os-$cpu"; do
    into="$temp/node_modules/@workit-dev/$name"
    mkdir -p "$into"
    curl -fsSL -o "$temp/$name.tgz" "$registry/@workit-dev/$name/-/$name-$version.tgz" ||
      fail "$registry has no @workit-dev/$name@$version. $with_node"
    tar -xzf "$temp/$name.tgz" -C "$into" --strip-components=1 2>/dev/null ||
      fail "what $registry serves as @workit-dev/$name@$version is no package. $with_node"
  done
  program="$temp/node_modules/@workit-dev/program-$os-$cpu/bin/workit-program"
  "$program" --program-version >/dev/null 2>&1 ||
    fail "the compiled program does not start in $temp: this system blocks it, or no file may start there (TMPDIR names another folder). $with_node"
  "$program" "$temp/node_modules/@workit-dev/cli/dist/index.js" upgrade --cli --hosts=none --yes
  workit=${WORKIT_BIN_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/workit
  "$workit" --version >/dev/null 2>&1 ||
    fail "it is installed, and $workit does not start: this system blocks it, or no file may start there. $with_node"
}

# Last, so that a download cut short runs nothing.
main
