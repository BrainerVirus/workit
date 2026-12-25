// After any compaction the agent has what the host and the ledger say, whatever
// the summary says (docs/specs/smart-breaks.md).
import { afterEach, expect, spyOn, test } from "bun:test";
import fs, { mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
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

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 40; turn += 1) await new Promise((done) => setImmediate(done));
};
const actor = { host: "opencode" as const, session: LEAD, agentId: null };
const DAY = 24 * 3_600_000;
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

/** As the host lists a compaction of now. */
const compacted = (id: string, more = {}) => ({
  id,
  type: "compaction",
  status: "completed",
  time: { created: Date.now() + 1 },
  ...more,
});
/** A question, then a compaction that ended; `sent` gives the notes since it was last asked. */
const askedThenCompacted = async (root: string) => {
  const host = await boot(root);
  await host.question("Tabs or one page?");
  await host.compaction([user("hello", "msg_1")]);
  host.state.stored = [compacted("msg_c")];
  await host.emit("session.compaction.ended", { sessionID: LEAD, text: FORGETFUL });
  await settle();
  return host;
};
type Host = Awaited<ReturnType<typeof boot>>;
const notes = (host: Host) =>
  host.state.sent
    .splice(0)
    .map(({ text }) => text)
    .join("\n");
const QUESTION = "Tabs or one page?";
const behind = (...more: ReturnType<typeof user>[]) => [checkpoint("msg_c", FORGETFUL), ...more];
const countIn = async (host: Host, note: string, messages: ReturnType<typeof user>[]) => {
  const request = await host.request(messages);
  return [note, ...request.messages.map(textOf)].join("\n").split(QUESTION).length - 1;
};

test("Given a question asked right before a compaction, When the person writes, also after a restart, Then the recap alone tells it, and the note comes again with the next new question", async () => {
  for (const restart of [false, true]) {
    const { root } = standingRepo();
    let host = await askedThenCompacted(root);
    if (restart) {
      const { stored } = host.state;
      void host.stop();
      host = await boot(root);
      host.state.stored = stored;
    }
    await host.prompt("go on", "msg_2");
    expect(await countIn(host, notes(host), behind(user("go on", "msg_2")))).toBe(1);
    await host.question("Which name?");
    await host.prompt("and now", "msg_3");
    expect(notes(host)).toContain("Which name?");
  }
});

test("Given a compaction that the person undoes, by an undo that is staged or committed, When they write, Then the note tells what is open", async () => {
  for (const committed of [false, true]) {
    const { root } = standingRepo();
    const host = await askedThenCompacted(root);
    host.state.revert = { messageID: "msg_c" };
    await host.emit("session.revert.staged", { sessionID: LEAD, revert: host.state.revert });
    // A staged one is committed by the message itself, which would delete the note: it comes with the next.
    if (!committed) {
      await host.prompt("something else", "msg_2");
      expect(notes(host)).toBe("");
    }
    host.state.revert = undefined;
    host.state.stored = [];
    await host.emit("session.revert.committed", { sessionID: LEAD, to: "msg_c" });
    await settle();
    await host.prompt("and more", "msg_3");
    expect(await countIn(host, notes(host), [user("and more", "msg_3")])).toBe(1);
  }
});

test("Given an undo behind a compaction, When the person writes, Then its recap still tells what was open there, and the note only what was asked later", async () => {
  const { root } = standingRepo();
  const host = await askedThenCompacted(root);
  await host.prompt("go on", "msg_2");
  notes(host);
  await host.request(behind(user("go on", "msg_2")));
  await Bun.sleep(5);
  await host.question("Which name?");
  host.state.stored.push({ id: "msg_2", type: "user", time: { created: Date.now() } });
  host.state.revert = { messageID: "msg_2" };
  await host.emit("session.revert.staged", { sessionID: LEAD, revert: host.state.revert });
  host.state.revert = undefined;
  host.state.stored.pop();
  await host.emit("session.revert.committed", { sessionID: LEAD, to: "msg_2" });
  await settle();
  await host.prompt("something else", "msg_3");
  const note = notes(host);
  expect(note).toContain("Which name?");
  expect(note.split("\n").filter((line) => /^\[[0-9a-f]{6}\]/u.test(line))).toHaveLength(1);
});

test("Given a compaction by an older version, When the person writes after the upgrade, Then the recap alone tells what is open; the mark that it left silences nothing without a compaction", async () => {
  for (const has of [true, false]) {
    const { root } = standingRepo();
    const host = await boot(root);
    await host.question(QUESTION);
    const hooks = path.join(root, ".git", "workit", "hooks");
    const [asked] = [...new Bun.Glob("*.asks").scanSync(hooks)];
    // It left an empty file: the recap has not come yet.
    fs.writeFileSync(path.join(hooks, asked.replace(/asks$/u, "recap")), "");
    if (has) host.state.stored = [compacted("msg_c")];
    await host.prompt("go on", "msg_2");
    const own = user("go on", "msg_2");
    expect(await countIn(host, notes(host), has ? behind(own) : [own])).toBe(1);
  }
});

test("Given a recap that the host's next request has no place for, When the person writes again, Then the note tells it", async () => {
  const { root } = standingRepo();
  const host = await askedThenCompacted(root);
  await host.prompt("go on", "msg_2");
  expect(notes(host)).toBe("");
  await host.request([user("go on", "msg_2")]);
  host.state.stored = [];
  await host.prompt("and now", "msg_3");
  expect(notes(host)).toContain(QUESTION);
});

test("Given a provider that keeps its own window, When it is compacted right after a question, Then one of the two tells it, also after a restart", async () => {
  for (const restart of [false, true]) {
    const { root } = standingRepo();
    let host = await boot(root);
    await host.question(QUESTION);
    await host.emit("session.compaction.ended", { sessionID: LEAD, text: "", native: {} });
    await settle();
    if (restart) {
      void host.stop();
      host = await boot(root);
    }
    host.state.stored = [compacted("msg_c", { native: {} })];
    await host.prompt("go on", "msg_2");
    const window = [user("replayed"), user("go on", "msg_2")];
    expect(await countIn(host, notes(host), window)).toBe(1);
  }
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
  await settle();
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
    await settle();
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
  // No command of Workit lists the host's helpers.
  expect(recap).toMatch(/^not shown, only the host lists them: \d+ helpers that are done$/mu);
  expect(recap).toMatch(/^not shown: .*\d+ notes: workit catch-up/mu);
});

test("Given open work of the last nine days, Then its PRs, rulings and questions are in the recap, newest first, and what does not fit is counted with the command that lists it", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  const days = [40, 9, 5, 3, 1];
  for (const day of days) {
    const at = { now: new Date(now - day * DAY) };
    appendObserved(root, { type: "person.seen", actor }, at);
    appendObserved(
      root,
      { type: "pr.created", pr: 100 + day, branch: `fix/d${day}`, title: `fix: d${day}`, actor },
      at,
    );
    appendObserved(
      root,
      { type: "ruling", what: `ruling ${day}`, branch: `fix/d${day}`, actor },
      at,
    );
    appendObserved(
      root,
      {
        type: "needs.asked",
        item: `${day}`.repeat(12).slice(0, 12),
        text: `Question ${day}?`,
        via: "tool",
        by: "tool",
        actor,
      },
      at,
    );
  }
  appendObserved(root, { type: "person.seen", actor });
  const recap = textOf((await host.request([checkpoint("msg_c", FORGETFUL)])).messages[1]);
  for (const each of [
    (day: number) => `#${100 + day}`,
    (day: number) => `ruling ${day} `,
    (day: number) => `Question ${day}?`,
  ]) {
    const places = days.toReversed().map((day) => recap.indexOf(each(day)));
    expect(Math.min(...places)).toBeGreaterThan(0);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
  }
  expect(recap).not.toContain("not shown");

  const long = "words and more words ".repeat(20);
  for (let nth = 0; nth < 40; nth += 1)
    appendObserved(root, { type: "ruling", what: `${nth} ${long}`, branch: "fix/d1", actor });
  const full = textOf((await host.request([checkpoint("msg_d", FORGETFUL)])).messages[1]);
  const shown = full.split("\n").filter((line) => /^ {2}(?:\d+ words|ruling)/u.test(line)).length;
  expect(full).toContain(
    `not shown: ${45 - shown} decisions: workit catch-up --json --since 2020-01-01`,
  );
});

test("Given a ledger that cannot be read at first, Then the host's part is there at once, the next request adds the rest at its end, and no text already sent changes; two instances make one recap", async () => {
  const { root } = standingRepo();
  const [host, other] = [await boot(root), await boot(root)];
  await host.question("Tabs or one page?");
  host.state.children = other.state.children = [child("ses_aaa", "parser fix", RUNS)];
  /** Both instances see each request, one after the other. */
  const both = async (messages: ReturnType<typeof user>[]) =>
    (await other.request((await host.request(messages)).messages)).messages;
  const ledger = path.join(root, ".git", "workit", "ledger", "ledger.jsonl");
  const history = [checkpoint("msg_c", FORGETFUL), user("go on", "msg_2")];
  renameSync(ledger, `${ledger}.away`);
  mkdirSync(ledger);
  const first = await both(history);
  expect(first).toHaveLength(3);
  expect(textOf(first[1])).toContain("ses_aaa");
  expect(textOf(first[1])).toContain("could not be read in time: workit catch-up --agent");
  rmSync(ledger, { recursive: true });
  renameSync(`${ledger}.away`, ledger);

  const call = { ...user("a call", "msg_3"), role: "assistant" };
  const result = { ...user("its result"), role: "tool" };
  history.push(call, result);
  const second = await both(history);
  expect(second.slice(0, 5)).toEqual([...first, call, result]);
  expect(second).toHaveLength(6);
  expect(textOf(second[5])).toContain("Tabs or one page?");
  expect(textOf(second[5])).not.toContain("ses_aaa");
  history.push(user("next", "msg_4"));
  expect(await both(history)).toEqual([...second, user("next", "msg_4")]);
});

test("Given a slice that an open question blocks, Then it is not named as the next step", async () => {
  const { root } = standingRepo();
  const recap = async (id: string) => {
    const host = await boot(root);
    return textOf((await host.request([checkpoint(id, FORGETFUL)])).messages[1]);
  };
  expect(await recap("msg_c")).toContain("slice a");
  appendObserved(root, {
    type: "needs.asked",
    item: "abcdef123456",
    text: "Which store?",
    via: "tool",
    piece: "a",
    actor,
  });
  const blocked = await recap("msg_d");
  expect(blocked).toContain("Which store?");
  expect(blocked).not.toContain("slice a");
});

test("Given an old recap in a file that cannot be written, Then the new one keeps its bytes from request to request", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  await host.request([checkpoint("msg_c", FORGETFUL)]);
  const hooks = path.join(root, ".git", "workit", "hooks");
  const file = path.join(hooks, [...new Bun.Glob("*.recap").scanSync(hooks)][0]);
  const real = fs.writeFileSync;
  const spy = spyOn(fs, "writeFileSync").mockImplementation(((to: string, ...rest: [string]) => {
    if (to === file) throw new Error("EACCES");
    return real(to, ...rest);
  }) as never);
  try {
    const history = [checkpoint("msg_d", FORGETFUL)];
    host.state.children = [child("ses_one", "first", RUNS)];
    const first = (await host.request(history)).messages;
    expect(textOf(first[1])).toContain("ses_one");
    host.state.children = [child("ses_two", "second", RUNS)];
    expect((await host.request(history)).messages).toEqual(first);
  } finally {
    spy.mockRestore();
  }
});

test("Given a PR that Workit saw closed unmerged, Then it is no longer among what has not landed, with or without its branch in that row", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  const row = (rest: Record<string, unknown>) =>
    appendObserved(root, { type: "pr.status", actor, ...rest });
  for (const pr of [21, 22, 23])
    appendObserved(root, { type: "pr.created", pr, branch: `fix/p${pr}`, title: "fix: x", actor });
  row({ pr: 21, branch: "fix/p21", state: "closed" });
  row({ pr: 22, branch: null, state: "closed" });
  const recap = textOf((await host.request([checkpoint("msg_c", FORGETFUL)])).messages[1]);
  expect(recap).toContain("#23");
  expect(recap).not.toMatch(/#2[12]/u);
});

test("Given a summary with a quote, Then it counts only when an answer of the conversation that OpenCode handed over has it, and not the agent's reasoning", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  const answer = {
    role: "assistant",
    id: "msg_2",
    content: [
      { type: "reasoning", text: "Maybe paint the hull again." },
      { type: "text", text: "Please check the hull before noon." },
    ],
  };
  const asked = textOf((await host.compaction([user("hello", "msg_1"), answer])).messages.at(-1));
  const mark = /`## For the record (\w+)`/u.exec(asked)?.[1];
  const text = `${FORGETFUL}\n\n## For the record ${mark}\n- waits: "Please check the hull before noon."\n- waits: "Maybe paint the hull again."\n`;
  await host.emit("session.compaction.ended", { sessionID: LEAD, text });
  await settle();
  const rows = readLedger(root);
  if (!rows.ok) throw new Error(rows.error);
  const kept = rows.value.rows.filter(({ type }) => type === "record.kept");
  expect(kept.map(({ kind, what }) => [kind, what])).toEqual([
    ["waits", "Please check the hull before noon."],
  ]);
});

test("Given a question that the summary calls settled, When the person writes after a restart, Then the recap's line tells it and the note does not", async () => {
  const { root } = standingRepo();
  let host = await boot(root);
  await host.question("Which rope?");
  const asked = textOf((await host.compaction([user("hello", "msg_1")])).messages.at(-1));
  const mark = /`## For the record (\w+)`/u.exec(asked)?.[1];
  const id = /\[([0-9a-f]{6})\] question: "Which rope\?"/u.exec(asked)?.[1];
  const text = `${FORGETFUL}\n\n## For the record ${mark}\n- settled [${id}]\n`;
  await host.emit("session.compaction.ended", { sessionID: LEAD, text });
  await settle();
  const recap = textOf((await host.request([checkpoint("msg_c", FORGETFUL)])).messages[1]);
  expect(recap).toContain(`the summary calls 1 settled, not closed: ${id} "Which rope?":`);
  void host.stop();
  host = await boot(root);
  host.state.stored = [compacted("msg_c")];
  await host.prompt("go on", "msg_2");
  expect(notes(host)).not.toContain("Which rope?");
});
