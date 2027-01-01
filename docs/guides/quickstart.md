# Quickstart

Requires **Node.js 24+**, or on Linux and macOS
[no Node at all](install.md#the-compiled-program): then begin with the line there.
In a repo pinned to an older Node, the CLI and the hooks find a Node 24+ on their own
([which Node runs Workit](install.md#which-node-runs-workit));
`workit doctor` (row `hook_node`) shows which one they use. The
setup wizard installs the `workit` command, detects your hosts, installs Workit
into the ones you pick with their native commands, and writes your global config.
It opens on a summary of the defaults (including an inferred workspace root) so
one key jumps straight to the final confirmation, or you can choose each step
and revisit or change any earlier answer before confirming. `--yes` skips the
prompts for scripts and sets up every coding agent it finds:

```bash
npx @workit-dev/cli@latest init
workit doctor
workit setup           # optional: let agents run Workit's delivery verbs without a prompt
```

When you are back, every host shows the [catch-up](concepts.md#catch-up), what
needs you first, in its own way and with nothing to set.

`workit setup` shows the exact diff, asks once (`--yes` for a script,
`--dry-run` to only look) and writes a Workit-owned block into each host's own
permission config: enumerated `workit git|pr|ci|stack|release|task|ledger|…`
verbs only, never `workit check -- …`, `workit lock run -- …` or `workit
grant`. Run it in your own terminal; from an agent session `--yes` asks you
[in a window](grants.md#when-a-window-asks-you). `workit uninstall` removes exactly what it added, and `workit doctor`
reports drift. Per-host details are in
[the hosts guide](hosts.md#host-permissions-workit-setup).

Or install a single host by hand. Whatever the install path, every host
updates with `workit upgrade` and uninstalls with `workit uninstall` (pick the
host); the native commands below are the fallback.

To install or repair Workit on some hosts without the wizard, name them:
`workit install --hosts=opencode --preview` prints the exact files, config keys,
host commands and notes and changes nothing; `--yes` installs them. A healthy
host plans nothing, so a second run changes nothing; a host whose CLI is not on
PATH shows a blocked row. It never touches another host or `~/.config/workit`.

To remove Workit from some hosts without the picker, name them:
`workit uninstall --hosts=opencode --preview` prints the exact files, config keys
and host commands it would remove and changes nothing; `--yes` removes them.
Other hosts, your own rules and `~/.config/workit` stay as they are.

`workit setup`, `workit install` and `workit uninstall` are yours to run, in
your own terminal. From an agent session, `setup` and `uninstall` with `--yes`
ask you [in a window](grants.md#when-a-window-asks-you), and `install` is
refused with the command to run yourself.

On Windows with 4.1.0 or older, run `npx -y @workit-dev/cli@latest upgrade --yes`
once: the old `workit upgrade` cannot start npm there
([more](install.md#on-windows-from-410-or-older)).

Coming from `@brainervirus/workit-*` (14.x)? The packages moved to
`@workit-dev/*` and restarted at 1.0.0: run
`npx -y @brainervirus/workit-cli@latest upgrade` once, and see
[the migration guide](migration.md#100-the-packages-move-to-workit-dev).

<details>
<summary><strong>Claude Code</strong></summary>

```bash
claude plugin marketplace add BrainerVirus/workit
claude plugin install workit@workit
```

Update: `workit upgrade` (fallback: `claude plugin marketplace update workit &&
claude plugin update workit@workit`; Claude Code does not auto-update plugins by
default). Restart Claude Code afterwards: it loads plugins once per process.
Uninstall: `workit uninstall`, or `claude plugin uninstall workit@workit`.

Pin to a local checkout instead (sources run with Bun, edits apply without a
rebuild; disable the marketplace copy with `claude plugin disable workit@workit`):

```bash
bun install
bun packages/workit-claude-code/scripts/build.ts --skills-only
claude --plugin-dir "$PWD/packages/workit-claude-code"
```

Skills appear as `/workit:<name>`, plus `verifier`, `reviewer`,
`implementer`, `decider` and `babysitter` agents, each on its own model. See
[the Claude Code guide](claude-code.md).

</details>

<details>
<summary><strong>OpenCode</strong> (2.0.18+)</summary>

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@workit-dev/opencode"]
}
```

Update: `workit upgrade` (fallback:
`opencode plugin update @workit-dev/opencode`; other plugins stay as
they are). OpenCode 2.x loads the new version live, with no restart. Use the
`plugins` key; `workit setup --hosts=opencode` moves an entry out of the
deprecated `plugin` key. Uninstall: `workit uninstall`, or remove the entry
from `plugins`.

Local pin: build once with `bun packages/workit-opencode/scripts/build.ts`, then
use `"plugins": ["file:///path/to/workit/packages/workit-opencode"]`.

</details>

<details>
<summary><strong>Codex CLI / desktop</strong></summary>

```bash
codex plugin marketplace add https://github.com/BrainerVirus/workit.git
codex plugin add workit@workit
```

Update: `workit upgrade`, which updates the plugin and refreshes the Codex agent
files; the app-server daemon keeps running and its new threads load the update (a failed
Codex step: rerun `workit upgrade --hosts=codex`; without the CLI:
`codex plugin marketplace upgrade workit && codex plugin add
workit@workit`, then a new Codex session). Uninstall:
`workit uninstall`.
Skills are invoked as `$workit-<name>` or from the `/skills` picker.

</details>

<details>
<summary><strong>Antigravity</strong></summary>

```bash
npx -y @workit-dev/cli@latest install --hosts=antigravity --yes
```

It puts the plugin into `~/.gemini/config/plugins/workit` and links it into each
Antigravity provider of T3 Code. Start a new session afterwards. Update:
`workit upgrade`. Uninstall: `workit uninstall --hosts=antigravity --yes`. Name a skill in
your message to use it. What works there and what does not:
[the hosts guide](hosts.md#antigravity--t3-code).

</details>

<details>
<summary><strong>T3 Code</strong></summary>

Install Workit for the agents that T3 Code starts: Claude Code, Codex, OpenCode or
Antigravity, as above. For Codex, trust the hooks in Codex itself first. What works
in its threads and what does not: [the hosts guide](hosts.md#t3-code).

</details>

<details>
<summary><strong>CLI only</strong></summary>

```bash
npx -y @workit-dev/cli@latest upgrade --cli --hosts=none --yes
workit help
```

This installs the CLI into `~/.local/share/workit/versions/<v>` with a
`~/.local/bin/workit` launcher (Windows: `%LOCALAPPDATA%\workit\install`),
independent of which Node version manager a shell uses. `workit upgrade`
moves an older `npm i -g` copy over and `workit doctor` lists every copy on
your machine ([install guide](install.md)).

Every verb works without a host; hosts just put `workit` and the skills in
front of the agent. Update with `workit upgrade --hosts=none --cli`; remove it with
`workit uninstall` (pick the CLI), which removes only what Workit installed
([removing the CLI](install.md#removing-the-cli)).

</details>


## Upgrading

Upgrade every host together: newer store records are refused by older
runtimes. `workit upgrade` shows a per-host plan, asks once (`--yes` skips the
question, `--preview` changes nothing), applies with a backup, and ends with a
per-host table and doctor's verdict. Running hosts, the Codex daemon, backups
and `--hosts`: [setup and upgrades](configuration.md#setup-and-upgrades).

Workit also checks for a new release when you start any `workit` command in
your own terminal (never in CI, a pipe, `--json` or an agent host). It asks
`[u]pgrade now / [s]kip for now / [n]ever for this version`; upgrading always
updates the CLI and every host plugin together, then reruns your command. Set
`updates` to `auto` to upgrade without asking or `off` to never check, with
`workit upgrade --set-updates=<mode>`; `workit upgrade --check` shows installed
vs latest and changes nothing. The check reads a 24 h cache refreshed in the
background, so no command waits on the network:
[update check on launch](configuration.md#update-check-on-launch).

| From | Key breaks |
| --- | --- |
| `@workit-dev` 1.x → 2.0 | Raised grants need a seal: run `workit workspace seal` once (the upgrade offers it); a config redirect never raises a grant |
| `@brainervirus` 14.x → `@workit-dev` 1.0.0 | New package scope, versions restarted at 1.0.0; `npx -y @brainervirus/workit-cli@latest upgrade` moves every install |

Majors of the old `@brainervirus/workit-*` packages (2.x to 6.x) and the skill
rename table: [migration guide](migration.md).
