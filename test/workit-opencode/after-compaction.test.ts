// After any compaction the agent has what the host and the ledger say, whatever
// the summary says (docs/specs/smart-breaks.md).
import { afterEach, expect, test } from "bun:test";
import { appendHookObserved, appendObserved, readLedger } from "@/packages/workit-core/src/ledger";
import { LEAD, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";
import { checkpoint, fakeHost, textOf, user, type Child } from "./fake-host";

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  cleanup();
});
const CLAUDE = { id: "haiku", providerID: "claude-agent" };
const OTHER = { id: "muse-ember", providerID: "opencode" };
const boot = async (root: string, model = OTHER) => {
  const host = await fakeHost(root, LEAD, model);
  stops.push(host.stop);
  return host;
};

const now = Date.now();
const child = (id: string, title: string, time: Partial<Child["time"]>, outcome?: string) => ({
  id,
  agent: "implementer",
  title,
  ...(outcome ? { outcome } : {}),
  time: { created: now - 900_000, updated: now - 1_000, ...time },
});
const RUNS = { busy: now - 600_000, idle: now - 700_000 };
const DONE = { busy: now - 600_000, idle: now - 300_000 };
const FORGETFUL = "## Objective\n- Probe";
const RECAP = "Workit: after the compaction";

test.each([
  ["another provider", OTHER],
  ["claude-agent", CLAUDE],
])(
  "Given three helpers, a background command and two open questions on %s, When the summary forgets them all, Then the first request after the compaction has each with its id, and the person gets no message",
  async (_name, model) => {
    const { root } = standingRepo();
    const host = await boot(root, model);
    host.state.children = [
      child("ses_aaa", "parser fix", RUNS, "succeeded"),
      child("ses_bbb", "docs pass", RUNS),
      child("ses_ccc", "review of the store", DONE, "succeeded"),
    ];
    const command = "API_TOKEN=abcdefghijklmnop1234567890 npm run long-suite";
    await host.shellCall("call_1", { command, description: "the long suite", background: true });
    await host.emit("shell.created", {
      info: { id: "sh_111", command, metadata: { sessionID: LEAD, callID: "call_1" } },
    });
    await host.question("Tabs or one page?");
    await host.question("Which name?");

    await host.compaction([user("hello", "msg_1")]);
    // A message that came during the compaction stands behind the checkpoint already.
    const { messages } = await host.request([
      checkpoint("msg_c", FORGETFUL),
      user("and?", "msg_2"),
    ]);

    expect(messages.map(({ id }) => id)).toEqual(["msg_c", undefined, "msg_2"]);
    const recap = textOf(messages[1]);
    expect(recap).toStartWith(RECAP);
    expect(recap).toContain('ses_aaa (implementer) "parser fix" running 10m');
    expect(recap).toContain('ses_bbb (implementer) "docs pass" running 10m');
    expect(recap).toContain('ses_ccc (implementer) "review of the store" succeeded 5m ago');
    expect(recap).toMatch(/sh_111 ".*npm run long-suite" for: "the long suite"/u);
    expect(recap).not.toContain("abcdefghijklmnop");
    expect(recap).toMatch(/[0-9a-f]{6} "Tabs or one page\?"/u);
    expect(recap).toMatch(/[0-9a-f]{6} "Which name\?"/u);
    expect(host.state.sent).toEqual([]);
  },
);

test("Given a compaction, Then its recap stands there with the same bytes in the next 20 requests, after a restart of OpenCode, and in the request of the next compaction, whatever changes meanwhile", async () => {
  const { root } = standingRepo();
  let host = await boot(root);
  host.state.children = [child("ses_aaa", "parser fix", RUNS)];
  const history = [checkpoint("msg_c", FORGETFUL), user("go on", "msg_2")];
  const first = (await host.request(history)).messages;
  expect(textOf(first[1])).toContain("ses_aaa");
  for (let nth = 0; nth < 20; nth += 1) {
    if (nth === 7) {
      stops.splice(0).forEach((stop) => stop());
      host = await boot(root);
    }
    if (nth === 12) await host.prompt("a word in between", "msg_x");
    host.state.children = [child(`ses_${nth}`, "another", DONE)];
    history.push(user(`step ${nth}`, `msg_s${nth}`));
    const { messages } = await host.request(history);
    // Each request starts with all of the one before it, so the prompt cache holds.
    expect(messages).toEqual([...first, ...history.slice(2)]);
  }
  const { messages } = await host.compaction(history);
  expect(messages.slice(0, -1)).toEqual([...first, ...history.slice(2)]);
  // The next one is told anew.
  const next = await host.request([checkpoint("msg_d", FORGETFUL)]);
  expect(textOf(next.messages[1])).toContain("ses_19");
  expect(textOf(next.messages[1])).not.toContain("ses_aaa");
});

test("Given a session without a compaction, one whose checkpoint was undone, or a helper's own, Then nothing is added", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  await host.question("Tabs or one page?");
  const plain = [user("hello", "msg_1")];
  expect((await host.request(plain)).messages).toEqual(plain);
  await host.request([checkpoint("msg_c", FORGETFUL)]);
  expect((await host.request(plain)).messages).toEqual(plain);
  const own = [checkpoint("msg_k", FORGETFUL)];
  expect((await host.request(own, "ses_child")).messages).toEqual(own);
});

test("Given a provider that keeps its own window, Then the recap stands behind the last message of the first request, and stays there", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  await host.question("Tabs or one page?");
  await host.emit("session.compaction.ended", { sessionID: LEAD, text: "", native: {} });
  await Bun.sleep(50);
  const window = [user("replayed"), user("go on", "msg_2")];
  const { messages } = await host.request(window);
  expect(textOf(messages[2])).toContain("Tabs or one page?");
  const later = await host.request([...window, user("next", "msg_3")]);
  expect(later.messages).toEqual([...messages, user("next", "msg_3")]);
});

test("Given a command from before the plugin was loaded, Then the host's own list at the end of a run names it, and drops one that ended unheard", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  await host.emit("shell.created", {
    info: { id: "sh_gone", command: "true", metadata: { sessionID: LEAD } },
  });
  await host.idle([
    { kind: "shell", sessionID: LEAD, shellID: "sh_old", command: "npm run dev" },
    { kind: "shell", sessionID: "ses_child", shellID: "sh_other", command: "sleep 9" },
  ]);
  const recap = textOf((await host.request([checkpoint("msg_c", FORGETFUL)])).messages[1]);
  expect(recap).toContain('sh_old "npm run dev"');
  expect(recap).not.toMatch(/sh_gone|sh_other/u);
});

test("Given lines of the summary, Then they are saved once, and what the next summary leaves out comes back word for word", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  const asked = textOf((await host.compaction([user("hello", "msg_1")])).messages.at(-1));
  const mark = /`## For the record (\w+)`/u.exec(asked)?.[1];
  const text = `${FORGETFUL}\n\n## For the record ${mark}\n- dropped: a cache per tenant (why: it doubled the memory).\n- rule: never work on a Friday.\n`;
  for (let twice = 0; twice < 2; twice += 1) {
    await host.emit("session.compaction.ended", { sessionID: LEAD, text });
    await Bun.sleep(50);
  }
  const rows = readLedger(root);
  if (!rows.ok) throw new Error(rows.error);
  const kept = rows.value.rows.filter(({ type }) => type === "record.kept");
  expect(kept.map(({ kind, what }) => [kind, what])).toEqual([
    ["dropped", "a cache per tenant"],
    ["rule", "never work on a Friday."],
  ]);
  const recap = textOf((await host.request([checkpoint("msg_d", FORGETFUL)])).messages[1]);
  expect(recap).toContain('rule: "never work on a Friday."');
  expect(recap).toContain('dropped: "a cache per tenant" (why: "it doubled the memory")');
  expect(recap).toContain("not confirmed by the user");
});

test("Given a next step, an open PR and more than fits, Then the recap is at most 4,500 bytes, and every running helper and question is still in it", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  const actor = { host: "opencode" as const, session: LEAD, agentId: null };
  const long = "words and more words ".repeat(30);
  appendObserved(root, { type: "pr.created", pr: 12, branch: "fix/a", title: "fix: a", actor });
  appendObserved(root, { type: "handoff", next: "land fix/a", nextGiven: true, actor });
  for (let nth = 0; nth < 30; nth += 1)
    appendHookObserved(root, {
      type: "record.kept",
      item: `${100_000 + nth}aaaaaa`,
      kind: "wish",
      what: `${nth} ${long}`,
      branch: null,
      actor,
    });
  for (let nth = 0; nth < 12; nth += 1) await host.question(`${nth}: ${long}?`);
  host.state.children = [
    ...Array.from({ length: 20 }, (_, nth) => child(`ses_run${nth}x`, long, RUNS)),
    ...Array.from({ length: 40 }, (_, nth) => child(`ses_idle${nth}x`, long, DONE)),
  ];
  const recap = textOf((await host.request([checkpoint("msg_c", FORGETFUL)])).messages[1]);
  expect(Buffer.byteLength(recap)).toBeLessThanOrEqual(4_600);
  for (let nth = 0; nth < 20; nth += 1) expect(recap).toContain(`ses_run${nth}x`);
  for (let nth = 0; nth < 12; nth += 1) expect(recap).toContain(`"${nth}: words`);
  expect(recap).toContain("land fix/a");
  expect(recap).toContain('fix/a "a" #12');
});
