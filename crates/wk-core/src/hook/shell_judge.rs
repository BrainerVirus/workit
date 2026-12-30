//! What the rules make of a command that was read whole (#1254).
//!
//! Each rule here finds nothing to say, or names the doubt that hands the call
//! to the TypeScript judge: heavy work and dev servers (`core/heavy.ts`
//! `builtIn`, `serverBuiltIn`), and git, gh and glab calls that deliver, make a
//! branch or skip hooks (`hooks/raw-git.ts`, `core/route-intent.ts`). Zero I/O:
//! what needs a repository or Workit's state is in `workit-native`.

use super::raw_git::{DirState, RawAction, RawInvocation, RawTool, raw_action};
use super::shell_read::{Doubt, Reading};
use super::shell_wrappers::wrapper_name;

/// What the git calls of a plain command change.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GitChanges {
    /// Where a call changes files, the index or HEAD.
    pub dirs: Vec<DirState>,
    /// A call changes what only the lead changes: worktrees, refs, remotes, configuration.
    pub lead_owned: bool,
}

/// Judges every command line but for what needs the disk.
///
/// # Errors
/// The rule that may have something to say.
pub fn judge_reading(reading: &Reading, patterns: &[&str]) -> Result<GitChanges, Doubt> {
    for line in &reading.lines {
        if is_heavy(line, 0)
            || patterns
                .iter()
                .any(|pattern| matches_pattern(pattern, line))
        {
            return Err("heavy");
        }
        if serves(line, 0) {
            return Err("dev_server");
        }
    }
    let mut changes = GitChanges::default();
    for tool in &reading.tools {
        judge_tool(tool, &mut changes)?;
    }
    Ok(changes)
}

// --- git, gh and glab --------------------------------------------------------

/// git's own commands (`hooks/raw-git.ts` `GIT_COMMANDS`): any other may be an alias.
const GIT_COMMANDS: &str = " add am annotate apply archive bisect blame branch bugreport bundle \
cat-file check-attr check-ignore check-mailmap check-ref-format checkout checkout-index cherry \
cherry-pick citool clean clone column commit commit-graph commit-tree config count-objects \
credential daemon describe diagnose diff diff-files diff-index diff-tree difftool fast-export \
fast-import fetch fetch-pack filter-branch fmt-merge-msg for-each-ref for-each-repo format-patch \
fsck gc get-tar-commit-id grep gui hash-object help hook index-pack init instaweb \
interpret-trailers lfs log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge \
merge-base merge-file merge-index merge-tree mergetool mktag mktree multi-pack-index mv name-rev \
notes pack-objects pack-refs patch-id prune pull push range-diff read-tree rebase reflog remote \
repack replace request-pull rerere reset restore rev-list rev-parse revert rm send-email shortlog \
show show-branch show-ref sparse-checkout stage stash status stripspace submodule subtree switch \
symbolic-ref tag update-index update-ref var verify-commit verify-pack verify-tag version \
whatchanged worktree write-tree ";

const MUTATING_GIT: &[&str] = &[
    "add",
    "am",
    "apply",
    "checkout",
    "cherry-pick",
    "clean",
    "commit",
    "merge",
    "mv",
    "pull",
    "rebase",
    "reset",
    "restore",
    "revert",
    "rm",
    "stash",
    "switch",
];

fn judge_tool(tool: &RawInvocation, changes: &mut GitChanges) -> Result<(), Doubt> {
    if tool.tool != RawTool::Git {
        return match raw_action(tool) {
            None | Some(RawAction::PrRead { .. }) => Ok(()),
            Some(_) => Err("forge_write"),
        };
    }
    let Some(sub) = tool.args.first().filter(|arg| !arg.starts_with('-')) else {
        return Ok(());
    };
    let args = tool.args.get(1..).unwrap_or(&[]);
    if sub.contains(char::is_whitespace) || !GIT_COMMANDS.contains(&format!(" {sub} ")) {
        return Err("git_alias");
    }
    match sub.as_str() {
        "commit" | "merge" | "cherry-pick" | "revert" | "am" | "push" | "send-pack" | "subtree" => {
            return Err("git_delivers");
        }
        "config" if args.iter().any(|arg| names_hooks_path(arg)) => return Err("git_hooks"),
        "pull" | "rebase"
            if !tool.config.is_empty()
                || !tool.env.is_empty()
                || args.iter().any(|arg| arg.starts_with("--no-v")) =>
        {
            return Err("git_hooks");
        }
        _ => {}
    }
    if may_make_branch(sub, args) {
        return Err("git_branch");
    }
    changes.lead_owned |= lead_owned(sub, args);
    let dry = |arg: &String| {
        matches!(arg.as_str(), "--help" | "-h" | "--dry-run")
            || (matches!(sub.as_str(), "add" | "clean" | "rm" | "mv") && in_cluster(arg, "n"))
    };
    let reads_stash =
        sub == "stash" && matches!(args.first().map(String::as_str), Some("list" | "show"));
    if MUTATING_GIT.contains(&sub.as_str()) && !args.iter().any(dry) && !reads_stash {
        changes.dirs.push(tool.dir.clone());
    }
    Ok(())
}

fn names_hooks_path(arg: &str) -> bool {
    arg.to_ascii_lowercase().contains("hookspath")
}

/// Whether `arg` is a short cluster (`-qn`) that holds one of `letters`.
fn in_cluster(arg: &str, letters: &str) -> bool {
    arg.strip_prefix('-').is_some_and(|body| {
        !body.is_empty()
            && body.bytes().all(|b| b.is_ascii_alphabetic())
            && body.contains(|letter| letters.contains(letter))
    })
}

/// Whether a call may create or move a local branch, whose name the policy checks
/// (`core/route-intent.ts` `gitBranchCreations`, read wider).
fn may_make_branch(sub: &str, args: &[String]) -> bool {
    let option = |letters: &str, longs: &[&str]| {
        args.iter().any(|arg| match arg.strip_prefix("--") {
            Some(long) if !long.is_empty() => {
                let name = long.split('=').next().unwrap_or(long);
                longs.iter().any(|want| want.starts_with(name))
            }
            _ => arg.starts_with('-') && arg.contains(|letter| letters.contains(letter)),
        })
    };
    let names = args.iter().filter(|arg| !arg.starts_with('-')).count();
    match sub {
        "switch" => option("cC", &["create", "force-create", "orphan"]),
        "checkout" => option("bB", &["orphan"]),
        "branch" => names > 0 && !lists_or_deletes_branches(args),
        "worktree" => args.first().is_some_and(|arg| arg == "add"),
        "stash" => args.first().is_some_and(|arg| arg == "branch"),
        "update-ref" => true,
        "symbolic-ref" => names > 1,
        "fetch" | "pull" => args.iter().any(|arg| {
            arg == "--stdin" || (!arg.starts_with('-') && arg.contains(':') && !is_url(arg))
        }),
        _ => false,
    }
}

fn is_url(arg: &str) -> bool {
    arg.contains("://")
}

fn lists_or_deletes_branches(args: &[String]) -> bool {
    args.iter().any(|arg| {
        in_cluster(arg, "dDlarviu")
            || matches!(
                arg.split('=').next().unwrap_or(arg),
                "--delete"
                    | "--list"
                    | "--all"
                    | "--remotes"
                    | "--show-current"
                    | "--verbose"
                    | "--contains"
                    | "--no-contains"
                    | "--merged"
                    | "--no-merged"
                    | "--points-at"
                    | "--sort"
                    | "--format"
                    | "--column"
                    | "--no-column"
                    | "--set-upstream-to"
                    | "--unset-upstream"
                    | "--edit-description"
                    | "--ignore-case"
            )
    })
}

/// What only the lead changes (`hooks/worktree-confine.ts` `leadOwnedGit`, read wider:
/// a call that only asks for help counts too).
fn lead_owned(sub: &str, args: &[String]) -> bool {
    let first = args
        .iter()
        .find(|arg| !arg.starts_with('-'))
        .map(String::as_str);
    let flag = |letters: &str, longs: &[&str]| {
        args.iter().any(|arg| {
            in_cluster(arg, letters)
                || arg
                    .strip_prefix("--")
                    .is_some_and(|name| longs.contains(&name))
        })
    };
    match sub {
        "worktree" => first.is_some_and(|name| name != "list"),
        "branch" => flag("dDfmMcC", &["delete", "force", "move", "copy"]),
        "tag" => flag("df", &["delete", "force"]),
        "update-ref" | "symbolic-ref" | "push" | "replace" | "filter-branch" | "gc" | "prune"
        | "repack" | "sparse-checkout" => true,
        "notes" | "reflog" | "submodule" => {
            !matches!(first, None | Some("list" | "show" | "status" | "exists"))
        }
        "stash" => matches!(first, Some("drop" | "clear")),
        "remote" => !matches!(first, None | Some("show" | "get-url" | "update")),
        "config" => !args.iter().any(|arg| {
            matches!(
                arg.as_str(),
                "--get"
                    | "--get-all"
                    | "--get-regexp"
                    | "--get-urlmatch"
                    | "--list"
                    | "-l"
                    | "get"
                    | "list"
            )
        }),
        _ => false,
    }
}

// --- heavy commands and dev servers -----------------------------------------

const HEAVY_SCRIPTS: &[&str] = &[
    "test",
    "tests",
    "t",
    "tst",
    "unit",
    "integration",
    "e2e",
    "coverage",
    "cov",
    "lint",
    "eslint",
    "typecheck",
    "type-check",
    "types",
    "tsc",
    "check",
    "verify",
    "validate",
    "build",
    "compile",
    "bundle",
    "ci",
    "sonar",
    "cypress",
    "playwright",
    "jest",
    "vitest",
    "mocha",
    "bench",
    "benchmark",
    "all",
];
const WATCH_WORDS: &[&str] = &["watch", "dev", "serve", "start", "storybook"];
const SERVER_WORDS: &[&str] = &["dev", "serve", "start", "storybook"];
const PM_VALUES: &[&str] = &[
    "--prefix",
    "-w",
    "--workspace",
    "-C",
    "--dir",
    "--filter",
    "-F",
    "--cwd",
    "-p",
    "--package",
    "--cache",
    "--registry",
];
const NPM_INSTALL: &[&str] = &[
    "ci",
    "clean-install",
    "cit",
    "install-test",
    "it",
    "install",
    "i",
    "in",
    "add",
    "rebuild",
    "update",
    "up",
];
const NPM_RUN: &[&str] = &["run", "run-script", "rum", "urn"];
const EXEC: &[&str] = &["exec", "x", "dlx"];
const VENVS: &[&str] = &["uv", "poetry", "pdm", "pipenv", "hatch", "rye"];

fn is_joint(c: char) -> bool {
    matches!(c, ':' | '_' | '.' | '-')
}

/// A script or target name that tests, lints, builds or checks: its first part says so.
fn heavy_script(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    HEAVY_SCRIPTS.iter().any(|want| {
        lower
            .strip_prefix(want)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(is_joint))
    })
}

fn has_part(name: &str, parts: &[&str]) -> bool {
    name.to_ascii_lowercase()
        .split(is_joint)
        .any(|part| parts.contains(&part))
}

fn server_script(name: &str) -> bool {
    has_part(name, SERVER_WORDS) && !heavy_script(name)
}

fn base_name(word: &str) -> String {
    let name = wrapper_name(Some(word));
    [".cmd", ".bat", ".ps1"]
        .iter()
        .find_map(|end| name.strip_suffix(end))
        .unwrap_or(&name)
        .to_owned()
}

/// The first positional word after `from`, past options and their values.
fn positional(words: &[String], from: usize, values: &[&str]) -> usize {
    let mut at = from;
    while let Some(word) = words.get(at)
        && word.starts_with('-')
    {
        if word == "--" {
            return at + 1;
        }
        at += if values.contains(&word.as_str()) {
            2
        } else {
            1
        };
    }
    at
}

fn tail(words: &[String], from: usize) -> &[String] {
    words.get(from..).unwrap_or(&[])
}

fn is_python(name: &str) -> bool {
    name == "py"
        || name
            .strip_prefix("python")
            .is_some_and(|rest| rest.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
}

fn is_heavy(words: &[String], depth: usize) -> bool {
    let Some(first) = words.first() else {
        return false;
    };
    if depth > 6 {
        return true;
    }
    let name = base_name(first);
    let word = |at: usize| words.get(at).map(String::as_str);
    let inner = |from: usize| is_heavy(tail(words, from), depth + 1);
    if name == "workit" || name.starts_with("@workit-dev") {
        return false;
    }
    if words.len() == 2
        && matches!(
            word(1),
            Some("--version" | "-v" | "-V" | "--help" | "-h" | "help" | "version")
        )
    {
        return false;
    }
    let at = positional(words, 1, PM_VALUES);
    match name.as_str() {
        "npx" | "bunx" | "pnpx" => inner(at),
        "corepack" => inner(1),
        "npm" | "pnpm" | "yarn" | "bun" | "deno" => {
            package_manager_is_heavy(&name, words, at, depth)
        }
        _ if is_python(&name) => words
            .iter()
            .position(|word| word == "-m")
            .is_some_and(|m| inner(m + 1)),
        _ if VENVS.contains(&name.as_str()) => match word(at) {
            Some("run") => inner(positional(words, at + 1, PM_VALUES)),
            Some("pip") => inner(at),
            command => matches!(command, Some("sync" | "install" | "build" | "test" | "add")),
        },
        "bundle" => match word(at) {
            Some("exec") => inner(positional(words, 2, PM_VALUES)),
            command => matches!(command, None | Some("install")),
        },
        "make" | "gmake" | "rake" => {
            let mut targets = tail(words, 1)
                .iter()
                .filter(|word| !word.starts_with('-') && !word.contains('='))
                .peekable();
            (targets.peek().is_none() && name != "rake")
                || targets.any(|target| heavy_script(target) || target.starts_with("spec"))
        }
        // Every call that may run a target, and every image or container one but a plain read.
        "nx" => !matches!(
            word(1),
            Some("graph" | "show" | "list" | "report" | "reset")
        ),
        "docker" | "podman" | "nerdctl" | "docker-compose" => !docker_reads(tail(words, 1), &name),
        _ => tool_is_heavy(&name, words),
    }
}

fn package_manager_is_heavy(name: &str, words: &[String], at: usize, depth: usize) -> bool {
    let inner = |from: usize| is_heavy(tail(words, from), depth + 1);
    let evals = at
        .checked_sub(1)
        .and_then(|before| words.get(before))
        .is_some_and(|word| matches!(word.as_str(), "-e" | "--eval" | "--print"));
    if evals {
        return false;
    }
    let Some(command) = words.get(at) else {
        return name == "yarn";
    };
    let next = |from: usize| words.get(from).map_or("", String::as_str);
    let command = command.as_str();
    if name == "deno" {
        return matches!(command, "test" | "bench" | "check" | "compile" | "lint")
            || (command == "task" && heavy_script(next(at + 1)));
    }
    if NPM_INSTALL.contains(&command)
        || matches!(command, "test" | "t" | "tst")
        || (name == "bun" && command == "build")
        || (name == "yarn" && command == "workspaces")
    {
        return true;
    }
    if EXEC.contains(&command) {
        return inner(positional(words, at + 1, PM_VALUES));
    }
    if name == "yarn" && command == "workspace" {
        return inner(at + 2);
    }
    if NPM_RUN.contains(&command) {
        let script = positional(words, at + 1, PM_VALUES);
        if words.get(script).is_none() || has_part(next(script), WATCH_WORDS) {
            return false;
        }
        return heavy_script(next(script)) || (name == "bun" && inner(script));
    }
    if name == "npm" || has_part(command, WATCH_WORDS) {
        return false;
    }
    let is_file = [".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs", ".mts", ".cts"]
        .iter()
        .any(|end| command.ends_with(end));
    (heavy_script(command) && !is_file) || inner(at)
}

/// A docker call that reads: nothing it names builds an image or starts a container.
fn docker_reads(args: &[String], name: &str) -> bool {
    const READS: &[&str] = &[
        "ps", "logs", "images", "inspect", "version", "info", "stats", "port", "top", "diff",
        "events", "history", "ls", "config", "exec", "stop", "kill", "rm", "rmi", "cp",
    ];
    let mut words = args.iter().map(String::as_str);
    match words.next() {
        Some("compose") => words.next().is_some_and(|verb| READS.contains(&verb)),
        Some("container" | "volume" | "network" | "image") => {
            matches!(words.next(), Some("ls" | "list" | "inspect" | "logs"))
        }
        Some(verb) => READS.contains(&verb),
        None => name == "docker",
    }
}

/// The tools whose run is heavy, all (`None`) or under these subcommands.
fn tool_rule(name: &str) -> Option<Option<&'static [&'static str]>> {
    Some(match name {
        "jest" | "vitest" | "mocha" | "ava" | "tap" | "karma" | "jasmine" | "nyc" | "c8"
        | "tsc" | "vue-tsc" | "svelte-check" | "eslint" | "stylelint" | "tslint" | "webpack"
        | "webpack-cli" | "rollup" | "parcel" | "tsup" | "wdio" | "testcafe" | "turbo"
        | "sonar-scanner" | "gotestsum" | "staticcheck" | "mvn" | "mvnw" | "gradle" | "gradlew"
        | "ant" | "sbt" | "msbuild" | "pytest" | "py.test" | "tox" | "nox" | "mypy" | "pyright"
        | "pylint" | "rspec" | "phpunit" | "pest" | "phpstan" | "psalm" | "xcodebuild"
        | "ninja" | "ctest" | "scons" | "earthly" => None,
        "vite" => Some(&["build", "optimize"]),
        "next" => Some(&["build", "lint"]),
        "nuxt" | "nuxi" => Some(&["build", "generate"]),
        "astro" => Some(&["build", "check"]),
        "ng" => Some(&["build", "b", "test", "t", "e2e", "lint"]),
        "react-scripts" => Some(&["build", "test"]),
        "playwright" => Some(&["test", "install"]),
        "cypress" | "golangci-lint" | "coverage" => Some(&["run"]),
        "lerna" => Some(&["run", "exec", "bootstrap"]),
        "sonarless" | "sonarless-mcp" => Some(&["scan"]),
        "go" => Some(&["test", "build", "vet", "install", "generate"]),
        "cargo" => Some(&[
            "build",
            "b",
            "test",
            "t",
            "check",
            "c",
            "clippy",
            "bench",
            "nextest",
            "doc",
            "install",
            "tarpaulin",
            "llvm-cov",
        ]),
        "bazel" | "bazelisk" | "buck2" => Some(&["build", "test", "run", "coverage"]),
        "dotnet" => Some(&["build", "test", "publish", "restore", "pack", "msbuild"]),
        "maturin" => Some(&["build", "develop"]),
        "pip" | "pip3" => Some(&["install", "wheel"]),
        "rails" => Some(&["test", "assets:precompile"]),
        "composer" => Some(&["install", "update", "require", "test"]),
        "mix" => Some(&["test", "compile", "deps.get", "dialyzer", "credo"]),
        "swift" | "flutter" => Some(&["build", "test"]),
        "dart" => Some(&["test", "compile"]),
        "pod" => Some(&["install"]),
        "cmake" => Some(&["--build"]),
        "meson" => Some(&["compile", "test"]),
        "buildah" => Some(&["bud", "build"]),
        _ => return None,
    })
}

fn tool_is_heavy(name: &str, words: &[String]) -> bool {
    match tool_rule(name) {
        None => false,
        Some(None) => true,
        Some(Some(subs)) => tail(words, 1)
            .iter()
            .find(|word| {
                (!word.starts_with('-') && !word.starts_with('+')) || subs.contains(&word.as_str())
            })
            .is_some_and(|word| subs.contains(&word.as_str())),
    }
}

/// Whether a command line starts a dev server.
fn serves(words: &[String], depth: usize) -> bool {
    let Some(first) = words.first() else {
        return false;
    };
    if depth > 6 {
        return true;
    }
    let name = base_name(first);
    let at = positional(words, 1, PM_VALUES);
    let command = words.get(at).map(String::as_str);
    let inner = |from: usize| serves(tail(words, from), depth + 1);
    let next = |from: usize| words.get(from).map_or("", String::as_str);
    match name.as_str() {
        "npx" | "bunx" | "pnpx" => inner(at),
        "corepack" => inner(1),
        "vite" => !matches!(command, Some("build" | "optimize")),
        "npm" | "pnpm" | "yarn" | "bun" | "deno" => match command {
            None => false,
            Some("start") => true,
            Some(verb) if EXEC.contains(&verb) => inner(positional(words, at + 1, PM_VALUES)),
            Some("workspace") if name == "yarn" => server_script(next(at + 2)) || inner(at + 2),
            Some(verb) if NPM_RUN.contains(&verb) || verb == "task" => {
                let script = positional(words, at + 1, PM_VALUES);
                server_script(next(script)) || (name == "bun" && inner(script))
            }
            Some(verb) => {
                !matches!(name.as_str(), "npm" | "deno") && (server_script(verb) || inner(at))
            }
        },
        _ if is_python(&name) => {
            words
                .iter()
                .any(|word| word == "http.server" || word == "runserver")
                || words
                    .iter()
                    .position(|word| word == "-m")
                    .is_some_and(|m| inner(m + 1))
        }
        _ if VENVS.contains(&name.as_str()) || name == "bundle" => {
            matches!(command, Some("run" | "exec")) && inner(positional(words, at + 1, PM_VALUES))
        }
        "make" | "gmake" => tail(words, 1).iter().any(|word| server_script(word)),
        "ng" | "webpack" | "webpack-cli" => matches!(command, Some("serve" | "s" | "server")),
        "next" | "nuxt" | "nuxi" | "astro" | "storybook" | "react-scripts" => {
            matches!(command, Some("dev" | "start" | "preview"))
        }
        "rails" => matches!(command, Some("server" | "s")),
        "mix" => command == Some("phx.server"),
        _ => false,
    }
}

/// A pattern of `workit lock heavy add` or the repository's checks file: its words begin the line.
fn matches_pattern(pattern: &str, words: &[String]) -> bool {
    let mut wanted = pattern.split_whitespace().enumerate().peekable();
    wanted.peek().is_some()
        && wanted.all(|(at, want)| {
            words.get(at).is_some_and(|word| {
                glob_matches(want, word) || (at == 0 && glob_matches(want, &base_name(word)))
            })
        })
}

fn glob_matches(pattern: &str, text: &str) -> bool {
    let mut parts = pattern.split('*');
    let Some(mut rest) = parts.next().and_then(|start| text.strip_prefix(start)) else {
        return false;
    };
    let mut parts = parts.peekable();
    if parts.peek().is_none() {
        return rest.is_empty();
    }
    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            return rest.ends_with(part);
        }
        match rest.find(part) {
            Some(at) => rest = rest.get(at + part.len()..).unwrap_or(""),
            None => return false,
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn given_a_pattern_with_a_star_when_matched_then_only_whole_words_count() {
        for (pattern, text, matched) in [
            ("test:*", "test:unit", true),
            ("test:*", "test", false),
            ("a*b*c", "a-b-c", true),
            ("a*b", "a-b-c", false),
            ("make", "makefile", false),
        ] {
            assert_eq!(glob_matches(pattern, text), matched, "{pattern} {text}");
        }
    }
}
