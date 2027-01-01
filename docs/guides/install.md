# Installing the Workit CLI

The `workit` CLI lives in a directory Workit owns, not in whichever Node's npm global prefix
your shell sees. Switching Node with fnm, nvm, volta, mise or asdf no longer changes which
`workit` runs or which version it is.

## Layout

| Path | What it holds |
| --- | --- |
| `~/.local/share/workit/versions/<version>/` | one `npm install --prefix` tree per installed version |
| `~/.local/share/workit/current` | a link to the version in use, swapped atomically |
| `~/.local/share/workit/bin/workit` | the launcher Workit writes |
| `~/.local/bin/workit` | a link to the launcher: the `workit` PATH finds |

`$XDG_DATA_HOME/workit` replaces `~/.local/share/workit` when set, and `WORKIT_INSTALL_ROOT`
replaces both. `$XDG_BIN_HOME` or `WORKIT_BIN_DIR` replaces `~/.local/bin`. On Windows the root
is `%LOCALAPPDATA%\workit\install`, and the launcher is `workit.cmd` in its `bin` folder.

### The compiled program

After 5.1.0, on Linux and macOS (x64 and arm64), Workit also comes compiled into one program that needs no Node.

- **What gets faster:** most commands, and the hooks that say something, answer 2 to 6 times as fast on Linux
  and Apple silicon, and up to twice as fast on an Intel Mac. The MCP servers of Codex and Antigravity take
  23 to 41 MB less memory each.
- **What you download:** 37 to 46 MB more for each version, 12 to 15 seconds at 25 Mbit/s. npm fetches it
  with the CLI, as the package `@workit-dev/program-<system>`.
- **What it takes on the disk:** Workit keeps two versions, this one and the one before. Together they take
  205 to 235 MB, where they took about 40.
- **What stays on Node:** Windows, Alpine and other systems of musl, and OpenCode's plugin, which runs inside
  OpenCode. There is nothing to do there.
- **To switch it off:** `WORKIT_PROGRAM=0` in your shell profile; Node then runs everything, as before. An
  app that you start from a menu may not read that file.
- **When it is missing or does not start,** Node goes on and Workit says so in one line. The row
  `compiled_program` of `workit doctor` says what runs Workit, and `workit upgrade` installs the program again.

On a machine without Node:

```bash
curl -fsSL https://raw.githubusercontent.com/BrainerVirus/workit/main/scripts/install.sh | sh
```

There the hooks and the MCP servers run on the program too. Three things to know:

- **An upgrade stops no session.** One that was open goes on with the version it started with. A plugin and a
  `workit` of different versions work together, and a new session says which two they are.
- **Claude Code's plugin needs `node` until Workit has seen it.** Any `workit` command changes that. So after you
  install or update the plugin in Claude Code itself, run one (`workit doctor`) before the next session. The
  same goes if you turned on automatic updates for the `workit` marketplace, which are off unless you did:
  Workit then mostly does it by itself, in the session that fetched the update. A session that is too early
  shows hook errors, and Workit checks nothing in it.
- **If the program is gone or damaged,** Workit's hooks refuse each tool call, since nobody can check it. Run
  the line above again. If you no longer want Workit, remove its plugin from the app.

### Which Node runs Workit

Where the program does not, the launcher runs `current` on a Node 24 or newer, in this order: `WORKIT_NODE`, the node
`workit setup` or `workit upgrade` recorded, the PATH `node` when it is 24+, the newest 24+
under fnm, nvm, volta, mise or asdf, and last the node that installed the version. The hook
launchers use the same order. The Windows `workit.cmd` launcher cannot scan version managers:
it tries `WORKIT_NODE`, then the node that installed the version, then the PATH `node`.

## First install

`npx @workit-dev/cli@latest init` installs the CLI with the rest of the setup, when PATH has no `workit`
or an older one. For the CLI alone, from any shell with Node 24+:

```bash
npx -y @workit-dev/cli@latest upgrade --cli --hosts=none --yes
```

Make sure `~/.local/bin` is on PATH and comes before any version manager's directories. The
upgrade checks this: it fails when `workit --version` from PATH is not the version it just
installed.

## Upgrading

`workit upgrade` installs the new version with a Node 24's own npm
(`node <npm-cli.js> install --prefix <staging>`), moves it into `versions/<version>`, then
swaps `current`. If the run is killed before the swap, `current` still points to the previous
version and the launcher keeps working. The next run clears the half-written staging
directory. Workit keeps the previous version for a manual rollback:

```bash
ln -sfn versions/<previous> ~/.local/share/workit/current
```

After the swap, the upgrade runs `workit --version` the way a new login shell finds it: in
PATH order, without the npx cache directory `npx … upgrade` put first on PATH and without a
host plugin's own launcher, here and then with the PATH a new terminal gets: what your login
shell sets on Linux and macOS, the machine and user `Path` on Windows. If that prints anything other than the new version, the new CLI is
installed and the hosts are upgraded with it, so the upgrade exits 0; it never prints
`Verified`, and the CLI row's fix is the one command that is left. (With `--hosts=none` the CLI
is all you asked for, so there the row fails and the upgrade exits 1.) That command makes
PATH's `workit` the launcher: the removal of the copy PATH runs, a move of
a foreign file at `~/.local/bin/workit` into the backup with the launcher link in its place,
or the launcher's directory first on PATH, in your shell profile when only this terminal has it.
A file of your own is never taken for the new command, whatever version it prints. Run in their
order, the printed commands never leave a new terminal without a working `workit`: a removal that
could is not printed, and the row says what is wrong instead. The row lists every `workit` install in `which -a`
order, then the ones PATH does not reach. The npx cache copy that runs the upgrade is never
listed or removed.

### One version for all parts

A release publishes its npm packages one after the other, the CLI last, over some minutes.
The plan names one `target`: the newest version that the CLI and every installed host plugin
have on npm. While a newer one is still being published, the plan says so and which parts lack
it, and:

- a part that is already on the newer version is named and not taken back;
- a host whose own update command would install the newer version is left as it is, because
  `claude`, `codex` and `opencode` always install the newest;
- if such a host is still below the target, no part changes, the CLI included.

Run `workit upgrade` again some minutes later and every part takes the new version, or use
`workit upgrade --wait`, which waits up to 20 minutes for it. A plugin is
never taken past the CLI: when the CLI install fails, or `--hosts=codex` runs beside an older
CLI, the plugin waits, and `workit upgrade` takes both. A release publishes only the packages it
changed, so an hour after a version came out, a plugin that does not have it counts as current
at its own newest version. A run that was killed half way is finished by the next one.

Nothing is taken back. The target is never below the newest CLI installed here, whether Workit,
npm or a package run by path put it there; when npm has nothing as new, the CLI stays. A
registry mirror without publish times counts every version as fully published. When npm's time
for a version is ahead of your clock, the plan says so, because its age cannot be read.
`workit upgrade --check` uses the same target: it offers only what `workit upgrade` would take
and prints the same line about a release that is still arriving.

An exact pin or a local checkout is your choice: it is kept and holds nothing back.

## Installing or repairing a host

`workit install --hosts=opencode --preview` lists the files, config keys, host commands and
notes Workit would write to install OpenCode, and changes nothing; `workit install
--hosts=opencode --yes` applies them. It touches the named hosts only: never another host, the
Workit config or a workspace. A host that is already healthy plans nothing, so the command
is safe to run again; a registered host with missing plugin files (a Claude Code record whose files are gone) is repaired. A
host whose own command is needed (`claude`, `codex`, `opencode`) and not on PATH shows a `blocked` row in the preview,
and the same row when applied, with nothing of that host run. Without `--yes` it asks at a
terminal; from an agent session `--yes` is refused with the command to run yourself.

## Removing a host

`workit uninstall --hosts=opencode --preview` lists the files, config keys and host commands
Workit would remove from OpenCode; `workit uninstall --hosts=opencode --yes` removes them and
nothing else (other hosts, your own rules and the Workit config are untouched). Without
`--hosts`, `workit uninstall` opens the interactive picker, which also offers the CLI
install. See [the hosts guide](hosts.md#host-permissions-workit-setup).

Cursor and Pi are no longer supported (Workit 3). `workit upgrade` removes an existing
Cursor or Pi install, and `workit uninstall --hosts=cursor|pi` still works on a leftover;
`workit install --hosts=cursor|pi` is refused. See [migration](migration.md#300-cursor-and-pi-are-removed).

## Removing the CLI

`workit uninstall` (pick the CLI in the picker) removes the owned install. It removes the
`~/.local/bin/workit` link only when it points into the install; in `bin/`, only the launcher
Workit wrote and its temp files; it unlinks `current`; and from `versions/`, only entries
holding the Workit CLI package. It also removes the zsh, bash and fish
completion scripts `setup` and `upgrade` wrote (only files carrying Workit's
marker). Anything else (a file of your own, a link elsewhere, an install
root set to your home) is left untouched and named.

## Moving from an npm global install

The first upgrade under this layout looks for other copies: `@workit-dev/cli` in
each fnm, nvm, mise or asdf Node's npm global prefix, a volta package, and a hand-written
wrapper on PATH that runs one (it names a workit-cli package, or execs another `workit` by
path, such as `exec <fnm node> <fnm prefix>/bin/workit "$@"`). Only the script its `exec`
line (or last command) runs counts, and only when that file exists and resolves to a workit-cli
package or the owned launcher; a path in a comment, a `cd` into a `workit` directory or a missing
target leaves the script a foreign file, reported and never moved.

- At a terminal it asks `[y/N]`. On `y`, each copy is copied under
  `~/.local/state/workit/upgrades/<time>/cli-copies/` (with a `manifest.json`) and then
  removed with `npm uninstall --global --prefix <prefix>`, `volta uninstall` or, for a
  wrapper, a move that leaves a link to the launcher in its place. Wrappers go first, so no
  `workit` on PATH runs a copy removed after it; a copy that a wrapper that could not be
  replaced still runs is kept, and the row says why.
  `workit gc` never removes these backups: delete the folder once you no longer need it
  ([config backups](cleanup.md#config-backups-of-upgrade-and-uninstall)).
- A copy goes only when `workit` in a new terminal is then the new command. While the launcher's
  folder is on PATH in this terminal only, a file of your own comes before the launcher, or the
  login shell does not answer, all stay, and the CLI row says why and names the fix.
- On `N`, in an agent's shell, or with `--json`, nothing is removed. The CLI row prints
  the exact commands that back up and remove each copy.

### On Windows, from 4.1.0 or older

The `workit upgrade` of those versions cannot start npm on Windows. Run this once; later
upgrades are `workit upgrade` again:

```powershell
npx -y @workit-dev/cli@latest upgrade --yes
```

Then put `%LOCALAPPDATA%\workit\install\bin` on your PATH, open a new terminal, and remove the old
npm copy, so that `workit` runs the new one:

```powershell
npm uninstall --global @workit-dev/cli
```

## Checking

`workit doctor` reports `cli_installs`: every `workit` on PATH and in the version-manager
prefixes, each with its realpath and version. The check fails when an install other than the
launcher comes first on PATH, or when another copy holds a different version. Its fix lists the
removal commands. A host plugin's own launcher, such as the Claude Code plugin's `bin/workit`
on its Bash tool's PATH, is managed by its host: the row names it and never counts it.

## Windows limits

The `workit.cmd` launcher does not scan version managers. It uses `WORKIT_NODE`, then the node
that installed the version, then the PATH `node`. Workit does not edit the Windows PATH: add
`%LOCALAPPDATA%\workit\install\bin` yourself. `current` is a junction. Replacing a junction
takes two renames, so the swap is not atomic on Windows: the old link waits as `.current-old`,
and the launcher runs it when `current` is missing. The next install removes it.

Workit starts npm and the hosts through the `.cmd` files of npm, classic Yarn and Volta. A
`.cmd` of your own that starts something in another way is not followed: put the host's own
program or its npm install on PATH before it.
