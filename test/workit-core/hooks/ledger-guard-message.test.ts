// #1151: a ledger guard refusal names the path the command resolves to, the
// ledger that path holds, and advice that fits the verb (rm or mv); a scratch
// dir that holds no ledger stays removable.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLAUDE_CODE_DESCRIPTOR, handleHook } from "@/packages/workit-core/src/hooks/index";

// The native realpath expands a Windows 8.3 short name (RUNNER~1), as the guard does.
const tmp = realpathSync.native(mkdtempSync(path.join(tmpdir(), "workit-ledger-guard-")));
/** The filesystem root an empty variable resolves to: `/`, or `C:\\` on Windows. */
const root = path.parse(tmp).root;
const repo = path.join(tmp, "repo");
spawnSync("git", ["init", "-q", "-b", "feature/x", repo], { timeout: 30_000 });
const ledger = path.join(repo, ".git", "workit", "ledger");
mkdirSync(ledger, { recursive: true });
writeFileSync(path.join(ledger, "ledger.jsonl"), "{}\n");
mkdirSync(path.join(repo, "sub"));
// The shape of an agent's scratch dir: `/tmp/claude-1000/-/<id>/scratchpad/up`.
const scratch = path.join(tmp, "claude-1000", "-", "abc", "scratchpad", "up");
mkdirSync(scratch, { recursive: true });
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const shellPre = (cwd: string, command: string) =>
  handleHook(
    {
      host: "opencode",
      cwd,
      session: { id: "s-lead", agentId: null, agentType: null, parentId: null },
      permissionMode: "default",
      transcriptPath: null,
      event: {
        kind: "shell.pre",
        command,
        toolUseId: null,
        toolInput: { command },
        dialect: "posix",
      },
    },
    { descriptor: CLAUDE_CODE_DESCRIPTOR, addendum: null },
  );
const refusal = (cwd: string, command: string): string | null => {
  const decision = shellPre(cwd, command);
  return decision.kind === "deny" && decision.reason.includes("ledger guard")
    ? decision.reason
    : null;
};

test("Given an agent's scratch dir that holds no ledger, When the command removes it through a variable, a cd chain or a shell function, Then the ledger guard allows it", () => {
  for (const command of [
    `S=${scratch}; rm -rf $S; mkdir -p $S; cd $S; get(){ d=$(mktemp -d); echo $d; }`,
    `S=${scratch}; rm -rf "$S"; mkdir -p "$S"; cd "$S"; get(){ d="$1"; rm -rf "$d"/*; }`,
    `S=${scratch}\nrm -rf $S\nmkdir -p $S\ncd $S\nget(){ d=$(curl -s x); rm -rf $d; }`,
    `S=${scratch}; cd $S && rm -rf $S`,
    `S=${scratch}; get(){ rm -rf $S; }; get`,
    `d=$(mktemp -d); rm -rf $d`,
  ])
    expect(refusal(repo, command), command).toBeNull();
});

test("Given a variable that is unset or empty, When rm -rf of it resolves to / or the repository, Then the refusal names the resolved path, the variable as written and the ledger it holds", () => {
  for (const [command, resolved, written] of [
    ["rm -rf $UNSET/", root, "$UNSET/"],
    ['rm -rf "$UNSET"/', root, "$UNSET/"],
    ["S=; rm -rf $S/", root, "$S/"],
    ["rm -rf $UNSET", repo, "$UNSET"],
  ]) {
    const reason = refusal(repo, command);
    expect(reason, command).not.toBeNull();
    expect(reason, command).toContain(`removes ${resolved} `);
    expect(reason, command).toContain(`\`${written}\``);
    expect(reason, command).toContain("unset or empty");
    expect(reason, command).toContain(ledger);
  }
});

test("Given a literal path or a glob, When rm removes a ledger's dir, Then the refusal names the resolved path and the ledger, and advises removing the files you made", () => {
  for (const [command, resolved] of [
    ["rm -rf .git/workit", path.join(repo, ".git", "workit")],
    ["rm -rf .gi?", path.join(repo, ".git")],
    [`rm -rf ${repo}`, repo],
  ]) {
    const reason = refusal(repo, command) ?? "";
    expect(reason, command).toContain(`removes ${resolved},`);
    expect(reason, command).toContain(ledger);
    expect(reason, command).toContain("Remove the files you made by name");
    expect(reason, command).not.toContain("unset or empty");
  }
});

test("Given a dir that holds a nested repository's ledger, When mv moves it, Then the refusal names the moved dir and the ledger, and advises moving files, not removing them", () => {
  for (const [cwd, command, moved] of [
    [tmp, `mv repo ${tmp}/elsewhere`, repo],
    [path.join(repo, "sub"), `mv -n .. ${tmp}/elsewhere`, repo],
    [repo, `mv .git/workit ${tmp}/elsewhere`, path.join(repo, ".git", "workit")],
  ]) {
    const reason = refusal(cwd, command) ?? "";
    expect(reason, command).toContain(`moves ${moved},`);
    expect(reason, command).toContain(ledger);
    expect(reason, command).toContain("Move the files you made");
    expect(reason, command).not.toContain("Remove the files you made");
  }
});

test("Given a target named like a removal marker Workit cannot read, When the hook reads it, Then the ledger guard still refuses it, unchecked", () => {
  for (const command of [
    "echo x > sub/.workit-removed-source~not-json",
    "touch sub/.workit-removed-source~%7Bbroken",
  ]) {
    const reason = refusal(repo, command) ?? "";
    expect(reason, command).toContain("the Workit ledger");
  }
});
