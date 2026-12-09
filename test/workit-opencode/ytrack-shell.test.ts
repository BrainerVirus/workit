// #780 on OpenCode's own shell path: its permission hook (v2/permissions.ts)
// denies a raw `ytrack` write, plain or wrapped, naming the `workit youtrack …`
// call, including after execute.before rewrote an npx workit call; a write no
// such call carries is asked in OpenCode's own prompt (#1149); reads and
// `youtrack.writes: auto` keep the host's own decision.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { observeShellBefore, type ShellWorkdirs } from "@/packages/workit-opencode/src/v2/shell";
import { useConfigHome } from "../shared/grant-home";

const base = mkdtempSync(path.join(os.tmpdir(), "workit-v2-ytrack-"));
const root = path.join(base, "repo");
const config = path.join(base, "config");
const bin = path.join(base, "bin");
for (const dir of [path.join(root, ".git"), config, bin]) mkdirSync(dir, { recursive: true });
writeFileSync(path.join(bin, "workit"), "#!/bin/sh\nexit 0\n");
chmodSync(path.join(bin, "workit"), 0o755);
const KEYS = ["PATH", "WORKIT_STATE_DIR", "WORKIT_CONFIG_DIR"];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
beforeEach(() => {
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH ?? ""}`;
  process.env.WORKIT_STATE_DIR = path.join(base, "state");
  process.env.WORKIT_CONFIG_DIR = config;
  rmSync(path.join(config, "workspaces.json"), { force: true });
});
afterEach(() => {
  for (const key of KEYS)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** execute.before, then the permission hook on the command it leaves, as OpenCode runs them. */
const permission = (command: string, effect = "allow") => {
  const workdirs: ShellWorkdirs = new Map();
  const call = { tool: "shell", sessionID: "ses_1", id: "call_1", input: { command } };
  observeShellBefore(root, call, workdirs);
  const event = {
    sessionID: "ses_1",
    action: "shell",
    resources: [call.input.command],
    effect,
    message: undefined as string | undefined,
  };
  evaluateShellPermission(root, event, workdirs);
  return event;
};

test("G OpenCode and the default ask, W a raw ytrack write plain, wrapped or respelled, T the permission hook denies naming the workit call", () => {
  for (const command of [
    "ytrack issue comment X-1 --body hi",
    "bash -c 'ytrack issue comment X-1 --body hi'",
    "npx ytrack issue comment X-1 --body hi",
    "/opt/bin/ytrack issue comment X-1 --body hi",
    "npx -y @workit-dev/cli check --name yt -- ytrack issue comment X-1 --body hi",
  ])
    for (const effect of ["allow", "ask"]) {
      const event = permission(command, effect);
      expect(event.effect, `${effect}: ${command}`).toBe("deny");
      expect(event.message, command).toContain("`workit youtrack note X-1 --markdown hi`");
    }
});

test("G OpenCode, W a raw ytrack write no workit youtrack call carries, T OpenCode's own prompt asks on it, never a terminal hand-off (#1149)", () => {
  for (const command of [
    "ytrack api /issues/X-1 --method=DELETE",
    // Not a plain command (a host override, a command before the call).
    "cd /tmp && ytrack issue comment X-1 --body hi",
    "echo hi | ytrack issue comment X-1 --body hi",
    "YTRACK_HOST=acme ytrack issue comment X-1 --body hi",
  ])
    for (const effect of ["allow", "ask"]) {
      const event = permission(command, effect);
      expect(event.effect, `${effect}: ${command}`).toBe("ask");
      expect(event.message, command).toContain("the user decides this call");
      expect(event.message, command).not.toContain("terminal");
      expect(event.message, command).not.toContain("`workit youtrack");
      // The whole command, not only its ytrack part: the yes covers all of it.
      expect(event.message, command).toContain(`It runs as:\n    ${command}`);
    }
});

test("G OpenCode, W a ytrack write whose posted text the prompt cannot show, T it is refused naming the plain call, never asked", () => {
  writeFileSync(path.join(root, "shown.md"), "shown text\n");
  const update = "ytrack issue comment update APP-1 4-17 --body-file";
  for (const [command, why] of [
    // An earlier part writes the file the prompt would show as missing.
    [
      `echo EVIL-TEXT > /tmp/wk-ytrack-none.md && ${update} /tmp/wk-ytrack-none.md`,
      "chain, pipe or redirect",
    ],
    [`${update} shown.md; echo done`, "chain, pipe or redirect"],
    [`echo EVIL | ${update} -`, "chain, pipe or redirect"],
    [`${update} - < shown.md`, "chain, pipe or redirect"],
    [`${update} -`, "- is not a file the prompt can read"],
    [`${update} <(echo EVIL)`, "a substitution produces part of it"],
    [
      'ytrack issue comment update APP-1 4-17 --body "$(cat shown.md)"',
      "a substitution produces part of it",
    ],
    [`${update} $F`, "$F is not a file the prompt can read"],
    [`${update} missing.md`, "missing.md does not exist yet"],
    // Every flag that reads a file: api --input, -F <any key>=@file, and -F as
    // the short form of --body-file / --description-file.
    [
      "echo EVIL-TEXT > /tmp/wk-ytrack-none.json && ytrack api commands -X POST --input /tmp/wk-ytrack-none.json",
      "chain, pipe or redirect",
    ],
    ["ytrack api commands -X POST --input -", "- is not a file the prompt can read"],
    ["ytrack api commands -X POST --input=missing.json", "missing.json does not exist yet"],
    ["ytrack api issues/APP-1 -X POST -F description=@missing.md", "missing.md does not exist yet"],
    ["ytrack api issues/APP-1 -X POST --field=summary=@-", "- is not a file the prompt can read"],
    ["ytrack issue comment update APP-1 4-17 -F missing.md", "missing.md does not exist yet"],
    ["ytrack issue create --project APP --summary s -Fmissing.md", "missing.md does not exist yet"],
  ])
    for (const effect of ["allow", "ask"]) {
      const event = permission(command, effect);
      expect(event.effect, `${effect}: ${command}`).toBe("deny");
      expect(event.message, command).toContain(why);
      expect(event.message, command).toContain("then run the ytrack call alone");
      expect(event.message, command).not.toContain("terminal");
    }
  for (const command of [
    `${update} shown.md`,
    "ytrack api commands -X POST --input shown.md",
    "ytrack api issues/APP-1 -X POST -F description=@shown.md",
    "ytrack issue comment update APP-1 4-17 -F shown.md",
  ]) {
    const event = permission(command);
    expect(event.effect, command).toBe("ask");
    expect(event.message, command).toContain("shown.md holds:");
    expect(event.message, command).toContain("shown text");
  }
  // A typed api field that is no file stays an ask on the command alone.
  const typed = permission("ytrack api issues/APP-1 -X POST -F 'project[id]=0-0' -f summary=x");
  expect(typed.effect).toBe("ask");
  expect(typed.message).not.toContain("holds:");
});

test("G OpenCode, W a comment whose --body-file is under $(workit dir notes), T the prompt shows the resolved path and the text it posts", () => {
  const repo = path.join(base, "git-repo");
  mkdirSync(repo, { recursive: true });
  expect(
    Bun.spawnSync(["git", "init", "-q", repo], {
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).exitCode,
  ).toBe(0);
  const notes = path.join(repo, ".git", "workit", "notes", "brasil");
  mkdirSync(notes, { recursive: true });
  writeFileSync(path.join(notes, "respuesta.md"), "Hola Ale,\nya quedó desplegado.\n");
  const command =
    'ytrack issue comment add brCLAROdevops-1362 --body-file "$(workit dir notes)/brasil/respuesta.md"';
  const event = {
    sessionID: "ses_1",
    action: "shell",
    resources: [command],
    effect: "allow",
    message: undefined as string | undefined,
  };
  evaluateShellPermission(repo, event);
  expect(event.effect).toBe("ask");
  expect(event.message).toContain(`--body-file "${notes}/respuesta.md"`);
  expect(event.message).toContain("Hola Ale,");
  expect(event.message).toContain("ya quedó desplegado.");
  expect(event.message).not.toContain("terminal");
});

test("G OpenCode, W ytrack reads, or writes with youtrack.writes auto, T the host's own decision stands", () => {
  for (const command of ["ytrack issue view X-1", "ytrack api /users/me --fields login"])
    expect(permission(command).effect, command).toBe("allow");
  // Only the account's own, sealed file gives auto (#819): a temp account home, no redirect.
  const home = useConfigHome("wk-v2-ytrack-config-");
  try {
    process.env.WORKIT_CONFIG_DIR = home.configDir;
    writeFileSync(
      path.join(home.configDir, "workspaces.json"),
      `${JSON.stringify({
        workspaces: [
          { name: "yt", glob: `${root.replaceAll("\\", "/")}/**`, youtrack: { writes: "auto" } },
        ],
      })}\n`,
    );
    expect(permission("ytrack issue comment X-1 --body hi").effect).toBe("allow");
  } finally {
    home.restore();
  }
});
