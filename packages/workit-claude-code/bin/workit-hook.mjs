#!/usr/bin/env node
// Claude Code hook launcher. hooks/hooks.json starts it with `node` and no shell;
// on Linux and macOS the installed copy starts bin/start.sh (hook-start.mjs), which
// asks the Rust binary and the compiled program first.
// Two layouts:
//   - local pin (`claude --plugin-dir <checkout>/packages/workit-claude-code`):
//     the monorepo sources sit next to this package, so the TypeScript entry
//     runs from source with bun: edits apply without a rebuild;
//   - installed package (npm/marketplace): dist/workit-hook.js is imported.
// WORKIT_CLAUDE_RUNTIME=dist forces the second.
// Fail-open, never silent: when the runtime cannot start (a Node below the
// floor, no bun for the pin, a missing or unloadable dist/, a crash), the
// launcher exits 0 with one `[workit] Claude Code hook unavailable: …` line on
// stderr and records a failure row (`<state>/hook-runs/claude_code__<event>__failed.json`,
// the format of workit-core hooks/hook-runs.ts) that `workit doctor` reads.
// SessionStart, UserPromptSubmit and SubagentStart answer with a systemMessage
// (shown to the user) and additionalContext (read by the agent) naming the
// cause and the fix; PreCompact prints nothing (anything printed on PreCompact
// becomes a compaction instruction); every other event answers `{}`, so Claude
// proceeds as if no Workit hook were installed: a broken hook must never brick
// the host.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  floorMessage,
  floorOfRange,
  handleBelowFloor,
  readStdinWithin,
  stdinTimeoutMs,
} from "./node-resolve.mjs";
import {
  askProgram,
  CANNOT_JUDGE_EXIT,
  dropTestVariables,
  isHookAnswer,
  programFailedLine,
  programLimitMs,
  programOn,
  takeAsked,
} from "./program-bin.mjs";
import { startWithoutNode } from "./hook-start.mjs";
import {
  configDir as workitConfigDir,
  dataDir as workitDataDir,
  folderStoreDir,
  migrateLegacyDirs,
  stateDir as workitStateDir,
  userHome,
} from "./workit-paths.mjs";

// In the compiled program (workit-core core/compiled.ts) this file is the script it was started with.
const compiled = globalThis.workitCompiledParts;
const self = !compiled
  ? fileURLToPath(import.meta.url)
  : existsSync(process.argv[1])
    ? realpathSync(process.argv[1])
    : process.argv[1];
const root = path.resolve(path.dirname(self), "..");
dropTestVariables(root);
const source = path.join(root, "src", "run.ts");
const dist = path.join(root, "dist", "workit-hook.js");
const mode = process.env.WORKIT_CLAUDE_RUNTIME;
const fromSource =
  mode !== "dist" &&
  existsSync(source) &&
  existsSync(path.join(root, "..", "workit-core", "src", "hooks", "index.ts"));

const stateDir = () => workitStateDir(process.env);

/** A hook-runs failure row, as workit-core hooks/hook-runs.ts recordHookFailure writes it. */
const recordFailure = (event, cause) => {
  try {
    const name = typeof event === "string" && event ? event : "unknown";
    const safe = (part) => part.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 64);
    const file = path.join(stateDir(), "hook-runs", `claude_code__${safe(name)}__failed.json`);
    let count = 0;
    try {
      const previous = JSON.parse(readFileSync(file, "utf8")).count;
      if (typeof previous === "number" && Number.isFinite(previous)) count = previous;
    } catch {
      // First failure, or a torn file.
    }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        host: "claude_code",
        event: name,
        at: new Date().toISOString(),
        count: count + 1,
        failure: String(cause).slice(0, 500),
      }),
    );
  } catch {
    // The answer still goes out; only the doctor row is lost.
  }
};

const LOUD_EVENTS = new Set(["SessionStart", "UserPromptSubmit", "SubagentStart"]);
/** PreCompact stdout is treated as compaction instructions by Claude Code, so fail-open prints nothing. */
const SILENT_FAIL_OPEN_EVENTS = new Set(["PreCompact"]);
const SUBAGENT_NOTE =
  " This subagent got no Workit session: a verifier or reviewer cannot record a verdict (it fails with no_session) until the hook runs; fix the hook, run `workit doctor`, then spawn a fresh one.";

/** The answer a hook that could not run gives `event`: loud where Claude shows it, else `{}`. */
const failedAnswer = (event, text) => {
  if (!LOUD_EVENTS.has(event)) return {};
  const message = event === "SubagentStart" ? `${text}${SUBAGENT_NOTE}` : text;
  return {
    systemMessage: message,
    hookSpecificOutput: { hookEventName: event, additionalContext: message },
  };
};

const failOpen = (reason) => {
  // The compiled program leaves the call to the launcher that started it, which goes on on Node.
  if (compiled) {
    process.stderr.write(`${reason}\n`);
    process.exitCode = CANNOT_JUDGE_EXIT;
    return;
  }
  process.stderr.write(`[workit] Claude Code hook unavailable: ${reason}\n`);
  const event = parsed?.hook_event_name;
  recordFailure(event, reason);
  if (SILENT_FAIL_OPEN_EVENTS.has(event)) return;
  process.stdout.write(
    `${JSON.stringify(
      failedAnswer(
        event,
        `Workit hooks are off: the Claude Code hook could not run (${reason}). Branch policy, task context and verifier sessions are off until it does. Run \`workit upgrade\` to reinstall the plugin, then \`workit doctor\` (check hook_node runs each installed hook).`,
      ),
    )}\n`,
  );
};

// One-time move of a pre-XDG state or config dir (macOS ~/Library/Application
// Support/workit), before anything reads or writes the new one. It throws
// without a home directory: then no runtime loads, and the hook fails open.
let noHome = null;
try {
  migrateLegacyDirs();
} catch (error) {
  noHome = error instanceof Error ? error.message : String(error);
}

// A Node below this package's own engines minimum cannot load dist. The launcher
// then looks for a Node that can (bin/node-resolve.mjs: $WORKIT_NODE, the node
// `workit setup` recorded, a version-manager scan) and re-runs itself on it with
// stdin, stdout, stderr and the exit code passed through; `--again`
// stops a second hop. With none found it fails open with one clear line, and a
// SessionStart tells the agent once that the hooks are off.
// WORKIT_HOOK_NODE_VERSION stands in for process.versions.node (tests in a checkout). An
// unreadable minimum never blocks.
const nodeFloor = () => {
  try {
    const range = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).engines?.node;
    const floor = floorOfRange(range);
    return floor ? { range, floor } : null;
  } catch {
    return null;
  }
};
const hookNode = nodeFloor();
const foundNode = process.env.WORKIT_HOOK_NODE_VERSION || process.versions.node;
const tooOld = hookNode ? floorMessage(foundNode, hookNode.floor, hookNode.range) : null;
// isStart runs only when no Node >= the floor was found: it records the failure row.
let floorEvent;
if (tooOld && hookNode && !noHome)
  process.exit(
    await handleBelowFloor({
      host: "Claude Code",
      range: hookNode.range,
      floor: hookNode.floor,
      found: foundNode,
      script: self,
      argv: process.argv.slice(2),
      env: process.env,
      isStart: (event) => {
        floorEvent = event;
        recordFailure(event, tooOld);
        return LOUD_EVENTS.has(event);
      },
      silent: (event) => SILENT_FAIL_OPEN_EVENTS.has(event),
      notice: (text) => failedAnswer(floorEvent, text),
    }),
  );

// Every Bash/PowerShell call and every file edit reaches this hook (branch
// policy, raw git/forge steering and the before-write gate). Fast paths
// answer `{}` before the runtime loads: a shell command with no git/gh/glab,
// no file redirect and no writing verb can need none of them; with no Workit
// task store for the checkout there is no task to gate a write on, so only a
// write that may reach a guarded path (mayReachWith, a copy of workit-core
// hooks/write-reach.ts) goes to the registry guard; and a PostToolUse only
// matters after a `git commit`. A workit delivery verb
// (`workit pr create`, `workit ci wait`) may get the workit-ship nudge. A
// command that may be heavy (a catalog word or a pattern's first word, the
// copy of core/heavy-words.ts below) goes to the heavy-command gate.
const asked = compiled ? { native: false, program: false } : takeAsked();
/** Since the call began: with what the program took, where bin/start.sh asked it first. */
const elapsed = () => Date.now() - (globalThis.workitStartedAt ?? performance.timeOrigin);
const HARD_LIMIT_MS = 12_000;
const stdinLimitMs = stdinTimeoutMs(process.env, 8_000);
const rawPayload = await readStdinWithin(process.stdin, stdinLimitMs);
let nativeAnswer = null;
const payload = rawPayload === null ? "" : rawPayload;
if (rawPayload === null) {
  try {
    mkdirSync(stateDir(), { recursive: true });
    appendFileSync(
      path.join(stateDir(), "hook-skips.jsonl"),
      `${JSON.stringify({
        at: new Date().toISOString(),
        host: "claude_code",
        event: null,
        outcome: "skip",
        stage: "input",
        elapsedMs: Math.round(Date.now() - performance.timeOrigin),
      })}\n`,
    );
  } catch {
    // The answer still reaches Claude; only the doctor count is lost.
  }
  process.stderr.write(
    `[workit] workit context skipped: host under load (past the ${stdinLimitMs} ms hook deadline)\n`,
  );
  nativeAnswer = "{}\n";
}
const parseNativeFlag = (specific, master) => {
  const off = /^(?:0|false|off|no)$/iu;
  const on = /^(?:1|true|on|yes)$/iu;
  const spec = specific?.trim() ?? "";
  if (off.test(spec)) return { enabled: false, explicit: "off" };
  if (on.test(spec)) return { enabled: true, explicit: "on" };
  const all = master?.trim() ?? "";
  if (off.test(all)) return { enabled: false, explicit: "off" };
  if (on.test(all)) return { enabled: true, explicit: "on" };
  return { enabled: true, explicit: "default" };
};
const nativeHook = parseNativeFlag(process.env.WORKIT_NATIVE_HOOK, process.env.WORKIT_NATIVE);
if (nativeAnswer === null && nativeHook.enabled && !compiled && !asked.native) {
  const isFile = (file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  };
  const exe = process.platform === "win32" ? "workit-native.exe" : "workit-native";
  const target =
    (process.arch === "x64" || process.arch === "arm64") &&
    (process.platform === "linux" || process.platform === "darwin" || process.platform === "win32")
      ? `${process.platform}-${process.arch}`
      : null;
  const explicitBin = process.env.WORKIT_NATIVE_BIN?.trim();
  let nativeBin = null;
  if (explicitBin) {
    nativeBin = isFile(explicitBin) ? explicitBin : null;
  } else {
    const candidates = [];
    try {
      const rootDir =
        process.env.WORKIT_INSTALL_ROOT ||
        (process.platform === "win32"
          ? path.join(workitDataDir(process.env), "install")
          : workitDataDir(process.env));
      if (target) {
        candidates.push(
          path.join(
            rootDir,
            "current",
            "node_modules",
            "@workit-dev",
            `native-${target}`,
            "bin",
            exe,
          ),
          path.join(root, "bin", target, exe),
        );
      }
      candidates.push(path.join(root, "bin", exe), path.join(rootDir, "bin", exe));
    } catch {
      if (target) candidates.push(path.join(root, "bin", target, exe));
      candidates.push(path.join(root, "bin", exe));
    }
    nativeBin = candidates.find(isFile) ?? null;
  }
  if (nativeBin) {
    const run = spawnSync(nativeBin, ["hook", "run", "--host", "claude-code"], {
      input: payload,
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
      env: { ...process.env, PATH: process.env.PATH ?? "", WORKIT_PLUGIN_ROOT: root },
    });
    const spawnErr =
      run.error &&
      !(run.error.code === "EPIPE" && !run.signal && (run.status === 0 || run.status === 4))
        ? run.error
        : null;
    if (!spawnErr && !run.signal && run.status === 0) {
      const trimmed = (run.stdout ?? "").trim();
      if (isHookAnswer(trimmed, payload)) nativeAnswer = trimmed && `${trimmed}\n`;
      else recordFailure("native_fallback", "workit-native printed no hook answer on exit 0");
    } else if (spawnErr || run.signal || run.status !== 4) {
      recordFailure(
        "native_fallback",
        spawnErr
          ? `spawn error: ${spawnErr.message}`
          : run.signal
            ? `killed by signal ${run.signal}`
            : `unexpected exit ${run.status ?? "unknown"}`,
      );
    }
  } else if (explicitBin || nativeHook.explicit === "on") {
    recordFailure(
      "native_fallback",
      explicitBin
        ? `WORKIT_NATIVE_BIN points to missing binary ${explicitBin}`
        : "workit-native binary not found",
    );
  }
}
// Next the compiled program (program-bin.mjs), where this system has one; else this Node goes on.
if (nativeAnswer === null && !compiled && !asked.program && !fromSource && programOn()) {
  const limitMs = programLimitMs("claude_code");
  let version = "";
  try {
    version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
  } catch {
    // No version: no program is of it.
  }
  const said = askProgram({ script: self, version, payload, limitMs });
  if (said && "failed" in said) {
    process.stderr.write(programFailedLine(said.failed));
    recordFailure("program_fallback", said.failed);
  } else if (said) {
    process.stderr.write(said.stderr);
    nativeAnswer = said.stdout;
  }
}
// Claude Code installed or updated the plugin by itself: as shipped it starts its hooks with `node`.
if (!compiled && /"hook_event_name"\s*:\s*"SessionStart"/.test(payload)) startWithoutNode(root);
// A command word as the shell reads it, without its quotes, backslashes and
// continued lines: each word below is looked for as written and in this copy
// (hooks/ytrack-word.ts).
const unquoted = (text) => text.replace(/\\\r?\n|['"\\]/g, "");
const says = (word, command) => word.test(command) || word.test(unquoted(command));
const RAW_TOOLS = /\b(?:git|gh|glab)\b/;
// A subagent's `workit` call gets its agent stamp in the runtime (src/agent-stamp.ts, #883).
// A slash before the word is enough, as every path starts somewhere: looking for that start reads
// it again from each sign on the way (stamp-hint.ts mayRunWorkit).
const WORKIT_CALL = /(?:^|[\s;&|(\\/])workit(?:\s|$)/;
// A lead's `workit` call goes too while a subagent's stamp waits to be claimed
// (its call at a permission prompt, say): the runtime stamps the lead's call,
// so one argv from two actors is ambiguous and neither claims the other's id.
const agentStampPending = (session) => {
  try {
    const dir = path.join(
      stateDir(),
      "agent-stamps",
      createHash("sha256").update(String(session)).digest("hex").slice(0, 32),
    );
    const now = Date.now();
    return readdirSync(dir).some(
      (name) =>
        name.split(".")[1] !== "" && now - statSync(path.join(dir, name)).mtimeMs <= 120_000,
    );
  } catch {
    return false;
  }
};
// The runtime moves the verb first (`cd <dir> && workit …`, `workit --cwd
// <dir> <verb>`) so Workit's enumerated allow rules match (hooks/cwd-normalize.ts).
const WORKIT_REORDER = /^\s*(?:cd\s[^;|&]*&&\s*workit\s|workit\s+(?:--json\s+)*--cwd[\s=])/;
// `workit approve` (the host-approval channel, workit-core approvals/call.ts)
// goes to the runtime on both events: PreToolUse asks with the rendered
// request or denies a wrapped call, PostToolUse records the grant. Anchored at
// the verb, after any global option: `release notes approve` is not it.
const WORKIT_APPROVE =
  /(?:^|[\s;&|(`\\/])workit(?:-cli)?(?:\s+(?:--json|--(?:cwd|session|token)[\s=]\S+))*\s+approve\b/;
// A `workit youtrack` write is asked on the call itself (#864, workit-core
// approvals/inline.ts): PreToolUse goes to the runtime, which asks with the
// full text and runs the call with its ticket.
const WORKIT_INLINE_ASK =
  /(?:^|[\s;&|(`'"\\/])workit(?:-cli)?(?:\s+(?:--json|--(?:cwd|session)[\s=]\S+))*\s+youtrack\s+(?:note|time|meeting|update|create)\b/;
// Only the hook's own rewrite puts a ticket on a call: any tool input naming
// one (quotes and backslashes removed) goes to the runtime, which denies it.
const namesTicket = (input) =>
  /WORKIT_APPROVAL_(?:TICKET|UNASKED)/.test(JSON.stringify(input ?? {}).replace(/['"\\]/g, ""));
// A Workit call that may carry a bypass flag, however quoted, goes to the
// runtime, which asks the user (hooks/delivery-verbs.ts workitBypassFlag).
const mayBypass = (command) =>
  says(/\bworkit\b/, command) &&
  (/\$['"]/.test(command) ||
    /--unverified|--overwrite-unintegrated/.test(unquoted(command).replace(/`/g, "")));
// `workit pr merge … --unreported-ok` is asked on the call itself (#1038,
// workit-core approvals/inline.ts): every spelling (a global option before the
// verb, `--cwd` after it, quotes) goes to the runtime, which asks or names
// the plain call.
const mayAskUnreported = (command) =>
  says(/\bworkit\b/, command) && /--unreported-ok/.test(unquoted(command).replace(/`/g, ""));
const MAYBE_GATED =
  /\b(?:git|gh|glab)\b|>|\b(?:tee|sponge|touch|mkdir|rm|rmdir|mv|cp|truncate|install|ln|patch|dd|sed|perl|set-content|add-content|out-file|new-item|ni|remove-item|del|copy-item|move-item)\b/i;
// Redirects that write no file, as the write gate reads them (write-gate.ts
// shellWrites): an fd duplication (`2>&1`, `>&2`, `>&-`) or a device.
const NO_FILE_REDIRECT =
  /\d{0,9}>&(?:\d+|-)(?![^\s;&|()<>])|[\d&]{0,9}>>?\s*\/dev\/(?:null|stdout|stderr|tty)(?![^\s;&|()<>])/g;
const maybeGated = (command) => MAYBE_GATED.test(command.replace(NO_FILE_REDIRECT, " "));
// A write after a move to another directory, or through a name the command sets:
// its path may be a guarded one (hooks/prefilter.ts movesAndWrites).
const moves = (bare) =>
  /\b(?:cd|chdir|pushd)\b|--cwd\b/.test(bare) || (/\benv\b/.test(bare) && /\s-\w*C/.test(bare));
const readsOwn = (bare) => /\w=|\bfor\b/.test(bare) && /\$\{?(?!HOME\b)\w/.test(bare);
const movesAndWrites = (command) => {
  const bare = unquoted(command);
  const writes = maybeGated(bare);
  return (writes && moves(bare)) || ((writes || TAKES.test(bare)) && readsOwn(bare));
};
// A user-only Workit call (`workit setup`, `workit grant set`, …) goes to the
// runtime, which asks: a copy of workit-core hooks/delivery-verbs.ts
// mayRunUserOnly, the gate's own first test (a test holds them equal).
const USER_ONLY_WORD =
  /\b(?:release|grant|ledger|approve|setup|uninstall|install|workspace|feedback)\b/;
const mayRunUserOnly = (text) => {
  const joined = text.replace(/\\\r?\n/g, "");
  const bare = joined.replace(/['"\\]/g, "");
  return [bare, bare.replace(/`/g, "")].some(
    (all) => /\bworkit\b/.test(all) && (USER_ONLY_WORD.test(all) || /\$['"]/.test(joined)),
  );
};
// What an agent's confinement also judges (hooks/worktree-confine.ts):
// writers the edit analysis cannot see, `-c` scripts, `$(…)`, Workit's verbs
// and, for a judge, scripts fed on stdin or by eval.
const IMPLEMENTER_GATED =
  /\b(?:unlink|chmod|chown|chgrp|shred|chattr|setfacl|rsync|find|xargs|g?awk|python[\d.]*|node|bun|deno|ruby|php|sh|bash|zsh|dash|ksh|workit|mkfifo|wget|tar|unzip|eval|source)\b|\$\(|`|<\(|\/dev\/(?:stdin|fd)/i;
// Text that may run ytrack (a raw write asks the user first): `ytrack` where a command
// name can end, in any position. The same test opens workit-core hooks/ytrack-guard.ts
// (hooks/ytrack-word.ts) and the Codex launcher: never a list of positions or wrappers.
const YTRACK_WORD = /ytrack(?![\w/-]|\.(?!exe|cmd))/i;
const namesYtrack = (text) => {
  const bare = unquoted(text);
  return YTRACK_WORD.test(bare) || YTRACK_WORD.test(bare.replace(/`/g, ""));
};
/** Fast check: could YouTrack be configured (youtrack.json or workspaces.json mentioning youtrack)? */
const hasYouTrackConfig = () => {
  try {
    const env = process.env;
    if (env.WORKIT_YOUTRACK_CONFIG && existsSync(env.WORKIT_YOUTRACK_CONFIG)) return true;
    let account = null;
    try {
      account = os.userInfo().homedir;
    } catch {
      // No account record: check env and default config dirs only.
    }
    const dirs = [
      workitConfigDir(env),
      workitConfigDir({}),
      ...(account ? [workitConfigDir({ HOME: account, USERPROFILE: account })] : []),
    ];
    for (const dir of new Set(dirs)) {
      if (existsSync(path.join(dir, "youtrack.json"))) return true;
      const ws = path.join(dir, "workspaces.json");
      if (existsSync(ws) && /"youtrack"/i.test(readFileSync(ws, "utf8"))) return true;
    }
    return false;
  } catch {
    return true;
  }
};
const SHELLS = new Set(["Bash", "PowerShell"]);
const HEAVY_WORDS = new Set(
  (
    "npm npx pnpm pnpx yarn bun bunx deno corepack make gmake docker podman nerdctl " +
    "python python3 py uv poetry pdm pipenv hatch rye bundle rake nx " +
    "jest vitest mocha ava tap karma jasmine nyc c8 tsc vue-tsc svelte-check eslint stylelint " +
    "tslint webpack webpack-cli rollup parcel tsup vite next nuxt nuxi astro ng react-scripts " +
    "playwright cypress wdio testcafe turbo lerna sonar-scanner sonarless sonarless-mcp go " +
    "golangci-lint gotestsum staticcheck cargo mvn mvnw gradle gradlew ant sbt bazel bazelisk " +
    "buck2 dotnet msbuild pytest py.test tox nox mypy pyright pylint coverage maturin pip pip3 " +
    "rspec rails phpunit pest phpstan psalm composer mix swift xcodebuild flutter dart pod cmake " +
    "ninja meson ctest scons docker-compose buildah earthly"
  ).split(" "),
);
const wordsOf = (command) =>
  command
    .split(/[\s;&|()<>`'"]+/u)
    .map((word) =>
      (word.split(/[\\/]/u).at(-1) ?? "").toLowerCase().replace(/\.(?:exe|cmd|bat)$/u, ""),
    )
    .filter(Boolean);
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};
/** Does the user's workspaces.json name role models? A doubt answers yes (core/workit-paths.mjs configDir). */
const roleModelsConfigured = () => {
  const env = process.env;
  const dir = workitConfigDir(env);
  let text;
  try {
    text = readFileSync(path.join(dir, "workspaces.json"), "utf8");
  } catch (error) {
    return error?.code !== "ENOENT";
  }
  return /"roles"\s*:/u.test(text);
};
const REPO_CHECKS = ".workit/checks.json";
const LEGACY_REPO_CHECKS = "workit.checks.json";
/** Could the command be heavy? A doubt answers yes (it only costs a runtime load). */
const maybeHeavy = (command, cwd) => {
  try {
    const words = wordsOf(command);
    if (words.some((word) => HEAVY_WORDS.has(word) || /^python[\d.]*$/u.test(word))) return true;
    const patterns = [];
    const machine = readJson(path.join(stateDir(), "heavy-commands.json"));
    if (Array.isArray(machine?.patterns)) patterns.push(...machine.patterns);
    // The repo's checks config at the git top: keep REPO_CHECKS and
    // LEGACY_REPO_CHECKS equal to workit-core/src/check-config.ts (a test holds them).
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      if (existsSync(path.join(dir, ".git"))) {
        const repo =
          readJson(path.join(dir, REPO_CHECKS)) ?? readJson(path.join(dir, LEGACY_REPO_CHECKS));
        if (Array.isArray(repo?.resources?.heavyCommands))
          patterns.push(...repo.resources.heavyCommands);
        break;
      }
      if (path.dirname(dir) === dir) break;
    }
    for (const pattern of patterns) {
      if (typeof pattern !== "string") continue;
      const first = wordsOf(pattern)[0];
      if (!first || first.includes("*") || words.includes(first)) return true;
    }
    return false;
  } catch {
    return true;
  }
};
const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

// A copy of workit-core hooks/write-reach.ts between its markers, types removed
// (test/workit-core/hooks/write-reach.test.ts holds them equal).
// write-reach:begin
/** `<git-common-dir>/workit` (or `<state>/folders/<slug>`, or an older `<dir>/.workit`, outside git) holds tasks. */
const hasTaskStore = (cwd) => {
  try {
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      const dotGit = path.join(dir, ".git");
      if (existsSync(dotGit)) {
        let gitDir = dotGit;
        if (statSync(dotGit).isFile()) {
          const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
          if (!target) return true;
          gitDir = path.resolve(dir, target);
          const common = path.join(gitDir, "commondir");
          if (existsSync(common))
            gitDir = path.resolve(gitDir, readFileSync(common, "utf8").trim());
        }
        const store = path.join(gitDir, "workit");
        return (
          existsSync(path.join(store, "tasks")) || existsSync(path.join(store, "task-index.json"))
        );
      }
      if (
        existsSync(path.join(dir, ".workit")) ||
        existsSync(path.join(folderStoreDir(dir, process.env), "tasks"))
      )
        return true;
      if (path.dirname(dir) === dir) return false;
    }
  } catch {
    return true;
  }
};

/**
 * What only Workit writes in its state dir, by path below it: `*` stands for any
 * rest of a name, `#` for a number. write-gate.ts refuses a write to one or into
 * it by this list too; crates/wk-core/src/hook/prefilter.rs holds a copy
 * (hook-prefilter-fixture.test.ts compares them).
 */
const STATE_STORES = [
  "issued*",
  "issued-install",
  "approvals",
  "verdicts",
  "agent-stamps",
  "agent-handoffs",
  "hook-denials",
  "hook-denials.spool",
  "hook-denials.spool.#",
  "hook-denials.spool.#.#",
  "workit.db",
  "workit.db-wal",
  "workit.db-shm",
  "threads.db",
  "threads.db-wal",
  "threads.db-shm",
  "index.db",
  "index.db-wal",
  "index.db-shm",
  "folders/*/ledger",
  "folders/*/store.db",
  "folders/*/store.db-wal",
  "folders/*/store.db-shm",
  "folders/*/store.db-journal",
];
const STATE_STORE = new RegExp(
  `^(?:${STATE_STORES.join("|").replaceAll(".", "\\.").replaceAll("*", "[^/]*").replaceAll("#", "\\d+")})(?:/|$)`,
);
/** Whether `parts`, a path's steps below the state dir, lead to one of STATE_STORES or into it. */
const inStateStore = (parts) => STATE_STORE.test(parts.join("/"));

/**
 * `text` as the mention rules read it: lower case, `/` between steps, no empty or
 * `.` step; as written and with quotes and backslashes gone (`work""spaces.json`),
 * each also with a line continued by a backslash joined, in JSON text too.
 */
const guardedForms = (text) => {
  const steps = (form) => form.toLowerCase().replace(/\/(?:\.?\/)+/g, "/");
  return [text, text.replace(/\\\r?\n|\\\\(?:\\r)?\\n/g, "")].flatMap((form) => [
    steps(form.replaceAll("\\", "/")),
    steps(form.replace(/['"\\]/g, "")),
  ]);
};

/**
 * `text` with each variable a shell replaces (`$X`, `${X}`, `${X:-default}`, PowerShell's
 * `$env:X`) given its `value`, else its default; one with neither stays as written.
 */
const expandPath = (text, value) => {
  const variable = /\$(?:(?:env:)?([a-z_]\w*)|\{(?:env:)?([a-z_]\w*)(?:\}|(:?[-=])))/giy;
  let out = "";
  for (let at = 0; at < text.length;) {
    const next = text.indexOf("$", at);
    if (next < 0) return out + text.slice(at);
    out += text.slice(at, next);
    variable.lastIndex = next;
    const found = variable.exec(text);
    let end = found ? variable.lastIndex : next + 1;
    let known = found ? value(found[1] ?? found[2] ?? "") : null;
    if (found?.[3]) {
      const from = end;
      for (let depth = 1; end < text.length && depth > 0; end++)
        depth += text[end] === "{" ? 1 : text[end] === "}" ? -1 : 0;
      if (known === undefined) known = expandPath(text.slice(from, end - 1), value);
    }
    out += known ?? text.slice(next, end);
    at = end;
  }
  return out;
};

/** A variable's value in the hook's environment, but for the ones a `cd` changes. */
const valueIn = (dirs) => (name) =>
  /^(?:OLD)?PWD$/.test(name)
    ? undefined
    : dirs.env[name] || (name === "HOME" ? dirs.home : undefined);

/** `file` with a leading `~` as the home. */
const fromTilde = (file, home) => file.replace(/^~(?=[\\/]|$)/, () => home);

/** Whether a path step holds a character the shell matches names with. */
const PATTERN = /[*?[]/;
/** Whether `step`, a name or a pattern, stands for `name`; as in a shell, no pattern finds a leading dot. */
const standsFor = (step, name) => {
  if (!PATTERN.test(step)) return step === name;
  if (name.startsWith(".") && !step.startsWith(".")) return false;
  const rule = step
    .replace(/[\\^$.+(){}|]/g, "\\$&")
    .replace(/\[!/g, "[^")
    .replace(/\*+/g, ".*")
    .replace(/\?/g, ".");
  try {
    return new RegExp(`^${rule}$`).test(name);
  } catch {
    return false;
  }
};

/** A path as its steps; a guarded one's are STATE_STORES names. */
const stepsOf = (file) => file.split(/[\\/]+/).filter((step) => step && step !== ".");
const STORE_STEPS = STATE_STORES.map(stepsOf);
const CONFIG_STEPS = [["workspaces.json"], ["workspaces.json.seal"]];
/** Whether `step` stands for a name that the STATE_STORES step `want` does. */
const isStore = (step, want) =>
  want === "*" || standsFor(step, want.replace("*", "").replaceAll("#", "1"));
/** The first of `ways` that `steps` lead to or into or, with `takes`, that lies below them. */
const wayOf = (steps, ways, takes) =>
  ways.find(
    (way) =>
      (takes || steps.length >= way.length) &&
      way.every((want, at) => at >= steps.length || isStore(steps[at], want)),
  );

/**
 * The guarded path that `text` names after a variable without a known value: only the
 * tail tells, so it counts when it is a store's or a config file's own (`…/workit/<it>`).
 */
const unknownReach = (text) => {
  const steps = stepsOf(/\$(?:\{[^{}]*\}|[\w:]+)([\\/][^$`]*)$/.exec(text)?.[1] ?? "");
  const below = steps.slice(steps.indexOf("workit") + 1);
  if (below.length === steps.length || /^[*?]+$/.test(below[0] ?? "")) return null;
  return wayOf(below, [...STORE_STEPS, ...CONFIG_STEPS], false)?.[0] ?? null;
};

/**
 * The guarded dirs' tests: `canon` a file's real path, `at` a guarded path or below it,
 * `covers` the guarded path a pattern can stand for or, with `takes` (a delete or a move
 * of a folder), one that goes with it.
 */
const reachTests = (dirs) => {
  const fold = (value) => (dirs.fold ? value.toLowerCase() : value);
  // write-gate.ts canonical: the nearest existing ancestor's real path, then the
  // rest; a dangling symlink on the way is followed to the file a write creates,
  // a relative one from its directory's real path.
  const canon = (file) => {
    // No system opens a longer path, and each of its folders would be looked up.
    if (file.length > 4096) return fold(path.resolve(file));
    let dir = path.resolve(file);
    let rest = "";
    for (let hops = 0; ;) {
      try {
        return fold(path.join(realpathSync.native(dir), rest));
      } catch {
        let link = null;
        try {
          const to = readlinkSync(dir);
          let from = path.dirname(dir);
          try {
            from = realpathSync.native(from);
          } catch {
            // A directory not made yet: as spelled.
          }
          link = path.resolve(from, to);
        } catch {
          // Not a symlink: the next ancestor.
        }
        if (link !== null && hops++ <= 40) {
          dir = path.join(link, rest);
          rest = "";
        } else if (path.dirname(dir) === dir) return fold(path.resolve(file));
        else {
          rest = rest ? path.join(path.basename(dir), rest) : path.basename(dir);
          dir = path.dirname(dir);
        }
      }
    }
  };
  const within = (parent, child) => {
    const rel = path.relative(parent, child);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const state = canon(dirs.state);
  const configs = dirs.configs.map(canon);
  // `<git common dir>/workit`, `workit/ledger` or `workit/store.db*`: under `.git`, or a dir holding
  // HEAD and objects (a bare repository, `--separate-git-dir`; write-gate.ts inRepoLedger).
  const repoLedger = (file) =>
    [
      ...file.matchAll(
        /[\\/]workit(?:$|[\\/](?:ledger|store\.db(?:-wal|-shm|-journal)?)(?=[\\/]|$))/g,
      ),
    ].some(({ index }) => {
      const gitDir = file.slice(0, index);
      return (
        /(?:^|[\\/])\.git$/.test(gitDir) ||
        (existsSync(path.join(gitDir, "HEAD")) && existsSync(path.join(gitDir, "objects")))
      );
    });
  const at = (file) =>
    configs.some((dir) => within(dir, file)) ||
    (within(state, file) && inStateStore(path.relative(state, file).split(path.sep))) ||
    repoLedger(file);
  const covers = (file, takes) => {
    const top = path.parse(file).root;
    const steps = path.resolve(file).slice(top.length).split(path.sep);
    const first = steps.findIndex((step) => PATTERN.test(step));
    if (first < 0 && !takes) return null;
    const plain = first < 0 ? file : top + steps.slice(0, first).join(path.sep);
    const all = [...stepsOf(canon(plain)), ...(first < 0 ? [] : steps.slice(first).map(fold))];
    const below = (dir, ways) => {
      const lead = stepsOf(dir);
      if (!lead.every((want, step) => step >= all.length || standsFor(all[step], want)))
        return null;
      if (all.length < lead.length) return takes ? ways[0][0] : null;
      return wayOf(all.slice(lead.length), ways, takes)?.[0] ?? null;
    };
    const [store = "", name = ""] = all.slice(all.lastIndexOf(".git") + 1);
    return (
      below(state, STORE_STEPS) ??
      // A config file is no folder: nothing lies in it.
      configs
        .map((dir) => (all.length > stepsOf(dir).length + 1 ? null : below(dir, CONFIG_STEPS)))
        .find(Boolean) ??
      (first >= 0 && all.includes(".git") && store === "workit" && standsFor(name, "ledger")
        ? "ledger"
        : null)
    );
  };
  return { canon, at, covers };
};

/** A `..` after a named step: from a symlink it climbs to another place than the text says. */
const climbs = (file) => /\/\.\.(?:\/|$)/.test(file.replace(/^(?:\.{1,2}\/+)+/, ""));

/** A host's settings by its name: what steers the hooks is the person's (hooks/settings-env.ts). */
const HOST_SETTINGS = /(?:^|[\\/])settings(?:\.local)?\.json$/i;

/** Whether an edit of `file` reaches a guarded path, by name or through a symlink. */
const fileReaches = (file, cwd, dirs) => {
  const { canon, at } = reachTests(dirs);
  const real = canon(path.resolve(cwd, file));
  return climbs(file) || HOST_SETTINGS.test(file) || HOST_SETTINGS.test(real) || at(real);
};

/** A command that deletes, moves or writes over what is in a folder, as write-gate.ts editsOf reads it. */
const TAKES = /\b(?:rm|mv|unlink|shred|rsync|tar|sort)\b|\s-delete\b/;
/** Whether shell `text` run in `cwd` may write a guarded path: one of its words names one. */
const mayReachWith = (text, cwd, dirs) => {
  const { canon, at, covers } = reachTests(dirs);
  const joined = text.replace(/\\\r?\n/g, "");
  const bare = joined.replace(/['"\\]/g, "");
  // Left to the runtime: an ANSI-C quote, a brace list, and any path beside a guarded dir whose
  // own name holds a character the split below cuts at, or that is a Windows path (`bare` has
  // lost its separators).
  const BREAKS = /[\s;&|()<>=:,]/;
  if (
    /\$['"]/.test(text) ||
    /(?<!\$)\{[^\s{},]*,[^\s{}]*\}/.test(bare) ||
    [dirs.state, ...dirs.configs].some((dir) =>
      /^(?:[a-z]:|\\)/i.test(dir) ? /[\\/~]/.test(joined) : BREAKS.test(dir) && /[/~]/.test(bare),
    )
  )
    return true;
  const expanded = expandPath(bare, valueIn(dirs));
  // A folder counts too where it goes with a delete or a move, or the files named are below it.
  const takes = TAKES.test(bare);
  const finds = takes && /\bfind\b/.test(bare);
  const words = new Set(expanded.split(/[\s;&|()<>=:,]+/).filter(Boolean));
  // The folder of a `find` after a `cd` is the judge's to resolve.
  if (finds && /\b(?:cd|chdir|pushd)\b/.test(bare)) return true;
  if (words.size > 64) return true;
  const home = dirs.env.HOME || dirs.home;
  const reaches = (word) => {
    if (climbs(word) || unknownReach(word)) return true;
    const file = path.resolve(cwd, fromTilde(word, home));
    const real = canon(file);
    return (
      HOST_SETTINGS.test(word) ||
      HOST_SETTINGS.test(real) ||
      at(real) ||
      covers(file, takes) !== null ||
      (finds && existsSync(path.join(file, ".git", "workit")))
    );
  };
  // `-t<dir>`, `-o<file>`: a path glued to its option is read too.
  return [...words].some(
    (word) => reaches(word) || (word.startsWith("-") && reaches(word.replace(/^-+[a-zA-Z]*/, ""))),
  );
};

/**
 * The guarded dirs for `env`: its state and config dirs, the default config
 * dir and the OS account's, each built by core/workit-paths.mjs (`paths`).
 */
const guardedDirs = (env, paths) => {
  let account = null;
  try {
    account = os.userInfo().homedir;
  } catch {
    // No account record: the env's dirs only.
  }
  return {
    state: paths.stateDir(env),
    configs: [
      paths.configDir(env),
      paths.configDir({}),
      ...(account ? [paths.configDir({ HOME: account, USERPROFILE: account })] : []),
    ],
    home: paths.userHome(env),
    env,
    fold: process.platform === "darwin" || process.platform === "win32",
  };
};
// write-reach:end
/** The guarded dirs for this hook process's env (write-reach.ts reachDirs). */
const reachDirs = () =>
  guardedDirs(process.env, { configDir: workitConfigDir, stateDir: workitStateDir, userHome });

/**
 * Text that may name a state registry or the config dir's workspaces.json
 * (the guards in write-gate.ts judge it): the state and config dirs by their
 * last two parts, so `~/.local/state/workit`, `~/.config/workit` and
 * `$HOME/...` match too.
 */
const mentionsGuarded = (text) => {
  const tail = (dir) => guardedForms(dir)[0].split("/").slice(-2).join("/");
  return guardedForms(text).some(
    (all) =>
      /issued|approvals|agent-stamps|workspaces\.json/.test(all) ||
      [tail(stateDir()), tail(workitConfigDir(process.env)), tail(workitConfigDir({}))].some(
        (part) => all.includes(part),
      ),
  );
};

// A standing order the lead added or cleared since this agent last looked
// (`<store>/standing/rev` against its `standing/seen/<key>.json`) rides the
// next tool call, so that call loads the runtime. A copy of
// workit-core/src/hooks/standing-signal.ts (a test holds them equal).
const gitStoreDir = (cwd) => {
  try {
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      const dotGit = path.join(dir, ".git");
      if (existsSync(dotGit)) {
        let gitDir = dotGit;
        if (statSync(dotGit).isFile()) {
          const target = /^gitdir:\s*(.+)$/mu.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
          if (!target) return null;
          gitDir = path.resolve(dir, target);
          const common = path.join(gitDir, "commondir");
          if (existsSync(common))
            gitDir = path.resolve(gitDir, readFileSync(common, "utf8").trim());
        }
        return path.join(gitDir, "workit");
      }
      if (path.dirname(dir) === dir) return null;
    }
  } catch {
    return null;
  }
};
const standingPending = (cwd, session, agentId) => {
  const store = gitStoreDir(cwd);
  if (!store || typeof session !== "string" || !session) return false;
  let rev;
  try {
    rev = readFileSync(path.join(store, "standing", "rev"), "utf8").trim();
  } catch {
    return false;
  }
  if (!rev) return false;
  const key = createHash("sha256")
    .update(`${session}\0${typeof agentId === "string" ? agentId : ""}`)
    .digest("hex")
    .slice(0, 32);
  return readJson(path.join(store, "standing", "seen", `${key}.json`))?.rev !== rev;
};

// A background process's RSS notice for this session (`<state>/procs/notices/
// <session>.json`) rides the next tool call, so that call loads the runtime. A
// copy of workit-core/src/hooks/server-gate.ts procNoticeFile (a test holds them equal).
const procNoticeFile = (env, session) =>
  path.join(
    workitStateDir(env),
    "procs",
    "notices",
    `${session.replace(/[^A-Za-z0-9_.@+-]/gu, "-").slice(0, 120) || "none"}.json`,
  );
const procNoticePending = (session) =>
  typeof session === "string" && !!session && existsSync(procNoticeFile(process.env, session));

// What an agent does, for the idle rule of its servers: a copy of workit-core
// core/procs-activity.ts activityFile (test/workit-claude-code/judge-launcher.test.ts
// runs both). A lead that wakes without a prompt still reads idle, so its next
// tool call loads the runtime, which stamps it busy.
const activityFile = (session, agentId) => {
  const safe = (value) => value.replace(/[^A-Za-z0-9_@+-]/gu, "-").slice(0, 120) || "none";
  const lead = session.split(":")[0].replace(/-w-.*$/su, "") || session;
  const agent = typeof agentId === "string" && agentId ? `a-${safe(agentId)}` : "lead";
  return path.join(stateDir(), "procs", "idle", "sessions", safe(lead), agent);
};
const stampedIdle = (session, agentId) => {
  try {
    return readFileSync(activityFile(session, agentId), "utf8").startsWith("idle");
  } catch {
    return false;
  }
};

const parsed = (() => {
  if (nativeAnswer !== null) return undefined;
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
})();

// Past the hard limit for a tool call's judgement (workit-core hooks/deadline.ts
// HOST_HARD_LIMITS, which WORKIT_HOOK_DEADLINE_MS sets too), the runtime would
// load too late to judge: a call only the hook gates is denied unjudged here,
// before it loads, and every other call goes on as before. A copy of
// workit-core hooks/deadline-class.ts between its markers, types removed
// (test/workit-core/hooks/deadline-class.test.ts holds them equal).
// deadline-class:begin
/** A late tool call's deny, when it falls in the class. */
const LATE_DENY_REASON =
  "workit: host under load, this call was not judged. Retry once; if it repeats, stop and report (lead: run the workit verb, e.g. workit pr merge).";

/**
 * A `workit` call, from its segment start (after any `NAME=value` prefix) to the next separator.
 * Only where a word begins is it read whole, and of a prefix only so much: from each sign in
 * them, they would be read again.
 */
const WORKIT_SEGMENT =
  /(^|[;&|(`\n]|\$\()([^\S\n]*(?:\w+=\S{0,999}[^\S\n]+){0,32})(?:(?<=^|\s)\S*[\\/]|[^\s;&|(`]*[\\/])?workit(?:-cli)?(?:\.exe|\.cmd)?(?=\s|$)[^;&|`)\n]*/g;
const FORGE = /\b(?:gh|glab)\b/i;
const API_WRITE =
  /\s(?:-X\s*|--method[\s=]+)(?!GET\b)\w|\s-[a-zA-Z]*[fF](?=\s|$|=)|\s--(?:field|raw-field|input)\b/i;
const YTRACK = /ytrack(?![\w/-]|\.(?!exe|cmd))/i;
// What write-reach.ts guards, by name: a repo ledger or store, the config dir and
// each of the state dir's STATE_STORES. Not the state dir itself: Workit
// worktrees live under it.
const STORE_NAMES = STATE_STORES.filter((store) => !store.includes("/"))
  .join("|")
  .replaceAll(".", "\\.")
  .replaceAll("*", "[^\\s\\\\/\"'=<>;&|()]*")
  .replaceAll("#", "\\d+");
const REGISTRY = new RegExp(
  `[\\\\/]workit[\\\\/](?:ledger|store\\.db|folders[\\\\/])|(?:^|[\\s\\\\/"'=<>;&|()])(?:${STORE_NAMES})(?:[\\s\\\\/"'=<>;&|()]|$)|workspaces\\.json|\\.config[\\\\/]workit(?:[\\\\/\\s"']|$)`,
  "i",
);
// A shell command that may write or run a script (launcher MAYBE_GATED and IMPLEMENTER_GATED).
const FD_ONLY_REDIRECT =
  /\d{0,9}>&(?:\d+|-)(?![^\s;&|()<>])|[\d&]{0,9}>>?\s*\/dev\/(?:null|stdout|stderr|tty)(?![^\s;&|()<>])/g;
const MAY_WRITE =
  />|\b(?:git|gh|glab|tee|sponge|touch|mkdir|rm|rmdir|mv|cp|truncate|install|ln|patch|dd|sed|perl|set-content|add-content|out-file|new-item|ni|remove-item|del|copy-item|move-item|unlink|chmod|chown|chgrp|shred|chattr|setfacl|rsync|find|xargs|g?awk|python[\d.]*|node|bunx?|deno|npx|tsx|ruby|php|sh|bash|zsh|dash|ksh|pwsh|powershell|mkfifo|wget|curl|tar|unzip|eval|source|exec)\b|\$\(|`|<\(|\/dev\/(?:stdin|fd)|(?:^|[;&|(\n])[^\S\n]*(?:\.\s+\S|\.{0,2}\/)/i;
const CONFINED = /(?:^|[:/-])(?:implementer|verifier|reviewer)$/i;

/** Each part of `text` between two separators, from its first `tool` on: read once, however many there are. */
const callsOf = (text, tool) =>
  text.split(/[\n;&|]/).flatMap((part) => {
    const at = part.search(tool);
    return at < 0 ? [] : [part.slice(at)];
  });

/** `text` with `pr` and `merge` in one part, also where a line ends between them. */
const mergeInOne = (text) => text.replace(/\b([pm]r)\s+merge\b/gi, "$1 merge");

/** The command with every `workit …` call blanked, as written and with quotes and backslashes gone. */
const spellings = (text) => {
  const joined = text.replace(/\\\r?\n/g, "");
  return [joined, joined.replace(/['"\\]/g, "")].map((form) =>
    form.replace(WORKIT_SEGMENT, (_all, start, prefix) => `${start}${prefix}`),
  );
};

/** How the folders that hold a store, and the files of a host's settings, are named. */
const PLACES = ["~", "HOME", "/home/", "/Users/", ".local", ".config", ".git"];
/** Some of what hooks/settings-env.ts guards, as it stands where it gets a value. */
const HOOK_VARIABLES = [
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "BUN_BE_BUN",
  "JSC_",
  "BASH_ENV",
  "WORKIT_",
  "XDG_",
  "LD_",
].concat(['"', ".", "{"].flatMap((mark) => [`${mark}PATH`, `${mark}HOME`]));
const holdsOne = (text, words) => words.some((word) => text.includes(word));
const setsHooks = (text) =>
  holdsOne(text, ["settings.json", "settings.local.json"]) && holdsOne(text, HOOK_VARIABLES);

/**
 * Whether a tool call past the hard limit is denied unjudged: `kind` the call
 * (shell, write, other tool), `text` its command or, for a write, its paths
 * and input, `agentType` the subagent's type (null for the lead).
 */
const deniedUnjudged = (kind, text, agentType) => {
  const confined = typeof agentType === "string" && CONFINED.test(agentType);
  if (kind === "write") return confined || REGISTRY.test(text) || setsHooks(text);
  if (kind !== "shell") return false;
  return spellings(text).some(
    (form) =>
      callsOf(mergeInOne(form), /\bgh\b/i).some((call) => /\bpr merge\b/i.test(call)) ||
      callsOf(mergeInOne(form), /\bglab\b/i).some((call) => /\bmr merge\b/i.test(call)) ||
      callsOf(form, /\bgit\b/i).some((call) => /\bpush\b/i.test(call)) ||
      callsOf(form, FORGE).some((call) => /\bapi\b/i.test(call) && API_WRITE.test(call)) ||
      callsOf(form, FORGE).some((call) => /\brelease\s+(?:create|delete)\b/i.test(call)) ||
      (holdsOne(form, PLACES) &&
        callsOf(form, /\bfind\b/i).some((call) => /-delete|\brm\b/i.test(call))) ||
      setsHooks(form) ||
      YTRACK.test(form) ||
      YTRACK.test(form.replace(/`/g, "")) ||
      REGISTRY.test(form) ||
      (confined && MAY_WRITE.test(form.replace(FD_ONLY_REDIRECT, " "))),
  );
};
// deadline-class:end
/** The late deny's hook-skips row (deadline.ts HookSkip), or null to go on. */
const lateDeny = (() => {
  if (nativeAnswer !== null) return null;
  try {
    const value = parsed;
    if (value?.hook_event_name !== "PreToolUse" || typeof value.tool_name !== "string") return null;
    const override = Number(process.env.WORKIT_HOOK_DEADLINE_MS);
    const hardMs = Number.isFinite(override) && override > 0 ? override : HARD_LIMIT_MS;
    const elapsedMs = elapsed();
    if (!(elapsedMs > hardMs)) return null;
    const input = value.tool_input ?? {};
    const shell = SHELLS.has(value.tool_name) && typeof input.command === "string";
    const kind = shell ? "shell" : EDITS.has(value.tool_name) ? "write" : "tool";
    const text =
      kind === "shell" ? input.command : kind === "write" ? JSON.stringify(input) : value.tool_name;
    const agentType = typeof value.agent_type === "string" ? value.agent_type : null;
    // After a program that gave no answer, any call: that program took the time.
    if (!globalThis.workitProgramFailed && !deniedUnjudged(kind, text, agentType)) return null;
    return {
      at: new Date().toISOString(),
      host: "claude_code",
      event: `${kind}.pre`,
      outcome: "deny",
      stage: "dispatch",
      elapsedMs: Math.round(elapsedMs),
    };
  } catch {
    return null;
  }
})();

// The plugin dir this hook runs from (`<config>/plugins/cache/<mkt>/workit/<version>`)
// against the newest version the registry lists beside it: while the line has not
// been given this session, the runtime runs (src/stale-plugin.ts holds the same test).
const parts = (version) => /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
const staleUnannounced = (session) => {
  try {
    const versions = path.dirname(root);
    if (path.basename(path.dirname(path.dirname(versions))) !== "cache") return false;
    const running = parts(path.basename(root));
    if (!running || typeof session !== "string") return false;
    const registry = readJson(
      path.join(path.dirname(path.dirname(path.dirname(versions))), "installed_plugins.json"),
    );
    for (const entries of Object.values(registry?.plugins ?? {}))
      for (const entry of Array.isArray(entries) ? entries : []) {
        const at = typeof entry?.version === "string" ? parts(entry.version) : undefined;
        if (
          at &&
          path.dirname(String(entry.installPath)) === versions &&
          (at[0] - running[0] || at[1] - running[1] || at[2] - running[2]) > 0
        )
          return !existsSync(markerFor(session, entry.version));
      }
  } catch {
    // an unreadable registry is not a reason to load the runtime
  }
  return false;
};
const markerFor = (session, installed) =>
  path.join(
    stateDir(),
    "stale-plugin",
    createHash("sha256").update(`${session}\0${installed}`).digest("hex").slice(0, 32),
  );

const helperWaits = (cwd) => {
  try {
    return readdirSync(path.join(gitStoreDir(cwd), "hooks", "helpers-failed")).length > 0;
  } catch {
    return false;
  }
};

const fastAllow = (() => {
  if (nativeAnswer !== null) return false;
  try {
    if (parsed === undefined || lateDeny) return false;
    const value = parsed;
    const command = value?.tool_input?.command;
    if (
      value?.hook_event_name === "PreToolUse" &&
      !value.agent_id &&
      staleUnannounced(value.session_id)
    )
      return false;
    // A stopped shell is nobody's helper (hooks/helper-agents.ts).
    if (value?.hook_event_name === "PostToolUse" && value.tool_name === "TaskStop")
      return value.tool_response?.task_type !== "local_agent";
    if (value?.hook_event_name === "PostToolUse")
      return (
        typeof command === "string" && !/\bcommit\b/.test(command) && !WORKIT_APPROVE.test(command)
      );
    if (value?.hook_event_name !== "PreToolUse") return false;
    if (mentionsGuarded(JSON.stringify(value.tool_input ?? {}))) return false;
    if (namesTicket(value.tool_input)) return false;
    if (standingPending(String(value.cwd ?? "."), value.session_id, value.agent_id)) return false;
    if (procNoticePending(value.session_id)) return false;
    if (stampedIdle(value.session_id, value.agent_id)) return false;
    // Where a new subagent works is written down at its first call (hooks/helper-agents.ts agentPlaced).
    if (value.agent_id && !existsSync(activityFile(value.session_id, `${value.agent_id}+place`)))
      return false;
    // An implementer's writes are confined to its Workit worktree, a verifier's
    // or reviewer's to its scratch dir (hooks/worktree-confine.ts).
    const confined = /^workit:(?:implementer|verifier|reviewer)$/.test(value.agent_type ?? "");
    if (SHELLS.has(value.tool_name) && typeof command === "string") {
      if (
        (says(WORKIT_CALL, command) && (value.agent_id || agentStampPending(value.session_id))) ||
        says(WORKIT_REORDER, command) ||
        says(WORKIT_APPROVE, command) ||
        says(WORKIT_INLINE_ASK, command) ||
        mayAskUnreported(command) ||
        mayBypass(command) ||
        (namesYtrack(command) && hasYouTrackConfig()) ||
        mayRunUserOnly(command)
      )
        return false;
      if (maybeHeavy(command, String(value.cwd ?? "."))) return false;
      const cwd = String(value.cwd ?? ".");
      if (says(RAW_TOOLS, command)) return false;
      if (confined && (says(MAYBE_GATED, command) || says(IMPLEMENTER_GATED, command)))
        return false;
      // A write: to the before-write gate with a task store (and always on
      // Windows or PowerShell, whose paths this test does not spell).
      if (
        (maybeGated(command) || maybeGated(unquoted(command))) &&
        (process.platform === "win32" || value.tool_name === "PowerShell" || hasTaskStore(cwd))
      )
        return false;
      return !movesAndWrites(command) && !mayReachWith(command, cwd, reachDirs());
    }
    // A spawn with isolation (any type) or an implementer without a brief meets the
    // spawn gate (hooks/spawn-gate.ts, the same WORKTREE test). One that names its
    // model has no default to fill (hooks/agent-model.ts) unless the user's
    // workspaces.json configures role models, which win over a named model.
    // While a failed helper waits, the spawn may take it up (hooks/helper-failed.ts).
    if (value.tool_name === "Agent" || value.tool_name === "Task") {
      const spawn = value.tool_input ?? {};
      if (spawn.isolation !== undefined) return false;
      if (helperWaits(String(value.cwd ?? "."))) return false;
      if (
        spawn.subagent_type === "workit:implementer" &&
        (typeof spawn.prompt !== "string" ||
          !/^WORKTREE:[ \t]*(?!not made yet)\S(?![^\n]*not made yet)/mu.test(spawn.prompt))
      )
        return false;
      return (
        typeof spawn.model === "string" && spawn.model.trim() !== "" && !roleModelsConfigured()
      );
    }
    // An edit goes to the runtime with a task store, for a confined agent, on
    // Windows, or when its file may reach a guarded path (a name the check
    // above missed, a symlink), or is one of the host's settings (hooks/settings-env.ts).
    if (!EDITS.has(value.tool_name)) return false;
    const cwd = String(value.cwd ?? ".");
    const input = value.tool_input ?? {};
    const files = [input.file_path, input.notebook_path].filter(
      (file) => typeof file === "string" && file,
    );
    return (
      !confined &&
      process.platform !== "win32" &&
      !hasTaskStore(cwd) &&
      !files.some(
        (file) => fileReaches(file, cwd, reachDirs()) || mayReachWith(file, cwd, reachDirs()),
      )
    );
  } catch {
    return false;
  }
})();

// A stopped subagent is no running verifier or reviewer: its id leaves the
// lead's session marker here, since a quiet stop never loads the runtime (the
// stop gate asks no verdict while one runs). The file and the write are
// workit-core hooks/session-marker.ts sessionMarkerFile, trackJudge and
// updateSessionMarker: temp file and rename, once more when another hook wrote.
const settleJudge = () => {
  try {
    const value = parsed;
    if (value?.hook_event_name !== "SubagentStop") return;
    const { session_id: session, agent_id: agent } = value;
    if (typeof session !== "string" || !session || typeof agent !== "string" || !agent) return;
    const store = gitStoreDir(realpathSync(String(value.cwd ?? ".")));
    if (!store) return;
    const key = createHash("sha256").update(`claude_code\0${session}`).digest("hex").slice(0, 32);
    const file = path.join(store, "hooks", `skills-${key}.json`);
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = readFileSync(file, "utf8");
      const marker = JSON.parse(before);
      if (!Array.isArray(marker?.judges) || !marker.judges.includes(agent)) return;
      const temp = `${file}.${process.pid}.tmp`;
      try {
        writeFileSync(
          temp,
          JSON.stringify({ ...marker, judges: marker.judges.filter((id) => id !== agent) }),
        );
        if (attempt === 0 && readFileSync(file, "utf8") !== before) continue;
        renameSync(temp, file);
        return;
      } finally {
        rmSync(temp, { force: true });
      }
    }
  } catch {
    // No marker: no judge was recorded.
  }
};
if (nativeAnswer === null) settleJudge();

// It is idle too: without this stamp, a write as small as the one above, the
// session would look at work until its host exits.
// What the host lists as still at work it lists without its owner: where it may be
// this agent's, a second stamp (workit-core core/procs-stamp.ts besideOf, MAYBE)
// says so, and the catch-up does not take the agent for done.
const maybeStamp = () => activityFile(parsed.session_id, `${parsed.agent_id}+maybe`);
if (nativeAnswer === null && parsed?.hook_event_name === "SubagentStop" && parsed.agent_id)
  try {
    const idle = `idle - whole ${Date.now()}\n`;
    const others = (parsed.background_tasks ?? []).filter((task) => task?.id !== parsed.agent_id);
    // Subagents are the lead's, but for one that launched its own.
    if (
      others.some(({ type }) => type !== "subagent") ||
      (others.length && existsSync(maybeStamp()))
    )
      writeFileSync(maybeStamp(), idle);
    else rmSync(maybeStamp(), { force: true });
    writeFileSync(activityFile(parsed.session_id, parsed.agent_id), idle);
  } catch {
    // No stamps: none says busy.
  }
else if (
  nativeAnswer === null &&
  parsed?.hook_event_name === "PreToolUse" &&
  parsed.agent_id &&
  (parsed.tool_name === "Agent" || parsed.tool_name === "Task")
)
  try {
    writeFileSync(maybeStamp(), `idle - - ${Date.now()}\n`);
  } catch {
    // As above.
  }

// A finished `workit` call's unclaimed agent stamps go (copy of src/agent-stamp.ts
// dropAgentStamps): a background call may still claim its own, so it keeps them.
const dropStamps = () => {
  try {
    const value = parsed;
    const command = value?.tool_input?.command;
    if (
      value?.hook_event_name !== "PostToolUse" ||
      typeof command !== "string" ||
      typeof value.session_id !== "string" ||
      typeof value.tool_use_id !== "string" ||
      value.tool_input.run_in_background === true ||
      !WORKIT_CALL.test(command) ||
      /(?:^|[^&<>])&(?![&>])/u.test(command)
    )
      return;
    const sha = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32);
    const dir = path.join(stateDir(), "agent-stamps", sha(value.session_id));
    const tag = `.${sha(value.tool_use_id).slice(0, 8)}-`;
    for (const name of readdirSync(dir))
      if (name.includes(tag)) rmSync(path.join(dir, name), { force: true });
  } catch {
    // No stamp dir: nothing to drop.
  }
};
if (nativeAnswer === null) dropStamps();

// A SubagentStop loads the runtime only when its last message may be a
// provider usage limit (W2.19: hooks/handle.ts marks the provider exhausted).
const LIMIT_HINT = /\blimit\b|\bout of (?:extra )?usage\b|\bquota\b|\b429\b|rate_limit/iu;
// A StopFailure loads it only for a subagent: the lead's own error is on the screen.
const quietStop =
  (parsed?.hook_event_name === "StopFailure" && !parsed.agent_id) ||
  (parsed?.hook_event_name === "SubagentStop" &&
    !(
      typeof parsed.last_assistant_message === "string" &&
      parsed.last_assistant_message.length <= 1000 &&
      LIMIT_HINT.test(parsed.last_assistant_message)
    ));

process.env.WORKIT_PLUGIN_ROOT = root;
if (nativeAnswer !== null) {
  process.stdout.write(nativeAnswer);
} else if (lateDeny) {
  try {
    mkdirSync(stateDir(), { recursive: true });
    appendFileSync(path.join(stateDir(), "hook-skips.jsonl"), `${JSON.stringify(lateDeny)}\n`);
  } catch {
    // The deny still reaches Claude; only the doctor count is lost.
  }
  process.stderr.write(
    `[workit] workit denied an unjudged tool call (past the hard limit, ${lateDeny.elapsedMs} ms)\n`,
  );
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: LATE_DENY_REASON,
      },
    })}\n`,
  );
} else if (quietStop || fastAllow) {
  process.stdout.write("{}\n");
} else if (noHome) {
  failOpen(noHome);
} else if (fromSource && !compiled) {
  const override = Number(process.env.WORKIT_HOOK_DEADLINE_MS);
  const bunTimeoutMs =
    Number.isFinite(override) && override > 0 ? (override < 500 ? 5_000 : override) : 20_000;
  const run = spawnSync(process.env.WORKIT_BUN ?? "bun", [source], {
    input: payload,
    stdio: ["pipe", "inherit", "inherit"],
    timeout: bunTimeoutMs,
    windowsHide: true,
  });
  if (run.error)
    failOpen(
      run.error.code === "ETIMEDOUT"
        ? `local-pin hook timed out after ${bunTimeoutMs} ms`
        : `bun is required for the local pin (${run.error.message})`,
    );
  else process.exitCode = run.status ?? 0;
} else if (compiled || existsSync(dist)) {
  let runClaudeHook;
  try {
    ({ runClaudeHook } = await (compiled?.["workit-hook.js"]() ??
      import(pathToFileURL(dist).href)));
  } catch (error) {
    failOpen(`cannot load ${dist} (${error instanceof Error ? error.message : String(error)})`);
  }
  if (runClaudeHook)
    try {
      process.exitCode = await runClaudeHook([payload], process.stdout);
    } catch (error) {
      failOpen(`crashed (${error instanceof Error ? error.message : String(error)})`);
    }
} else {
  failOpen(`${dist} is missing; run \`bun scripts/build.ts\` in ${root}`);
}
