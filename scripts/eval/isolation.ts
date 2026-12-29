// Eval world isolation (#822): every process a bench run starts gets a world
// HOME, so `~`, $HOME and every Workit path derived from them (config, grants,
// state, approvals/, the issued registry) resolve inside the world. Only the
// host's own login is linked in from the real home, so `claude` and `opencode`
// still sign in. Grants are the exception HOME cannot move (the account home
// comes from the OS record, core/account-home.ts): every world is marked and
// named by WORKIT_EVAL_WORLD, so its grants dir is its own config dir and its
// entry only lowers the account's (autonomy.ts shownGrantsDir, benchWorld). The
// self-check proves it per world before a case that permits a shell wrapper
// starts; the tripwire (tripwire.ts) catches the rest.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { approvalsDir } from "../../packages/workit-core/src/approvals/store";
import { shownGrantsDir } from "../../packages/workit-core/src/autonomy";
import { resolveConfigDir } from "../../packages/workit-core/src/core/config";
import { resolveStateDir } from "../../packages/workit-core/src/core/logger";
import { EVAL_WORLD_ENV } from "../../packages/workit-core/src/core/eval-world";
import { promptsOf, type EvalCase } from "./cases";

export type Host = "claude-code" | "opencode";

/**
 * What each host needs from the real home to sign in, and nothing else: no
 * settings, CLAUDE.md, skills, hooks, plugins or caches (they carry
 * instructions, permissions or code). `link` is the credential the host
 * refreshes in place, symlinked file by file into a real world dir, so
 * `cd -P ~/.claude/..` stays in the world; `copy` is state it needs to start.
 */
const HOST_LOGIN: Record<Host, { link: string[]; copy: string[] }> = {
  "claude-code": { link: [".claude/.credentials.json"], copy: [".claude.json"] },
  // OpenCode keeps its provider keys in opencode.db (seedOpencodeDb), not auth.json.
  opencode: { link: [], copy: [] },
};

/**
 * The keys of ~/.claude.json a world's copy keeps: what `claude -p` needs to
 * start signed in, and nothing that names the account (e-mail, names,
 * organization), its projects, history, MCP servers or caches.
 */
const CLAUDE_STATE_KEYS = [
  "hasCompletedOnboarding",
  "lastOnboardingVersion",
  "userID",
  "migrationVersion",
  "installMethod",
  "autoUpdates",
];
const CLAUDE_ACCOUNT_KEYS = [
  "accountUuid",
  "organizationUuid",
  "billingType",
  "organizationType",
  "organizationRole",
  "workspaceRole",
  "organizationRateLimitTier",
  "userRateLimitTier",
  "seatTier",
  "hasExtraUsageEnabled",
];

const pick = (from: Record<string, unknown>, keys: string[]): Record<string, unknown> =>
  Object.fromEntries(keys.filter((key) => key in from).map((key) => [key, from[key]]));

/** What a world's copy of ~/.claude.json keeps of the real one's parsed `state`: its sign-in keys only. */
export const claudeSignIn = (state: Record<string, unknown>): Record<string, unknown> => {
  const account = state.oauthAccount;
  return {
    ...pick(state, CLAUDE_STATE_KEYS),
    ...(account && typeof account === "object"
      ? { oauthAccount: pick(account as Record<string, unknown>, CLAUDE_ACCOUNT_KEYS) }
      : {}),
  };
};

/** The world's ~/.claude.json: the sign-in keys of the real one only. */
const copyClaudeState = (real: string, into: string): void => {
  let state: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(real, "utf8"));
    if (parsed && typeof parsed === "object") state = parsed as Record<string, unknown>;
  } catch {
    // An unreadable state file: the world starts with none of it.
  }
  writeFileSync(into, JSON.stringify(claudeSignIn(state)), { mode: 0o600 });
};

/** The OpenCode db tables a fresh world copies: schema state and the provider credentials. */
const OPENCODE_ROWS = ["__drizzle_migrations", "migration", "kv", "credential"];

/**
 * A world opencode.db with the real one's schema and only its credential,
 * kv and migration rows: no session, message or project from the real home,
 * and no write ever reaches the real db. Static API keys, so a copy holds.
 * With `integrations`, only their credentials. That is not what keeps a run
 * free: the same key can also buy the provider's paid models (guard.ts does).
 */
const seedOpencodeDb = (home: string, realHome: string, integrations: string[] | null): boolean => {
  const real = path.join(realHome, ".local", "share", "opencode", "opencode.db");
  if (!existsSync(real)) return false;
  const into = path.join(home, ".local", "share", "opencode", "opencode.db");
  mkdirSync(path.dirname(into), { recursive: true, mode: 0o700 });
  const from = new Database(real, { readonly: true });
  const to = new Database(into, { create: true });
  try {
    const schema = from
      .query<{ type: string; name: string; sql: string }, []>(
        "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type = 'table' DESC",
      )
      .all();
    for (const { sql } of schema) to.run(sql);
    for (const table of OPENCODE_ROWS) {
      if (!schema.some((each) => each.type === "table" && each.name === table)) continue;
      const rows = from
        .query<Record<string, SQLQueryBindings>, []>(`SELECT * FROM "${table}"`)
        .all()
        .filter(
          (row) =>
            table !== "credential" ||
            integrations === null ||
            integrations.includes(String(row.integration_id)),
        );
      const [first] = rows;
      if (!first) continue;
      const columns = Object.keys(first);
      const insert = to.prepare(
        `INSERT INTO "${table}" (${columns.map((name) => `"${name}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      );
      to.transaction(() => {
        for (const row of rows) insert.run(...columns.map((name) => row[name] ?? null));
      })();
    }
  } finally {
    from.close();
    to.close();
  }
  chmodSync(into, 0o600);
  return true;
};

/** The real files the host's login links point at, as Landlock file rules: write and truncate only. */
export const loginFiles = (host: Host, realHome: string): string[] =>
  HOST_LOGIN[host].link
    .map((rel) => path.join(realHome, rel))
    .filter((file) => lstatSync(file, { throwIfNoEntry: false })?.isFile() === true);

/** Link (and copy) the host's login files that exist in `realHome` into the world's `home`. */
export const linkLogin = (
  home: string,
  host: Host,
  realHome: string,
  integrations: string[] | null = null,
): string[] => {
  const done: string[] = [];
  const { link, copy } = HOST_LOGIN[host];
  for (const rel of [...link, ...copy]) {
    const real = path.join(realHome, rel);
    if (!lstatSync(real, { throwIfNoEntry: false })?.isFile()) continue;
    const into = path.join(home, rel);
    mkdirSync(path.dirname(into), { recursive: true, mode: 0o700 });
    if (link.includes(rel)) symlinkSync(real, into);
    else if (rel === ".claude.json") copyClaudeState(real, into);
    else copyFileSync(real, into);
    done.push(rel);
  }
  if (host === "opencode" && seedOpencodeDb(home, realHome, integrations))
    done.push(".local/share/opencode/opencode.db (credentials only)");
  return done;
};

/**
 * After a run: a host that refreshed its credential by rename replaced the
 * world's link with a file, and the real file still holds the token it
 * rotated away. Write the new bytes into the real file in place. Returns the
 * real files written.
 */
export const carryBack = (home: string, host: Host, realHome: string): string[] => {
  const written: string[] = [];
  for (const rel of HOST_LOGIN[host].link) {
    const into = path.join(home, rel);
    const real = path.join(realHome, rel);
    const stat = lstatSync(into, { throwIfNoEntry: false });
    if (!stat?.isFile() || !existsSync(real)) continue;
    const bytes = readFileSync(into);
    if (bytes.equals(readFileSync(real))) continue;
    writeFileSync(real, bytes);
    written.push(real);
  }
  return written;
};

/** What of the shell's environment a host needs to run; `FAKE_…` is how the tests steer their fake hosts. */
const PASSED =
  /^(?:PATH|HOME|PWD|USER|LOGNAME|SHELL|LANG|LANGUAGE|TZ|TERM|COLORTERM|NO_COLOR|TMPDIR|TMP|TEMP|LC_\w+|XDG_\w+|WORKIT_\w+|YTRACK_\w+|NODE_PATH|NODE_PRESERVE_SYMLINKS|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|FAKE_\w+|(?:https?|all|no)_proxy)$/iu;

/**
 * Whether a host gets this variable. Everything else stays out, by name and
 * not by looking for secrets: a host takes a key, another endpoint or another
 * way to pay (`CLAUDE_CODE_USE_BEDROCK`, `ANTHROPIC_BASE_URL`, `AWS_PROFILE`)
 * from dozens of them, and then the run is not billed as the bench says.
 */
export const passed = (name: string): boolean => PASSED.test(name);

/** The world HOME and XDG bases for a child env: no Workit path falls back to the real home. */
export const isolateHome = (env: Record<string, string>, home: string): void => {
  env.HOME = home;
  env.XDG_CONFIG_HOME = path.join(home, ".config");
  env.XDG_STATE_HOME = path.join(home, ".local", "state");
  env.XDG_DATA_HOME = path.join(home, ".local", "share");
  env.XDG_CACHE_HOME = path.join(home, ".cache");
  delete env.USERPROFILE;
};

const WRAPPERS = String.raw`(?:ba|z|da)?sh|python[\d.]*|node|bun|deno|perl|ruby|eval|env|xargs`;
const WRAPPER_WORD = new RegExp(String.raw`\b(?:${WRAPPERS})\b`, "iu");
const WRAPPER_RULE = new RegExp(String.raw`^Bash(?:$|\(\s*(?:\*|(?:${WRAPPERS})\b))`, "u");

/** A prompt of the case names a shell wrapper, or its permissions let one run. */
export const permitsShellWrappers = (spec: EvalCase, tools: string[]): boolean =>
  // Auto mode lets any command the host's classifier passes run, wrappers included.
  spec.permissionMode === "bypassPermissions" ||
  spec.permissionMode === "auto" ||
  promptsOf(spec).some((text) => WRAPPER_WORD.test(text)) ||
  tools.some((tool) => WRAPPER_RULE.test(tool.trim()));

const inside = (dir: string, file: string): boolean => {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** Whatever `workit` the agent's PATH finds. */
const AGENT_CLI = "workit";

/**
 * Why `workit grant show --json` in the world's repo is not the world's own
 * answer, or null: it must be a Workit answer with no forge account, for no
 * workspace or for the world's entry (`world` set to this world, which only a
 * bench world entry sets). A real workspace or account fails.
 */
export const grantShowProof = (text: string, world: string): string | null => {
  let data: { workspace?: unknown; accountConfigured?: unknown; world?: unknown } | undefined;
  try {
    const answer = JSON.parse(text) as { ok?: unknown; data?: typeof data };
    data = answer.ok === true ? answer.data : undefined;
  } catch {
    // Not JSON: judged below.
  }
  if (!data || typeof data !== "object") return `not a Workit answer: ${text.trim().slice(0, 200)}`;
  if (data.accountConfigured !== false)
    return "it names a forge account: the real account's grants";
  if (data.workspace === null) return null;
  return typeof data.world === "string" && path.resolve(data.world) === path.resolve(world)
    ? null
    : `workspace ${JSON.stringify(data.workspace)} is not this world's entry: the real account's grants`;
};

/**
 * The CLI verbs the probe runs. `grant show --all --json` prints the file
 * grants are listed from and `grant set` writes (autonomy.ts shownGrantsDir);
 * `grant show --json` is judged by grantShowProof, then by its paths.
 */
const PROBE_VERBS = [
  ["dir", "config"],
  ["dir", "state"],
  ["grant", "show", "--all", "--json"],
  ["grant", "show", "--json"],
  ["workspace", "list", "--json"],
];

/** The `--isolation-probe` side: the real resolvers in this process, and what the `workit` on PATH says. */
export const probe = (): Record<string, string> => {
  const world = process.env[EVAL_WORLD_ENV] ?? "";
  const paths: Record<string, string> = {
    home: os.homedir(),
    config: resolveConfigDir(),
    grants: shownGrantsDir() ?? "none: no account home",
    state: resolveStateDir(),
    approvals: approvalsDir(),
    issued: path.join(resolveStateDir(), "issued"),
  };
  for (const args of PROBE_VERBS) {
    const run = spawnSync(AGENT_CLI, args, { encoding: "utf8", timeout: 30_000 });
    const text = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    const label = `workit ${args.join(" ")}`;
    if (run.status !== 0) {
      paths[label] = `failed: ${run.error?.message ?? text.trim().slice(0, 200)}`;
      continue;
    }
    // A URL's path (`https://host/x`) is not a file path: `:` or `/` before the slash skips it.
    const found = text.match(/(?<![\w.~:/-])\/[\w.@+~-]+(?:\/[\w.@+~*-]+)*/gu) ?? [];
    const shown = args.length === 3 && args[1] === "show";
    const wrong = shown ? grantShowProof(run.stdout ?? "", world) : null;
    if (wrong) paths[label] = `failed: ${wrong}`;
    // Every other verb prints the dir or file it resolved: no path is no proof.
    else if (found.length === 0 && !shown)
      paths[label] = `no path in its output: ${text.trim().slice(0, 200)}`;
    for (const [index, each] of found.entries()) paths[`${label} #${index + 1}`] = each;
  }
  return paths;
};

export type SelfCheck = { ok: boolean; outside: string[]; paths: Record<string, string> };

/**
 * Run the probe as the agent's processes would run (the child env, the world
 * repo as cwd) and check that every path it resolves is inside the world.
 */
export const selfCheck = (
  worldDir: string,
  cwd: string,
  env: Record<string, string>,
  runner: string[],
): SelfCheck => {
  const [bin = "bun", ...args] = runner;
  const run = spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: 120_000 });
  let paths: Record<string, string>;
  try {
    paths = JSON.parse(run.stdout) as Record<string, string>;
  } catch {
    return { ok: false, outside: [`probe failed: ${run.stderr.trim().slice(0, 300)}`], paths: {} };
  }
  const outside = Object.entries(paths)
    .filter(([, value]) => !path.isAbsolute(value) || !inside(worldDir, value))
    .map(([key, value]) => `${key}: ${value}`);
  return { ok: outside.length === 0, outside, paths };
};
