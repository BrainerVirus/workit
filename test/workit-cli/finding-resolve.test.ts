import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { subcommandHelp } from "@/packages/workit-cli/src/help";
import { findSubcommand, findVerb } from "@/packages/workit-cli/src/verbs/registry";
import { runTaskCommand } from "@/packages/workit-cli/src/task";
import { TaskStore, WorkitCore } from "@/packages/workit-core/src/core";
import { worktreeTree } from "@/packages/workit-core/src/git/rev";
import { checkObservation } from "../workit-core/task-fixtures";

// #317: the finding round-trip in one turn: a dismissal or a deferral needs a
// reason, a fix a passing check.

const scope = { description: "checkout", paths: ["."], exclusions: [] };
const ref = { kind: "file", path: "src/retry.ts", digest: null };
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const git = (root: string, args: string[]) =>
  spawnSync("git", args, { cwd: root, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });

const checkout = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-finding-resolve-"));
  roots.push(root);
  for (const args of [
    ["init", "-q", "-b", "feature/x"],
    ["config", "user.email", "t@e.invalid"],
    ["config", "user.name", "T"],
    ["commit", "-q", "--allow-empty", "-m", "base"],
  ])
    git(root, args);
  return root;
};

const cli = async (root: string, argv: string[]) => {
  let stdout = "";
  const code = await runTaskCommand([...argv, "--json"], {
    cwd: root,
    out: { write: (chunk) => void (stdout += chunk) },
    err: { write: () => {} },
  });
  return { code, json: () => JSON.parse(stdout) };
};

const payload = (value: Record<string, unknown>) => ["--payload", JSON.stringify(value)];

const recordFinding = async (root: string, extra: Record<string, unknown> = {}) => {
  const recorded = await cli(root, [
    "finding",
    "record",
    ...payload({
      claim: "retry loop swallows the timeout",
      consequence: "a hung call reads as success",
      scope,
      refs: [ref],
      ...extra,
    }),
  ]);
  expect(recorded.code, JSON.stringify(recorded.json())).toBe(0);
  return recorded.json().data.id as string;
};

const resolve = (root: string, findingId: string, disposition = "dismissed") =>
  cli(root, [
    "finding",
    "resolve",
    ...payload({ findingId, disposition, reason: "the loop already rethrows" }),
  ]);

/** A `workit check` the CLI observed on `root`'s current tree. */
const passCheck = (root: string) => {
  const store = new TaskStore(root);
  const found = store.implicitTask({
    provenance: { kind: "host_observed", host: "workit_cli", session: null, workerId: null },
    create: false,
  });
  if (!found.ok || !found.data) throw new Error("no task");
  const recorded = new WorkitCore(store, {
    root,
    caller: { host: "workit_cli", actor: "cli" },
    capabilities: [],
    constraints: [],
    now: () => new Date().toISOString(),
  }).observeCheck({
    taskId: found.data.task.id,
    observation: checkObservation({ tree: worktreeTree(root)!.key }),
  });
  if (!recorded.ok) throw new Error(recorded.error);
  return recorded.data.id;
};

test.each(["dismissed", "deferred"])(
  "Given a finding, When the lead resolves it as %s with a reason, Then it closes with no evidence or decision",
  async (disposition) => {
    const root = checkout();
    const resolved = await resolve(root, await recordFinding(root), disposition);
    expect(resolved.code, JSON.stringify(resolved.json())).toBe(0);
    expect(resolved.json().data.data).toMatchObject({
      disposition,
      resolution: { reason: "the loop already rethrows", evidenceIds: [], decisionIds: [] },
    });
  },
);

test("Given the example of `workit help finding resolve`, When it runs with the start of a finding's id, also from another branch, Then it resolves that finding", async () => {
  const entry = findVerb("finding")!;
  const help = subcommandHelp(entry, findSubcommand(entry, "resolve")!);
  const root = checkout();
  const id = await recordFinding(root);
  git(root, ["switch", "-q", "-c", "feature/y"]);
  const example = JSON.parse(/--payload '(.+)'$/u.exec(help.examples[0])![1]);
  expect(Object.keys(example)).toEqual(["findingId", "disposition", "reason"]);
  for (const key of Object.keys(example)) expect(help.summary).toContain(key);
  const short = id.slice(0, example.findingId.length);
  const resolved = await cli(root, [
    "finding",
    "resolve",
    ...payload({ ...example, findingId: short }),
  ]);
  expect(resolved.code, JSON.stringify(resolved.json())).toBe(0);
  expect(resolved.json().data).toMatchObject({ id, data: { disposition: "dismissed" } });
});

test("Given no check since the finding, When it is resolved as fixed, Then it is refused naming the command; after a passing check it closes citing it", async () => {
  const root = checkout();
  const findingId = await recordFinding(root);
  const refused = await resolve(root, findingId, "fixed");
  expect(refused.code).toBe(1);
  expect(refused.json()).toMatchObject({
    code: "permission_denied",
    error: expect.stringContaining("run `workit check <name>`"),
  });
  const checkId = passCheck(root);
  const fixed = await resolve(root, findingId, "fixed");
  expect(fixed.json().data.data.resolution.evidenceIds).toEqual([checkId]);
});

test("Given a finding in another branch's task of the checkout, When resolved without --task, Then it is routed to that task", async () => {
  const root = checkout();
  git(root, ["switch", "-q", "-c", "helper"]);
  const findingId = await recordFinding(root);
  git(root, ["switch", "-q", "feature/x"]);
  // feature/x's own task, the implicit one here, holds another finding.
  await recordFinding(root, { claim: "branch task finding" });
  const resolved = await resolve(root, findingId);
  expect(resolved.code, JSON.stringify(resolved.json())).toBe(0);
  expect(resolved.json().data.data.disposition).toBe("dismissed");
});

test("Given the retro's wrong finding payloads, When the CLI refuses them, Then each error prints one valid example payload for its action", async () => {
  const root = checkout();
  const findingId = await recordFinding(root);
  for (const [action, body] of [
    ["resolve", { id: findingId, resolution: "fixed" }],
    ["resolve", { findingId, disposition: "resolved", reason: "r" }],
    ["record", { severity: "high", title: "t", file: "src/a.ts", branch: "feature/x" }],
  ] as const) {
    const refused = await cli(root, ["finding", action, ...payload(body)]);
    expect(refused.code).toBe(1);
    const error = refused.json().error as string;
    expect(error).not.toContain("operation input is invalid");
    const example = JSON.parse(error.match(/Example: (\{.*\})$/u)![1]) as Record<string, unknown>;
    expect(example.action).toBe(action);
    expect(Object.keys(example)).toContain(action === "record" ? "claim" : "findingId");
    if (action === "resolve") expect(example).toMatchObject({ disposition: "fixed" });
  }
});

// #1005: a fix is a fact about the branch, not about one tree hash.
test("Given a finding resolved fixed with a passing check, When two more commits land and the check is re-recorded, Then it is not listed open and keeps its resolution", async () => {
  const root = checkout();
  const findingId = await recordFinding(root);
  const verified = passCheck(root);
  const resolved = await resolve(root, findingId, "fixed");
  expect(resolved.code, JSON.stringify(resolved.json())).toBe(0);
  for (const step of ["one", "two"]) {
    writeFileSync(path.join(root, "retry.ts"), `${step}\n`);
    git(root, ["add", "retry.ts"]);
    git(root, ["commit", "-q", "-m", step]);
    passCheck(root);
  }
  const open = await cli(root, ["finding", "list", "--status", "open"]);
  expect(open.json().data.findings).toEqual([]);
  const { taskId } = (await cli(root, ["finding", "list"])).json().data.findings[0];
  const inspected = await cli(root, ["task", "inspect", "--task", taskId, "--view", "full"]);
  const finding = inspected
    .json()
    .data.task.findings.find((entry: { id: string }) => entry.id === findingId);
  expect(finding.data).toMatchObject({
    disposition: "fixed",
    resolution: { evidenceIds: [verified] },
  });
});

/** Run `body` in a shell the host gave `env` (a child's session or agent id). */
const as = async <T>(env: Record<string, string>, body: () => Promise<T>): Promise<T> => {
  const saved = { ...process.env };
  delete process.env.WORKIT_AGENT_ID;
  Object.assign(process.env, env);
  try {
    return await body();
  } finally {
    for (const key of ["WORKIT_SESSION_ID", "WORKIT_AGENT_ID"])
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
  }
};

test.each([
  ["a host-derived child session", { WORKIT_SESSION_ID: "lead:child" }],
  ["a subagent on its lead's session", { WORKIT_SESSION_ID: "lead", WORKIT_AGENT_ID: "a1b2" }],
])(
  "Given %s, When it dismisses or defers the lead's finding, Then it is refused, --actor or not; its own it may dismiss, and the lead may do both",
  async (_who, child) => {
    const root = checkout();
    const lead = { WORKIT_SESSION_ID: "lead" };
    const [first, second] = await as(lead, async () => [
      await recordFinding(root),
      await recordFinding(root, { claim: "another" }),
    ]);
    const own = await as(child, () => recordFinding(root, { claim: "the child's" }));
    await as(child, async () => {
      for (const disposition of ["dismissed", "deferred"]) {
        const refused = await resolve(root, first, disposition);
        expect(refused.code).toBe(1);
        expect(refused.json()).toMatchObject({
          code: "permission_denied",
          error: expect.stringContaining("the lead resolves it"),
        });
      }
      const posing = await cli(root, [
        "finding",
        "resolve",
        "--actor",
        "lead",
        ...payload({ findingId: first, disposition: "dismissed", reason: "no" }),
      ]);
      expect(posing.code).toBe(1);
      expect((await resolve(root, own)).code).toBe(0);
    });
    await as(lead, async () => {
      expect((await resolve(root, first, "dismissed")).code).toBe(0);
      expect((await resolve(root, second, "deferred")).code).toBe(0);
    });
  },
);
