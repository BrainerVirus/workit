// #1148: a YouTrack project short name may be mixed case. Every issue-id
// check accepts `brCLAROdevops-1362` (the user's real key), and a malformed id
// is still refused with its reason shown.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { youTrackAsk } from "@/packages/workit-core/src/approvals/youtrack-ask";
import { readExternalContext } from "@/packages/workit-core/src/core/context-read";
import { context, parseIssueRef } from "@/packages/workit-core/src/core/youtrack";
import { ISSUE_RE } from "@/packages/workit-core/src/core/youtrack-id";
import { showDraft } from "@/packages/workit-core/src/core/youtrack-tools";
import { parseIssueRef as parseIssueLinkRef } from "@/packages/workit-core/src/forge/issue-link";
import { deriveYouTrackIssueFromBranch } from "@/packages/workit-core/src/forge/pr-body";
import { ytrackGate } from "@/packages/workit-core/src/hooks/ytrack-guard";
import { tempRoot } from "./hooks/hook-fixtures";

const KEY = "brCLAROdevops-1362";
const base = realpathSync(tempRoot("workit-yt-mixed-case-"));
const root = path.join(base, "repo");
mkdirSync(root, { recursive: true });
const saved = {
  config: process.env.WORKIT_CONFIG_DIR,
  state: process.env.WORKIT_STATE_DIR,
  youtrack: process.env.WORKIT_YOUTRACK_CONFIG,
};
beforeEach(() => {
  process.env.WORKIT_CONFIG_DIR = path.join(base, "config");
  process.env.WORKIT_STATE_DIR = path.join(base, "state");
  process.env.WORKIT_YOUTRACK_CONFIG = path.join(base, "no-youtrack.json");
});
afterAll(() => {
  for (const [key, name] of [
    ["config", "WORKIT_CONFIG_DIR"],
    ["state", "WORKIT_STATE_DIR"],
    ["youtrack", "WORKIT_YOUTRACK_CONFIG"],
  ] as const)
    if (saved[key] === undefined) delete process.env[name];
    else process.env[name] = saved[key];
  rmSync(base, { recursive: true, force: true });
});

test("the shared issue id accepts a mixed-case project short name", () => {
  expect(ISSUE_RE.test(KEY)).toBe(true);
  expect(ISSUE_RE.test("ABC-12")).toBe(true);
  for (const bad of ["1abc-2", "abc", "abc-", "-12", "ab c-1", "abc-1x"])
    expect(ISSUE_RE.test(bad), bad).toBe(false);
});

test("parseIssueRef and context take the mixed-case key, bare or in a URL", () => {
  expect(parseIssueRef(KEY)).toEqual({ issueId: KEY, source: "id" });
  expect(parseIssueRef(`https://yt.example.test/issue/${KEY}/some-title`)).toEqual({
    issueId: KEY,
    source: "url",
  });
  const scripts = { config: () => ({ data: {} }), parseDuration: () => ({}) };
  expect(context({ issue_id: KEY, workspace_root: root }, scripts)).toMatchObject({
    issueId: KEY,
  });
});

test("workit_context names why YouTrack context failed", async () => {
  const out = await readExternalContext(root, { kind: "youtrack", issueId: "not an id" });
  expect(out.ok).toBe(false);
  expect(JSON.stringify(out)).toContain("invalid or missing issue id");
});

test("the ytrack guard maps a mixed-case write to its workit youtrack call", () => {
  const time = ytrackGate(
    root,
    `ytrack work-item add ${KEY} --duration 7h30m --text "Soporte"`,
    "posix",
    false,
  );
  expect(time?.kind).toBe("deny");
  expect(time && "unblock" in time ? time.unblock : null).toBe(
    `workit youtrack time ${KEY} --minutes 450 --text Soporte --show`,
  );
  const note = ytrackGate(root, `ytrack issue comment add ${KEY} --body hola`, "posix", false);
  expect(note && "unblock" in note ? note.unblock : null).toBe(
    `workit youtrack note ${KEY} --markdown hola --show`,
  );
  const api = ytrackGate(
    root,
    `ytrack api -X POST /issues/${KEY}/comments -f text=hola`,
    "posix",
    false,
  );
  expect(api && "unblock" in api ? api.unblock : null).toBe(
    `workit youtrack note ${KEY} --markdown hola --show`,
  );
});

test("the host ask and issue links read the mixed-case key", () => {
  // Show, then post (#1196): the host asks only for a text --show printed.
  showDraft(`youtrack:${KEY}:comment`, "hola");
  expect(youTrackAsk(["note", KEY, "--markdown", "hola"], root)?.action).toBe(
    `workit youtrack note ${KEY}`,
  );
  expect(parseIssueLinkRef(`https://acme.youtrack.cloud/issue/${KEY}`, "github")).toMatchObject({
    ok: true,
    ref: { tracker: "youtrack", id: KEY },
  });
  expect(deriveYouTrackIssueFromBranch(`feature/${KEY}-respuesta`)).toBe(KEY);
  expect(deriveYouTrackIssueFromBranch("fix/opencode-1148-handoffs")).toBe("");
});

test("`issue comment list` only reads; `comment delete` stays a write no verb covers", () => {
  expect(ytrackGate(root, `ytrack issue comment list ${KEY}`, "posix", false)).toBeNull();
  expect(ytrackGate(root, `ytrack issue comment delete ${KEY} 4-1`, "posix", true)?.kind).toBe(
    "ask",
  );
});
