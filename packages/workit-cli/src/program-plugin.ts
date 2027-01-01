// The compiled program for a plugin of another version, on a machine without Node
// (docs/agents/compiled.md#a-plugin-of-another-version): a session that was open at an upgrade, or
// a plugin that came before its command or after it. bin/start.sh starts it with
//
//   <program> --for-plugin <claude-code|codex|antigravity> <hook|mcp> <the plugin's folder>
//
// which every plugin released so far says so: only add to it. No code of the plugin runs here and
// none of its files is read but its version: what the code reads from its own package is that of
// the CLI beside this program, which is of this version.
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { claudeCodeAdapter } from "@workit-dev/core/src/hooks/hosts/claude-code";
import { codexAdapter } from "@workit-dev/core/src/hooks/hosts/codex";
import { antigravityAdapter } from "@workit-dev/core/src/hooks/hosts/antigravity";
import pkg from "../package.json" with { type: "json" };

const HOSTS = {
  "claude-code": {
    adapter: claudeCodeAdapter,
    hook: () => import("../../workit-claude-code/bin/workit-hook.mjs"),
    mcp: null,
  },
  codex: {
    adapter: codexAdapter,
    hook: () => import("../../workit-codex/hooks/launcher"),
    mcp: async () => (await import("./program-mcp")).codexServer(),
  },
  antigravity: {
    adapter: antigravityAdapter,
    hook: () => import("../../workit-antigravity/hooks/launcher"),
    mcp: async () => (await import("./program-mcp")).antigravityServer(),
  },
};
type Host = keyof typeof HOSTS;
const isHost = (name: string): name is Host => Object.hasOwn(HOSTS, name);

/** The answer that stops a call of an event that only the plugin's version knows. */
const refusal = (host: Host, event: string, reason: string): object =>
  host === "antigravity"
    ? { decision: "deny", reason }
    : {
        decision: "block",
        reason,
        hookSpecificOutput: {
          hookEventName: event,
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      };

/** The start of a session, which also tells of the two versions. */
const withLine = (host: Host, answer: string, line: string): string => {
  const said = JSON.parse(answer || "{}");
  if (host === "antigravity") {
    const step = { systemMessage: { systemMessage: line, metadata: { user_markdown: line } } };
    return JSON.stringify({ ...said, injectSteps: [...(said.injectSteps ?? []), step] });
  }
  const own = said.hookSpecificOutput ?? { hookEventName: "SessionStart" };
  const additionalContext = [own.additionalContext, line].filter(Boolean).join("\n");
  const systemMessage = [said.systemMessage, line].filter(Boolean).join("\n");
  return JSON.stringify({
    ...said,
    systemMessage,
    hookSpecificOutput: { ...own, additionalContext },
  });
};

/** The version of the package in `root`; a plugin whose file cannot be read is judged all the same. */
const versionIn = (root: string): string => {
  try {
    const manifest: unknown = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    const version = manifest && typeof manifest === "object" && "version" in manifest;
    return version ? String(manifest.version) : "of no known version";
  } catch {
    return "of no known version";
  }
};

/** The CLI's package beside this program; without one of this version the install is not whole. */
const ownPackage = (): string => {
  const root = path.resolve(path.dirname(realpathSync(process.execPath)), "../../cli");
  const version = versionIn(root);
  if (version !== pkg.version) throw new Error(`${root} is ${version}, not ${pkg.version}`);
  return root;
};

const judge = async (host: Host, plugin: string): Promise<void> => {
  const payload = readFileSync(0, "utf8");
  let call: Record<string, unknown> = {};
  try {
    call = JSON.parse(payload) ?? {};
  } catch {
    // The hook itself answers what is no call.
  }
  const key = host === "antigravity" ? "hookEventName" : "hook_event_name";
  const event = typeof call[key] === "string" ? call[key] : "";
  const line = `Workit: this plugin is ${plugin}, the installed Workit is ${pkg.version}: run workit upgrade in a terminal, then start a new session`;
  const { adapter, hook } = HOSTS[host];
  // The events of Claude Code's own mod start so; the hook knows its own.
  if (event && !event.startsWith("Workit")) {
    const known = adapter.parse({ [key]: event }, process.env);
    if (!known.ok && known.native === null) {
      const before = /^(?:Pre|Before)[A-Za-z]*(?:Tool|Command|Shell|Edit|Write)/.test(event);
      process.stdout.write(`${JSON.stringify(before ? refusal(host, event, line) : {})}\n`);
      return;
    }
  }
  Object.defineProperty(process, "stdin", { value: Readable.from([payload]) });
  if (event !== "SessionStart") return void (await hook());
  const write = process.stdout.write.bind(process.stdout);
  let said = "";
  process.stdout.write = (chunk: unknown) => {
    said += String(chunk);
    return true;
  };
  await hook();
  process.stdout.write = write;
  if (!process.exitCode) write(`${withLine(host, said, line)}\n`);
};

/** False for a host or a use that this version does not know: start.sh then says so itself. */
export const servePlugin = async ([host = "", use, folder = "."]: string[]): Promise<boolean> => {
  if (!isHost(host)) return false;
  const plugin = path.resolve(folder);
  // No such file is there: the code takes the folder above it for its package, and its name for a hook's.
  process.argv = [process.argv[0], path.join(ownPackage(), "dist", "workit-hook.js")];
  for (const own of ["CLAUDE_PLUGIN_ROOT", "WORKIT_PLUGIN_ROOT"]) delete process.env[own];
  const { mcp } = HOSTS[host];
  if (use === "hook") await judge(host, versionIn(plugin));
  else if (use === "mcp" && mcp) {
    // Antigravity starts it in the plugin's folder, which is no project.
    process.env.PLUGIN_ROOT = plugin;
    await mcp();
  } else return false;
  return true;
};
