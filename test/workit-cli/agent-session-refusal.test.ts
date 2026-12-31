// `workit setup` and `workit uninstall --hosts` refuse from inside an agent
// session on one shared marker list, so the two cannot drift: an agent that
// could remove Workit's hooks and permission blocks could remove the guards
// themselves (#423). The user-only verbs (grant, approve, ledger void, release
// notes approve) read the same hosts' list, without WORKIT_SESSION_ID: there it
// names the acting session, which a user's own terminal may carry.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_SESSION_VARS } from "@/packages/workit-cli/src/admin/host-permissions";
import type { Io } from "@/packages/workit-cli/src/output";
import { agentMarker } from "@/packages/workit-cli/src/verbs/grant";
import { run as setup } from "@/packages/workit-cli/src/verbs/setup";
import { run as uninstall } from "@/packages/workit-cli/src/verbs/uninstall";
import { agentIdFromHostOnly } from "@/packages/workit-core/src/agent-stamp";
import {
  HOST_SESSION_ID_VARS,
  HOST_SHELL_VARS,
} from "@/packages/workit-core/src/core/host-shell-vars";
import { HOST_DESCRIPTORS } from "@/packages/workit-core/src/hooks/standing";
import { HOST_SESSION_VARS } from "@/packages/workit-core/src/host-session";

const scratch = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "wk-agent-session-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// One marker per host, as each host sets it in the shells its agent runs.
const MARKERS: Record<string, string> = {
  antigravity: "ANTIGRAVITY_CONVERSATION_ID",
  "claude-code": "CLAUDECODE",
  codex: "CODEX_THREAD_ID",
  cursor: "CURSOR_AGENT",
  opencode: "OPENCODE_SESSION_ID",
  pi: "PI_SESSION_ID",
  "t3-code": "T3CODE_THREAD_ID",
  workit: "WORKIT_SESSION_ID",
};

const run = async (
  verb: typeof setup,
  argv: string[],
  home: string,
  marker: string,
): Promise<{ code: number; envelope: Record<string, string> }> => {
  const out: string[] = [];
  const io: Io = {
    json: true,
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, [marker]: "1" },
    stdout: (text) => void out.push(text),
    stderr: () => {},
  };
  const code = await verb(argv, io);
  return { code, envelope: JSON.parse(out.join("").trim().split("\n").at(-1) ?? "") };
};

const cursorHome = (name: string): string => {
  const home = path.join(scratch, name);
  const pluginDir = path.join(home, ".cursor/plugins/local/workit");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(path.join(pluginDir, "plugin.json"), "{}\n");
  return home;
};

test("the marker table covers every variable setup refuses on", () => {
  expect(Object.values(MARKERS).toSorted()).toEqual([...AGENT_SESSION_VARS].toSorted());
});

for (const [host, marker] of Object.entries(MARKERS)) {
  test(`Given ${marker} (${host}), When uninstall --hosts=cursor --yes runs, Then it is refused naming the terminal command`, async () => {
    const home = cursorHome(`uninstall-${host}`);
    const { code, envelope } = await run(uninstall, ["--hosts=cursor", "--yes"], home, marker);
    expect(code).toBe(3);
    expect(envelope.code).toBe("blocked");
    expect(envelope.error).toBe(
      `an agent cannot run this (${marker} is set): hand the user \`workit uninstall --hosts=cursor --yes\` to run in their own terminal`,
    );
    expect(envelope.unblock).toBe("workit uninstall --hosts=cursor --yes");
  });

  test(`Given ${marker} (${host}), When setup --hosts=codex --yes runs, Then it is refused naming the terminal command`, async () => {
    const home = path.join(scratch, `setup-${host}`);
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    const { code, envelope } = await run(
      setup,
      ["--hosts=codex", "--no-shell", "--yes"],
      home,
      marker,
    );
    expect(code).toBe(3);
    expect(envelope.code).toBe("blocked");
    expect(envelope.error).toContain(`${marker} is set`);
    expect(envelope.error).toContain("workit setup --hosts=codex");
  });

  test(`Given ${marker} (${host}), When the bare uninstall picker runs, Then it is refused before any terminal check`, async () => {
    const { code, envelope } = await run(uninstall, [], scratch, marker);
    expect(code).toBe(3);
    expect(envelope.error).toBe(
      `an agent cannot run this (${marker} is set): hand the user \`workit uninstall --hosts=<hosts> --yes\` to run in their own terminal (\`--hosts=<hosts> --preview\` shows what it removes)`,
    );
    expect(envelope.unblock).toBe("workit uninstall --hosts=<hosts> --yes");
  });
}

test("one list of agent shell markers: every described host has its variable there, and every host session variable is one of them", () => {
  const listed: Record<string, string | undefined> = HOST_SHELL_VARS;
  expect(Object.keys(HOST_DESCRIPTORS).filter((host) => !listed[host])).toEqual([]);
  const names: readonly string[] = Object.values(HOST_SHELL_VARS);
  expect(HOST_SESSION_VARS.map(([name]) => name).filter((name) => !names.includes(name))).toEqual(
    [],
  );
});

test("the session variables are one list, and the native binary's own holds the same names", () => {
  const names: string[] = Object.values(HOST_SESSION_ID_VARS);
  expect(HOST_SESSION_VARS.map(([name]) => name)).toEqual(names);
  const source = readFileSync(
    path.join(import.meta.dir, "../../crates/workit-native/src/procs_cli.rs"),
    "utf8",
  );
  const list = /fn caller_session_from_env\(\)[^[]*\[([^\]]*)\]/u.exec(source)?.[1] ?? "";
  // It also reads CLAUDE_SESSION_ID, which is no variable of the shared list.
  const native = [...list.matchAll(/"(\w+)"/gu)].map(([, name]) => name);
  expect(native.filter((name) => name !== "CLAUDE_SESSION_ID").toSorted()).toEqual(
    names.toSorted(),
  );
});

for (const [host, marker] of Object.entries(MARKERS).filter(([name]) => name !== "workit"))
  test(`Given ${marker} (${host}), Then the user-only verbs and the agent stamp read an agent's shell, and an empty value is none`, () => {
    expect(agentMarker({ [marker]: "1" })).toBe(marker);
    expect(agentIdFromHostOnly({ [marker]: "1" })).toBe(true);
    expect(agentMarker({ [marker]: "" })).toBeUndefined();
    expect(agentIdFromHostOnly({ [marker]: "" })).toBe(false);
  });

test("Given a plain terminal, with or without a Workit session id, Then the user-only verbs' agent check does not refuse (#832)", () => {
  expect(agentMarker({ TERM: "xterm-256color", SHELL: "/bin/zsh" })).toBeUndefined();
  expect(agentMarker({ WORKIT_SESSION_ID: "1" })).toBeUndefined();
});

test("Given OpenCode started by T3 Code, Then its OPENCODE name still answers first (pr merge compares it)", () => {
  expect(agentMarker({ T3CODE_THREAD_ID: "t", OPENCODE_SESSION_ID: "s", OPENCODE: "1" })).toBe(
    "OPENCODE",
  );
});
