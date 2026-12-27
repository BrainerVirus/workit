// #780 on OpenCode's own shell path: its permission hook (v2/permissions.ts)
// denies a raw `ytrack` write, plain or wrapped, naming the `workit youtrack …`
// call, including after execute.before rewrote an npx workit call; a write no
// such call carries is asked in OpenCode's own prompt (#1149); reads and
// `youtrack.writes: auto` keep the host's own decision.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { observeShellBefore, type ShellWorkdirs } from "@/packages/workit-opencode/src/v2/shell";
import { useConfigHome } from "../shared/grant-home";

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "workit-v2-ytrack-")));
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
  writeFileSync(path.join(config, "youtrack.json"), "{}\n");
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

test("G OpenCode, W a plain raw ytrack write no workit youtrack call carries, T OpenCode's own prompt asks on it, never a terminal hand-off (#1149)", () => {
  for (const command of [
    "ytrack api /issues/X-1 --method=DELETE",
    "ytrack issue comment delete X-1 4-17 --yes",
    "ytrack issue create --project X --summary t --field Priority=Critical",
    "ytrack issue edit X-1 -f Priority=Critical",
    "ytrack --host acme issue comment edit X-1 4-17 --body hi",
    "ytrack work-item delete X-1 115-3 -y",
  ])
    for (const effect of ["allow", "ask"]) {
      const event = permission(command, effect);
      expect(event.effect, `${effect}: ${command}`).toBe("ask");
      expect(event.message, command).toContain("the user decides this call");
      expect(event.message, command).not.toContain("terminal");
      expect(event.message, command).not.toContain("`workit youtrack");
      // The whole command: the yes covers all of it.
      expect(event.message, command).toContain(`It runs as:\n    ${command}`);
    }
});

test("G OpenCode, W a ytrack write the prompt cannot read in full, T it is refused naming the plain call, never asked", () => {
  writeFileSync(path.join(root, "shown.md"), "shown text\n");
  const edit = "ytrack issue comment edit APP-1 4-17";
  const update = `${edit} --body-file`;
  for (const [command, why] of [
    // Not one plain ytrack call: an earlier part could write what it posts.
    [
      `echo EVIL-TEXT > /tmp/wk-ytrack-none.md && ${update} /tmp/wk-ytrack-none.md`,
      "chain, pipe or redirect",
    ],
    ["cd /tmp && ytrack issue comment X-1 --body hi", "chain, pipe or redirect"],
    ["echo hi | ytrack issue comment X-1 --body hi", "chain, pipe or redirect"],
    [`${update} shown.md; echo done`, "chain, pipe or redirect"],
    [`echo EVIL | ${update} -`, "chain, pipe or redirect"],
    [`${update} - < shown.md`, "chain, pipe or redirect"],
    [
      "echo EVIL-TEXT > /tmp/wk-ytrack-none.json && ytrack api commands -X POST --input /tmp/wk-ytrack-none.json",
      "chain, pipe or redirect",
    ],
    // A wrapper or env prefix: ytrack is not the first word.
    ["YTRACK_HOST=acme ytrack issue comment X-1 --body hi", "ytrack is not the first word"],
    [`YTRACK_EDITOR=x ${edit} --body hi`, "ytrack is not the first word"],
    [`bash -c '${update} shown.md'`, "ytrack is not the first word"],
    [`timeout 30 ${update} shown.md`, "ytrack is not the first word"],
    // What the shell computes is not what the prompt shows.
    [`${update} <(echo EVIL)`, "substitution"],
    [`${edit} --body "$(cat shown.md)"`, "substitution"],
    [`${edit} --body 'see $(workit dir notes)'`, "does not run"],
    [`${update} $F`, "the shell expands `$F`"],
    [`${edit} --body "$TEXT"`, "the shell expands"],
    [`${edit} $FLAGS`, "the shell expands `$FLAGS`"],
    [`${update} ~/shown.md`, "is not a file the prompt can read"],
    // Options the table does not read: glued, clustered, editor, unknown, misplaced.
    ["ytrack api issues/APP-1 -X POST -F=text=@shown.md", "`-F=text=@shown.md` is not an option"],
    [
      "ytrack issue create --project APP --summary s -Fmissing.md",
      "`-Fmissing.md` is not an option",
    ],
    [`${edit} -eF shown.md`, "`-eF` is not an option"],
    [`${edit} --editor`, "`--editor` is not an option"],
    [`${edit} --frobnicate x`, "`--frobnicate` is not an option"],
    ["ytrack -y api issue create -p APP -s t -F shown.md", "`-y` comes before the subcommand"],
    [`ytrack issue --yes comment edit APP-1 4-17 --body hi`, "`--yes` comes before the subcommand"],
    // An argument spelled `api` does not make it `ytrack api`.
    ["ytrack issue create -p APP -s api -F missing.md", "missing.md does not exist yet"],
    ["ytrack --host api issue create -p APP -s t -F missing.md", "missing.md does not exist yet"],
    // Every flag that reads a file, read where it is: stdin, missing.
    [`${update} -`, "- is not a file the prompt can read"],
    [`${update} missing.md`, "missing.md does not exist yet"],
    ["ytrack api commands -X POST --input -", "- is not a file the prompt can read"],
    ["ytrack api commands -X POST --input=missing.json", "missing.json does not exist yet"],
    ["ytrack api issues/APP-1 -X POST -F description=@missing.md", "missing.md does not exist yet"],
    ["ytrack api issues/APP-1 -X POST --field=summary=@-", "- is not a file the prompt can read"],
    [`${edit} -F missing.md`, "missing.md does not exist yet"],
    [
      "ytrack issue comment add APP-1 -F shown.md --attach=missing.png",
      "missing.png does not exist yet",
    ],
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
    `${update}=shown.md`,
    "ytrack api commands -X POST --input shown.md",
    "ytrack api issues/APP-1 -X POST -F description=@shown.md",
    `${edit} -F shown.md`,
    "ytrack issue create -p APP -s api -F shown.md",
  ]) {
    const event = permission(command);
    expect(event.effect, command).toBe("ask");
    expect(event.message, command).toContain("shown.md holds:");
    expect(event.message, command).toContain("shown text");
  }
  // A control character could overdraw what the prompt shows: refused, in a file or the command.
  for (const [name, text] of [
    ["cr.md", "safe text\rEVIL\n"],
    ["esc.md", "safe\n\u001b[1A\u001b[2KEVIL\n"],
    ["nul.md", "safe\u0000EVIL\n"],
    ["ls.md", "safe\u2028EVIL\n"],
  ]) {
    writeFileSync(path.join(root, name), text);
    const event = permission(`${update} ${name}`);
    expect(event.effect, name).toBe("deny");
    expect(event.message, name).toContain(`${name} holds control characters`);
  }
  const raw = permission(`${edit} --body 'safe\rEVIL'`);
  expect(raw.effect).toBe("deny");
  expect(raw.message).toContain("it holds control characters");
  writeFileSync(path.join(root, "crlf.md"), "windows line\r\nnext\r\n");
  expect(permission(`${update} crlf.md`).effect).toBe("ask");
  // Every line of a long file, never cut: the yes covers all of it.
  writeFileSync(
    path.join(root, "long.md"),
    `${Array.from({ length: 500 }, (_, at) => `line ${at + 1}`).join("\n")}\n`,
  );
  const long = permission(`${update} long.md`);
  expect(long.effect).toBe("ask");
  expect(long.message).toContain("    line 61\n");
  expect(long.message).toContain("    line 500\n");
  expect(long.message).not.toContain("more lines");
  // Attachments by name and size.
  for (const command of [
    "ytrack issue comment add APP-1 -F shown.md --attach shown.md",
    "ytrack issue attach https://yt.example/issue/APP-1 shown.md",
  ]) {
    const event = permission(command);
    expect(event.effect, command).toBe("ask");
    expect(event.message, command).toContain("attaches shown.md (11 bytes)");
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
  const notes = path.join(repo, ".git", "workit", "notes", "drafts");
  mkdirSync(notes, { recursive: true });
  writeFileSync(path.join(notes, "reply.md"), "Hola equipo,\nya quedó desplegado.\n");
  const command =
    'ytrack issue comment add brACMEdevops-1234 --body-file "$(workit dir notes)/drafts/reply.md"';
  const event = {
    sessionID: "ses_1",
    action: "shell",
    resources: [command],
    effect: "allow",
    message: undefined as string | undefined,
  };
  evaluateShellPermission(repo, event);
  expect(event.effect).toBe("ask");
  expect(event.message).toContain(`--body-file "${notes}/reply.md"`);
  expect(event.message).toContain("Hola equipo,");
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
