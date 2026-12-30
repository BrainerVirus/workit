// #1514: every refusal is counted under its guard's name (deny-spool.ts), never
// as `other`: what each gate answers through a host's hook, and how each launch
// refusal of the OpenCode plugin opens.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { denyRuleName } from "@/packages/workit-core/src/hooks/deny-spool";
import { codexAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { fixture, tempRoot, withProtectedMain } from "./hook-fixtures";

setDefaultTimeout(process.platform === "win32" ? 60_000 : 30_000);

const root = realpathSync(tempRoot("workit-deny-names-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
for (const args of [
  ["init", "-q", "-b", "main"],
  ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"],
  ["remote", "add", "origin", "git@github.com:o/r.git"],
])
  spawnSync("git", args, { cwd: root, timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
mkdirSync(path.join(root, ".git", "workit"), { recursive: true });

test("Given one command per gate, When Codex's hook refuses it, Then its reason carries that gate's name", async () => {
  await withProtectedMain((configDir) => {
    const dir = configDir.replaceAll("\\", "/");
    // The workspace uses YouTrack, so its gate is on.
    writeFileSync(
      path.join(configDir, "workspaces.json"),
      JSON.stringify({
        workspaces: [
          { name: "w", glob: `${root.replaceAll("\\", "/")}/**`, youtrack: { writes: "ask" } },
        ],
      }),
    );
    const deep = "eval ".repeat(6);
    for (const [command, name] of [
      ["git push origin HEAD:main", "raw push"],
      ["git push origin v1.0.0", "raw push"],
      ["gh pr merge 6", "raw merge"],
      ["gh api -X DELETE repos/o/r/git/refs/heads/main", "raw forge write"],
      ["rm .git/workit/store.db", "ledger guard"],
      [`rm ${dir}/workspaces.json`, "config guard"],
      ["workit grant set w merge=true", "user-only verb"],
      ["env A=1 workit feedback x", "named call"],
      [`cd ${root.replaceAll("\\", "/")} && workit git push || git push`, "one verb per call"],
      ["ytrack issue comment X-1 --body hi", "youtrack"],
      ["ytrack issue comment X-1 --body 'hi", "youtrack"],
      [`${deep}git push origin HEAD:main`, "hook failure"],
    ]) {
      const { json } = dispatchHook(
        codexAdapter,
        fixture("codex", "pre-tool-use-bash", root, { tool_input: { command } }),
        {},
      );
      const out = (json as { hookSpecificOutput?: Record<string, string> }).hookSpecificOutput;
      expect(out?.permissionDecision, command).toBe("deny");
      expect(denyRuleName(out!.permissionDecisionReason), command).toBe(name);
    }
  });
});

test("Given the launch refusals of the OpenCode plugin, When their opening words are read, Then each has a name", () => {
  const source = readFileSync(
    path.resolve(import.meta.dir, "../../../packages/workit-opencode/src/v2/lifecycle.ts"),
    "utf8",
  );
  const codes = new Set(
    [...source.matchAll(/[`"]([a-z]+(?:_[a-z]+)+: )/g)].map(([, code]) => code),
  );
  expect(codes.size).toBeGreaterThan(1);
  for (const code of codes) expect(denyRuleName(code), code).not.toBe("other");
});
