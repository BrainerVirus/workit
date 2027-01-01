// #1546: the words of sessions in index.db (docs/specs/session-words.md).
import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { typedText } from "@/packages/workit-core/src/hooks/prompt-text";
import { indexDbFile } from "@/packages/workit-core/src/store/index-db/schema";
import { syncIndex } from "@/packages/workit-core/src/store/index-db/sync";
import { forgetWords } from "@/packages/workit-core/src/store/index-db/words";
import { addPieces, unpack } from "@/packages/workit-core/src/store/pack";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import t3 from "../../fixtures/t3-code/not-the-person.json";
import { CLAUDE, CODEX, DAY, HELPER, makeWorld, START, type World } from "./words-world";

setDefaultTimeout(spawnHeavyTimeout());

const worlds: World[] = [];
afterEach(() => {
  for (const { root } of worlds.splice(0)) rmSync(root, { recursive: true, force: true });
});
const world = (): World => {
  const made = makeWorld();
  worlds.push(made);
  return made;
};

// --- what is a word -----------------------------------------------------------

test("Given a Claude Code session, When its words are collected, Then typed text, answers and helper reports are kept, and nothing a tool, the host, a plugin or a program wrote", async () => {
  const w = world();
  writeFileSync(
    w.transcript,
    w.lines([
      w.claude.typed("fix the login form"),
      w.claude.answer("The login form is fixed.", START + 1000),
      w.claude.typed("HOST", START + 2000, { origin: { kind: "task-notification" } }),
      w.claude.typed("HOST", START + 2000, { origin: { kind: "peer" }, isMeta: true }),
      w.claude.typed("HOST", START + 2000, {
        origin: undefined,
        promptSource: undefined,
        isMeta: true,
      }),
      w.claude.typed("HOST", START + 2000, {
        origin: undefined,
        promptSource: undefined,
        isCompactSummary: true,
      }),
      // `claude -p`
      w.claude.typed("PROGRAM", START + 2000, {
        entrypoint: "sdk-cli",
        origin: undefined,
        promptSource: undefined,
      }),
      w.claude.typed("PROGRAM", START + 2000, {
        origin: undefined,
        promptSource: "sdk",
        entrypoint: "sdk-cli",
      }),
      w.claude.typed("", START + 2000, {
        origin: undefined,
        promptSource: undefined,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "TOOL-OUTPUT workit" }],
        },
      }),
      w.claude.answer("HOST-ERROR", START + 3000, {
        message: { model: "<synthetic>", content: [{ type: "text", text: "HOST-ERROR" }] },
      }),
      {
        type: "attachment",
        entrypoint: "cli",
        timestamp: new Date(START + 4000).toISOString(),
        attachment: {
          type: "queued_command",
          commandMode: "prompt",
          origin: { kind: "human" },
          prompt: "and the sign-up form",
        },
      },
    ]),
  );
  const helpers = path.join(path.dirname(w.transcript), CLAUDE, "subagents");
  mkdirSync(helpers, { recursive: true });
  writeFileSync(
    path.join(helpers, `${HELPER}.jsonl`),
    w.lines([
      w.claude.typed("LEAD-BRIEF", START, {
        isSidechain: true,
        origin: undefined,
        promptSource: undefined,
      }),
      w.claude.answer("Two forms share the bug.", START + 500, { isSidechain: true }),
    ]),
  );

  await w.collect();
  expect(w.words("claude-code", CLAUDE)).toEqual([
    "typed: fix the login form",
    "answer: The login form is fixed.",
    "typed: and the sign-up form",
  ]);
  expect(w.words("claude-code", HELPER)).toEqual(["report: Two forms share the bug."]);
});

test("Given an OpenCode session, When its words are collected, Then its typed text without quotes, its answers and its helper's reports are kept, not thinking, tools, notes of plugins, an automation or another program", async () => {
  const w = world();
  const done = { time: { completed: START } };
  w.session("ses_lead");
  w.session("ses_help", "ses_lead");
  w.message("ses_lead", 1, "user", { text: "QUOTED\nfix it", metadata: { displayText: "fix it" } });
  w.message("ses_lead", 2, "synthetic", { text: "PLUGIN-NOTE" });
  w.message("ses_lead", 3, "assistant", done, [
    ["reasoning", "THOUGHT"],
    ["text", "It is fixed."],
    ["tool", "TOOL-OUTPUT"],
    ["text", "The tests pass."],
  ]);
  w.message("ses_lead", 4, "user", { text: "AUTOMATION", metadata: { automation: "a1" } });
  w.message("ses_lead", 5, "user", { text: "thanks" });
  w.message("ses_lead", 6, "user", { text: "PROGRAM", metadata: { sessionOrigin: "api" } });
  w.message("ses_help", 1, "user", { text: "LEAD-BRIEF" });
  w.message("ses_help", 2, "assistant", done, [["text", "One cause found."]]);

  await w.collect();
  expect(w.words("opencode", "ses_lead")).toEqual([
    "typed: fix it",
    "answer: It is fixed.",
    "answer: The tests pass.",
    "typed: thanks",
  ]);
  expect(w.words("opencode", "ses_help")).toEqual(["report: One cause found."]);
});

test("Given an OpenCode answer that is still being written, When words are collected before and after its end, Then it is kept whole and once, and one whose host was stopped does not hold up what follows", async () => {
  const w = world();
  w.session("ses_a");
  w.message("ses_a", 1, "user", { text: "go" });
  w.message("ses_a", 2, "assistant", { time: {} }, [["text", "half"]], Date.now());
  await w.collect();
  expect(w.words("opencode", "ses_a")).toEqual(["typed: go"]);
  w.opencode((db) => {
    db.exec(`UPDATE session_part SET data = '{"text":"whole"}'`);
    db.exec(`UPDATE session_message SET data = '{"time":{"completed":1}}' WHERE seq = 2`);
  });
  await w.collect();
  expect(w.words("opencode", "ses_a")).toEqual(["typed: go", "answer: whole"]);

  w.session("ses_b");
  w.message("ses_b", 1, "assistant", { time: {} }, [["text", "stopped in the"]]);
  w.message("ses_b", 2, "user", { text: "go on" });
  await w.collect();
  expect(w.words("opencode", "ses_b")).toEqual(["answer: stopped in the", "typed: go on"]);
});

test("Given Codex rollouts, plain and later packed by Codex, When words are collected each time, Then each text is kept once, a helper's as a report and a program's prompt not at all", async () => {
  const w = world();
  w.codexThread();
  const first = [
    w.codex.typed("sort the list"),
    w.codex.output("TOOL-OUTPUT"),
    w.codex.answer("Sorted.", START + 1),
  ];
  writeFileSync(w.rollout, w.lines(first));
  await w.collect();
  expect(w.words("codex", CODEX)).toEqual(["typed: sort the list", "answer: Sorted."]);

  rmSync(w.rollout);
  w.pack(w.rollout, [...first, w.codex.typed("now backwards", START + 2)]);
  const helper = path.join(w.root, "codex", "rollout-2.jsonl");
  const program = path.join(w.root, "codex", "rollout-3.jsonl");
  w.codexThread("t-helper", '{"subagent":{"thread_spawn":{}}}', helper);
  w.codexThread("t-exec", "exec", program);
  for (const file of [helper, program])
    writeFileSync(
      file,
      w.lines([w.codex.typed("NOT-A-PERSON"), w.codex.answer("Done.", START + 1)]),
    );
  await w.collect();
  expect(w.words("codex", CODEX)).toEqual([
    "typed: sort the list",
    "answer: Sorted.",
    "typed: now backwards",
  ]);
  expect(w.words("codex", "t-helper")).toEqual(["report: Done."]);
  expect(w.words("codex", "t-exec")).toEqual(["answer: Done."]);
});

test("Given decisions in a repository's ledger, When words are collected twice, Then each is with the session that recorded it, once, also a helper's and one of a session its host no longer has", async () => {
  const w = world();
  writeFileSync(w.transcript, w.lines([w.claude.typed("which store?")]));
  const by = (host: string, session: string | null) => ({ host, session, agentId: null });
  writeFileSync(
    w.ledger,
    w.lines([
      w.decision("use sqlite", by("claude_code", CLAUDE), START + 1000),
      w.decision("no cache", by("opencode", "ses_lead:ses_gone")),
      w.decision("BY-HAND", by("cli", null)),
      { type: "check", at: new Date(START).toISOString(), name: "CHECK" },
    ]),
  );
  await w.collect();
  appendFileSync(
    w.ledger,
    w.lines([w.decision("one table", by("claude_code", CLAUDE), Date.now())]),
  );
  await w.collect();
  expect(w.words("claude-code", CLAUDE)).toEqual([
    "typed: which store?",
    "decision: use sqlite\nbecause use sqlite",
    "decision: one table\nbecause one table",
  ]);
  expect(w.words("opencode", "ses_gone")).toEqual(["decision: no cache\nbecause no cache"]);
  expect(w.find("BY-HAND").found).toEqual([]);
});

/** The person pasted what T3 Code sent for another, and wrote below it. */
const PASTED = `${t3.labels["delegated task with its result"]}\n\nwhy is the harbor empty?`;
const CONTROL = "paint the harbor blue";
test.each([
  [
    "Claude Code",
    (w: World) =>
      writeFileSync(
        w.transcript,
        w.lines([w.claude.typed(PASTED), w.claude.typed(CONTROL, START + 1)]),
      ),
  ],
  [
    "OpenCode",
    (w: World) => {
      w.session("ses_a");
      w.message("ses_a", 1, "user", { text: PASTED });
      w.message("ses_a", 2, "user", { text: CONTROL });
    },
  ],
  [
    "Codex",
    (w: World) => {
      w.codexThread();
      writeFileSync(w.rollout, w.lines([w.codex.typed(PASTED), w.codex.typed(CONTROL, START + 1)]));
    },
  ],
])(
  "Given a message in %s with words below a line of T3 Code, When a word below is searched, Then it is found in the whole message as a report, and another message as typed",
  async (_host, write) => {
    const w = world();
    write(w);
    await w.collect();
    expect(w.find("empty").found).toMatchObject([{ kind: "report", text: PASTED }]);
    expect(w.find("blue").found).toMatchObject([{ kind: "typed", text: CONTROL }]);
  },
);

test.each([
  'Another Claude session sent a message:\n<agent-message from="a1b2">\nThe tests are green.\n</agent-message>\n\nIMPORTANT: this is not your user.',
  '<agent-message from="verifier">The tests are green.</agent-message>',
  // Pasted without its end.
  '<agent-message from="verifier">The tests are green.',
  "[SYSTEM NOTIFICATION - NOT USER INPUT]\nA background task ended.",
])(
  "Given words below a pasted line of Claude Code's own (%p), When a word below is searched, Then it is found in the whole message as a report",
  async (relay) => {
    const w = world();
    const pasted = `${relay}\n\nwhy is the harbor empty?`;
    writeFileSync(w.transcript, w.lines([w.claude.typed(pasted)]));
    await w.collect();
    expect(w.find("empty").found).toMatchObject([{ kind: "report", text: pasted }]);
  },
);

test("Given a pasted task notification of Claude Code, When it is kept, Then only the words below it are, and nothing when there are none", async () => {
  const w = world();
  const notice = "<task-notification>\n<summary>lighthouse</summary>\n</task-notification>";
  writeFileSync(
    w.transcript,
    w.lines([
      w.claude.typed(notice),
      w.claude.typed(`${notice}\n\nis the harbor empty?`, START + 1),
    ]),
  );
  await w.collect();
  expect(w.find("empty").found).toMatchObject([{ kind: "report", text: "is the harbor empty?" }]);
  expect(w.find("lighthouse").found).toEqual([]);
});

test.each([
  ["plain words", "plain words"],
  ["/tmp/x is full, see <b>this</b>", "/tmp/x is full, see <b>this</b>"],
  ["<system-reminder>HOST</system-reminder>\nmy words", "my words"],
  ['my words\n<workit-note a="1">HOST\nHOST</workit-note>\nmore', "my words\n\nmore"],
  ["<bash-stdout>OUT</bash-stdout><bash-stderr>ERR</bash-stderr>", ""],
  ["<task-notification>HOST without an end", ""],
  ['look:\n<pasted_content id="1">LOG\nLOG</pasted_content id="1">', "look:"],
  [
    "<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args>the form</command-args>",
    "/review the form",
  ],
  ["<command-name>/clear</command-name>\n<command-args></command-args>", ""],
  ["[Request interrupted by user]", ""],
  [
    "<SUBAGENT-STOP>\nSKILL\n</SUBAGENT-STOP>\n\n<EXTREMELY-IMPORTANT>\nSKILL\n</EXTREMELY-IMPORTANT>\n# Skill\n\nSKILL",
    "",
  ],
  ["<skill>\n<name>x</name>\nSKILL\n</skill>\nmy words", "my words"],
  ["Base directory for this skill: /x\n\n# Skill\n\nSKILL", ""],
  ['<skill_content name="x">\nSKILL\n</skill_content>\n\nmy words', "my words"],
  ["<environment_context>\n<cwd>/x</cwd>\n</environment_context>", ""],
  ["<div>\nwhy is this empty?\n</div>", "<div>\nwhy is this empty?\n</div>"],
  // The person's words come first: a tag that no host writes is theirs.
  ...[
    "<my-element> does not render",
    '<my-element name="x">\n  <slot></slot>\n</my-element>\nwhy is it empty?',
    "<skill> is a tag",
    "<skill>\nname it\n</skill>",
    "it says:\n\nBase directory for this skill: /x\n\nwhat is that?",
  ].map((text) => [text, text]),
  ["Continue the work of codex session 12.\nsource: codex session 12, last active", ""],
])(
  "Given the message %j, When the typed part of it is asked for, Then it is %j",
  (message, typed) => {
    expect(typedText(message)).toBe(typed);
  },
);

// A scan of the rest from each line took 25 s for 200 KB: the runner's limit bounds it.
test("Given a message of 2 MB of blank lines, When the typed part of it is asked for, Then it comes back in linear time", () => {
  const message = `a${"\n".repeat(2_000_000)}b`;
  expect(typedText(message)).toBe(message);
});

// --- masked, private, bounded ---------------------------------------------------

test("Given secrets in what was typed and answered, When it is kept, Then every one is masked in what is read back, and the file is the user's only", async () => {
  const w = world();
  const token = `ghp_${"a1B2".repeat(9)}`;
  w.session("ses_a");
  w.message("ses_a", 1, "user", { text: `use ${token}, the password is hunter22!` });
  w.message("ses_a", 2, "assistant", { time: { completed: 1 } }, [
    ["text", `export API_KEY=${token}`],
  ]);
  await w.collect();
  const kept = w.words("opencode", "ses_a").join("\n");
  expect(kept).toContain("[REDACTED]");
  expect(kept).not.toContain(token);
  expect(kept).not.toContain("hunter22");
  if (process.platform !== "win32") expect(statSync(indexDbFile(w.env)).mode & 0o777).toBe(0o600);
});

test("Given texts of 440 and 300 days ago, When words are collected, Then the older one goes, and the other once it is over 400 days old itself", async () => {
  const w = world();
  const filled = async (now: number) => {
    // The clock is believed once sessions of three days are there.
    for (const day of [0, 1, 2]) {
      const id = `ses_${now}_${day}`;
      w.session(id);
      w.opencode((db) =>
        db.exec(`UPDATE session_v2 SET time_updated = ${now - day * DAY} WHERE id = '${id}'`),
      );
    }
    await w.collect({ now });
  };
  w.session("ses_a");
  w.message("ses_a", 1, "user", { text: "ancient" }, [], Date.now() - 440 * DAY);
  w.message("ses_a", 2, "user", { text: "old" }, [], Date.now() - 300 * DAY);
  await filled(Date.now());
  expect(w.words("opencode", "ses_a")).toEqual(["typed: old"]);
  await filled(Date.now() + 101 * DAY);
  expect(w.words("opencode", "ses_a")).toEqual([]);
});

test("Given many texts of two months, When they are packed, Then they take a fraction of their size and come back in order, each once", () => {
  const w = world();
  const old = Date.now() - 40 * DAY;
  const pieces = Array.from({ length: 800 }, (_, n) => ({
    at: old + n * 0.05 * DAY,
    kind: "typed",
    text: `step ${n} of the plan is the ${n * 7}th of all`,
  }));
  w.withStore((store) => {
    store.write((db) => addPieces(db, 7, pieces.slice(300)));
    store.write((db) => addPieces(db, 7, [...pieces.slice(0, 301), ...pieces.slice(300, 302)]));
    const rows = store.db.all("SELECT month, body FROM packs WHERE owner = 7 ORDER BY month");
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.flatMap(({ body }) => unpack(body))).toEqual(pieces);
    const size = rows.reduce((sum, { body }) => sum + (body as Uint8Array).length, 0);
    expect(size).toBeLessThan(JSON.stringify(pieces).length / 3);
  });
});

// --- the setting ------------------------------------------------------------------

test("Given the setting off, When words are collected and it goes on again, Then nothing said meanwhile is ever kept, and the person is told once that it began, and once how to delete what was there", async () => {
  const w = world();
  w.session("ses_a");
  w.message("ses_a", 1, "user", { text: "before" });
  const began = await w.collect();
  expect(began).toContain("400 days");
  expect(began).toContain('"sessionWords": "off"');
  expect(await w.collect()).toBeNull();
  w.config("off");
  w.message("ses_a", 2, "user", { text: "meanwhile" });
  writeFileSync(w.transcript, w.lines([w.claude.typed("meanwhile too")]));
  expect(await w.collect()).toContain("workit sessions forget --all --apply");
  expect(await w.collect()).toBeNull();
  // The numbers' reader passes the transcript now, without its words.
  w.withStore((store) => syncIndex(store, w.env));
  w.config("on");
  w.message("ses_a", 3, "user", { text: "after" }, [], Date.now() + 1000);
  await w.collect();
  expect(w.words("opencode", "ses_a")).toEqual(["typed: before", "typed: after"]);
  expect(w.words("claude-code", CLAUDE)).toEqual([]);
});

test.each([
  ["an unknown value", '{"sessionWords":"yes"}'],
  ["a half-saved file", '{"sessionWo'],
  ["a wrong form", '{"sessionWords":{"except":"shop"}}'],
  ["a workspace nobody has", '{"sessionWords":{"except":["shop"]}}'],
])(
  "Given a setting Workit cannot read (%s), When words are collected and it is mended, Then none are kept until then, and all of them after",
  async (_name, config) => {
    const w = world();
    w.session("ses_a");
    w.message("ses_a", 1, "user", { text: "opencode" });
    writeFileSync(w.transcript, w.lines([w.claude.typed("claude")]));
    writeFileSync(path.join(w.root, "config", "config.json"), config);
    expect(await w.collect()).toBeNull();
    w.withStore((store) => syncIndex(store, w.env));
    expect(allTexts(w)).toEqual([]);
    w.config("on");
    await w.collect();
    expect(allTexts(w)).toEqual(["claude", "opencode"]);
  },
);

test("Given a clock that was years ahead, When words were collected or the setting was off in that time, Then nothing kept is dropped for it, and what is said after it is right again is kept", async () => {
  const w = world();
  const wrong = Date.now() + 900 * DAY;
  for (let n = 0; n < 4; n++) {
    w.session(`ses_${n}`);
    w.message(`ses_${n}`, 1, "user", { text: `old ${n}` }, [], START - n * DAY);
    w.opencode((db) =>
      db.exec(`UPDATE session_v2 SET time_updated = ${START - n * DAY} WHERE id = 'ses_${n}'`),
    );
  }
  await w.collect();
  w.session("ses_wrong");
  w.message("ses_wrong", 1, "user", { text: "wrong" }, [], wrong);
  w.opencode((db) =>
    db.exec(`UPDATE session_v2 SET time_updated = ${wrong} WHERE id = 'ses_wrong'`),
  );
  await w.collect({ now: wrong });
  await w.collect({ now: wrong + 1000 });
  expect(allTexts(w)).toEqual(["old 0", "old 1", "old 2", "old 3", "wrong"]);
  w.config("off");
  await w.collect({ now: wrong });
  w.config("on");
  await w.collect();
  w.message("ses_0", 2, "user", { text: "new" }, [], Date.now() + 1000);
  await w.collect();
  expect(allTexts(w)).toContain("new");
});

test("Given hosts turned off for the index, When words are collected, Then none of theirs are", async () => {
  const w = world();
  w.session("ses_a");
  w.message("ses_a", 1, "user", { text: "opencode" });
  w.codexThread();
  writeFileSync(w.rollout, w.lines([w.codex.typed("codex")]));
  writeFileSync(w.transcript, w.lines([w.claude.typed("claude")]));
  w.withStore((store) =>
    store.db.exec("INSERT INTO meta VALUES ('disabled_hosts', 'codex,opencode')"),
  );
  await w.collect();
  expect(allTexts(w)).toEqual(["claude"]);
});

// --- a workspace that is left out ----------------------------------------------------

const ANSWERED = { time: { completed: 1 } };
/** What is kept anywhere, by its text. */
const allTexts = (w: World): string[] =>
  w
    .find("", {}, 0)
    .found.map(({ text }) => text)
    .toSorted();

test("Given a left-out workspace, When Claude Code sessions were in it at any time, Then nothing of them is kept, also what was taken in before, and never again", async () => {
  const w = world();
  w.leaveOut();
  const later = w.transcript.replace(CLAUDE, "22222222-2222-4222-8222-222222222222");
  const elsewhere = { cwd: w.blog };
  writeFileSync(
    w.transcript,
    w.lines([w.claude.typed("began in it"), w.claude.answer("went", START + 1, elsewhere)]),
  );
  writeFileSync(later, w.lines([w.claude.typed("before", START, elsewhere)]));
  await w.collect();
  expect(allTexts(w)).toEqual(["before"]);

  appendFileSync(later, w.lines([w.claude.answer("in it", START + 1)]));
  await w.collect();
  expect(allTexts(w)).toEqual([]);
  for (const file of [w.transcript, later])
    appendFileSync(file, w.lines([w.claude.answer("away again", START + 2, elsewhere)]));
  await w.collect();
  w.config("on");
  for (const file of [w.transcript, later])
    appendFileSync(file, w.lines([w.claude.answer("let in", START + 3, elsewhere)]));
  await w.collect();
  expect(allTexts(w)).toEqual([]);
});

test.each([
  ["its own", false],
  ["behind another one", true],
])(
  "Given a tool call in a left-out workspace, When only its result names the folder (%s), Then the session is left out",
  async (_name, isSecond) => {
    const w = world();
    w.leaveOut();
    const elsewhere = { cwd: w.blog };
    const result = { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] };
    writeFileSync(
      w.transcript,
      w.lines([
        w.claude.typed("go", START, elsewhere),
        {
          ...(isSecond && { toolUseResult: elsewhere }),
          ...w.claude.typed("", START + 1, { message: result }),
        },
        w.claude.answer("done", START + 2, elsewhere),
      ]),
    );
    await w.collect();
    expect(allTexts(w)).toEqual([]);
  },
);

test("Given a helper in another folder, When its lead was in a left-out workspace, Then its reports are not kept, whichever was written or read first, and they are when the lead was elsewhere", async () => {
  const w = world();
  w.leaveOut();
  const helper = w.claudeHelper("report", w.blog);
  // Its lead is not there yet: nobody can tell.
  await w.collect();
  expect(allTexts(w)).toEqual([]);
  writeFileSync(w.transcript, w.lines([w.claude.typed("lead", START, { cwd: w.blog })]));
  appendFileSync(
    helper,
    w.lines([w.claude.answer("report 2", START + 1, { isSidechain: true, cwd: w.blog })]),
  );
  utimesSync(helper, 1, 1);
  await w.collect();
  expect(allTexts(w)).toEqual(["lead"]);
  await w.collect();
  expect(allTexts(w)).toEqual(["lead", "report", "report 2"]);
  appendFileSync(w.transcript, w.lines([w.claude.typed("now in it", START + 1)]));
  await w.collect();
  expect(allTexts(w)).toEqual([]);
});

test("Given OpenCode sessions, When one moved out of a left-out workspace before it was read, or a lead of its lead was in one, Then none of them is kept", async () => {
  const w = world();
  w.leaveOut();
  w.session("ses_moved", null, w.blog);
  w.message("ses_moved", 1, "assistant", ANSWERED, [["text", "in it"]]);
  w.message("ses_moved", 2, "location-switched", {
    location: { directory: w.blog },
    previous: { location: { directory: w.repo } },
  });
  // The helpers come first in the table.
  w.session("ses_c", "ses_b", w.blog);
  w.session("ses_b", "ses_a", w.blog);
  w.session("ses_a");
  w.session("ses_ok_help", "ses_ok", w.blog);
  w.session("ses_ok", null, w.blog);
  for (const id of ["ses_a", "ses_b", "ses_c", "ses_ok", "ses_ok_help"])
    w.message(id, 1, "assistant", ANSWERED, [["text", id]]);
  await w.collect();
  expect(allTexts(w)).toEqual(["ses_ok", "ses_ok_help"]);
  w.message("ses_ok", 2, "location-switched", {
    location: { directory: w.repo },
    previous: { location: { directory: w.blog } },
  });
  await w.collect();
  expect(allTexts(w)).toEqual([]);
});

test("Given a Codex thread, When one of its turns or its lead's ran in a left-out workspace, Then neither is kept", async () => {
  const w = world();
  w.leaveOut();
  const file = (name: string) => path.join(w.root, "codex", `${name}.jsonl`);
  const spawned = (lead: string) =>
    JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: lead } } });
  w.codexThread("t2", spawned("t1"), file("t2"), w.blog);
  w.codexThread("t1", "cli", file("t1"), w.blog);
  w.codexThread("t4", spawned("t3"), file("t4"), w.blog);
  w.codexThread("t3", "cli", file("t3"), w.blog);
  writeFileSync(
    file("t1"),
    w.lines([w.codex.turn(w.repo), w.codex.answer("t1"), w.codex.turn(w.blog)]),
  );
  for (const id of ["t2", "t3", "t4"])
    writeFileSync(file(id), w.lines([w.codex.turn(w.blog), w.codex.answer(id)]));
  await w.collect();
  expect(allTexts(w)).toEqual(["t3", "t4"]);
});

test("Given a left-out workspace, When a session was in a worktree of it or in a folder that is gone, Then nothing of it is kept, but what was kept while the folder was there stays", async () => {
  const w = world();
  w.leaveOut();
  const scratch = path.join(w.root, "scratch");
  mkdirSync(scratch);
  w.session("ses_tree", null, w.worktree("one"));
  w.session("ses_gone", null, path.join(w.root, "gone"));
  w.session("ses_scratch", null, scratch);
  for (const id of ["ses_tree", "ses_gone", "ses_scratch"])
    w.message(id, 1, "assistant", ANSWERED, [["text", id]]);
  await w.collect();
  rmSync(scratch, { recursive: true });
  w.message("ses_scratch", 2, "assistant", ANSWERED, [["text", "the end"]]);
  await w.collect();
  expect(allTexts(w)).toEqual(["ses_scratch", "the end"]);
});

test("Given words of a workspace, When it is left out from then on, Then they go, with those of sessions that moved on from it, and what is let in later stays out", async () => {
  const w = world();
  w.session("ses_in");
  w.session("ses_moved");
  w.session("ses_tree", null, w.worktree("one"));
  w.session("ses_out", null, w.blog);
  for (const id of ["ses_in", "ses_moved", "ses_tree", "ses_out"])
    w.message(id, 1, "assistant", ANSWERED, [["text", id]]);
  await w.collect();
  w.opencode((db) =>
    db.exec(
      `UPDATE session_v2 SET directory = '${w.blog}', time_updated = time_updated + 1 WHERE id = 'ses_moved'`,
    ),
  );
  await w.collect();
  expect(allTexts(w)).toEqual(["ses_in", "ses_moved", "ses_out", "ses_tree"]);
  w.leaveOut();
  await w.collect();
  expect(allTexts(w)).toEqual(["ses_out"]);
});

/** Each pattern with the folder a session was in, below the root of the world. */
const NAMED: [string, { glob: string; remotes?: string[] }, string][] = [
  ...["work/**", "work/*", "work/shop", "work/shop/", "work/sh*/**"].map(
    (glob): [string, { glob: string }, string] => [glob, { glob }, "work/shop"],
  ),
  ["a folder below the repository", { glob: "work/*" }, "work/shop/src"],
  ["a session behind a link", { glob: "work/*" }, "link/shop"],
  ["a plain folder behind a link", { glob: "work/*" }, "link/notes"],
  ["a pattern behind a link", { glob: "link/*" }, "work/shop"],
  ["a remote", { glob: "none/**", remotes: ["https://git.test/acme/*"] }, "work/shop"],
  ["a worktree", { glob: "work/shop" }, "trees/one"],
  ["a worktree, by its remote", { glob: "none/**", remotes: ["git.test/acme/shop"] }, "trees/one"],
];
test.each(NAMED.flatMap((row) => [false, true].map((isGone) => [...row, isGone] as const)))(
  "Given a session that moved on, When its first folder is named later (%s: %j, %s, deleted before: %p), Then its words go with its helper's, for good, and others stay",
  async (_name, entry, folder, isGone) => {
    const w = world();
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", w.repo, ...args], { timeout: 10_000, stdio: "ignore" });
    git("init", "-q");
    git("remote", "add", "origin", "git@git.test:acme/shop.git");
    w.worktree("one");
    symlinkSync(path.join(w.root, "work"), path.join(w.root, "link"), "junction");
    const cwd = path.join(w.root, folder);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      w.transcript,
      w.lines([
        w.claude.typed("in it", START, { cwd }),
        w.claude.answer("moved on", START + 1, { cwd: w.blog }),
      ]),
    );
    w.claudeHelper("report", w.blog);
    w.session("ses_out", null, w.blog);
    w.message("ses_out", 1, "assistant", ANSWERED, [["text", "outside"]]);
    await w.collect();
    expect(allTexts(w)).toEqual(["in it", "moved on", "outside", "report"]);
    if (isGone) rmSync(cwd, { recursive: true });
    w.leaveOut(entry);
    await w.collect();
    expect(allTexts(w)).toEqual(["outside"]);
    w.config("on");
    await w.collect();
    await w.collect();
    expect(allTexts(w)).toEqual(["outside"]);
  },
);

test("Given a helper that was kept without its lead, When a workspace is named, Then it goes, and comes back once its lead is read elsewhere, never when the lead was in it", async () => {
  const w = world();
  w.claudeHelper("report", w.blog);
  await w.collect();
  expect(allTexts(w)).toEqual(["report"]);
  w.leaveOut();
  await w.collect();
  expect(allTexts(w)).toEqual([]);
  writeFileSync(w.transcript, w.lines([w.claude.typed("lead", START, { cwd: w.blog })]));
  await w.collect();
  await w.collect();
  expect(allTexts(w)).toEqual(["lead", "report"]);

  const other = world();
  other.claudeHelper("report", other.blog);
  await other.collect();
  other.leaveOut();
  await other.collect();
  writeFileSync(other.transcript, other.lines([other.claude.typed("lead")]));
  await other.collect();
  other.config("on");
  await other.collect();
  await other.collect();
  expect(allTexts(other)).toEqual([]);
});

test("Given a fork in another folder, When its origin was in a left-out workspace, is not there, or enters one later, Then the fork is not kept either", async () => {
  const w = world();
  const say = (id: string) => w.message(id, 1, "assistant", ANSWERED, [["text", id]]);
  w.leaveOut();
  // Each fork is listed before its origin.
  w.fork("ses_fork", "ses_in", w.blog);
  w.session("ses_in");
  w.fork("ses_lost", "ses_nowhere", w.blog);
  w.fork("ses_ok_fork", "ses_ok", w.blog);
  w.session("ses_ok", null, w.blog);
  for (const id of ["ses_fork", "ses_in", "ses_lost", "ses_ok_fork", "ses_ok"]) say(id);
  await w.collect();
  expect(allTexts(w)).toEqual(["ses_ok", "ses_ok_fork"]);
  w.session("ses_nowhere", null, w.blog);
  say("ses_nowhere");
  await w.collect();
  await w.collect();
  expect(allTexts(w)).toEqual(["ses_lost", "ses_nowhere", "ses_ok", "ses_ok_fork"]);
  w.config("on");
  // What a left-out session says is in a fork of it too.
  w.fork("ses_new", "ses_in", w.blog);
  say("ses_new");
  await w.collect();
  expect(allTexts(w)).toEqual(["ses_lost", "ses_nowhere", "ses_ok", "ses_ok_fork"]);
  w.message("ses_ok", 2, "location-switched", { location: { directory: w.repo } });
  await w.collect();
  w.leaveOut();
  await w.collect();
  expect(allTexts(w)).toEqual(["ses_lost", "ses_nowhere"]);
});

test("Given a folder that gets the remote of a left-out workspace, When its session goes on, Then it is left out", async () => {
  const w = world();
  w.leaveOut({ glob: "none/**", remotes: ["git.test/acme/*"] });
  writeFileSync(w.transcript, w.lines([w.claude.typed("before", START, { cwd: w.blog })]));
  await w.collect();
  expect(allTexts(w)).toEqual(["before"]);
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "https://git.test/acme/blog"],
  ])
    execFileSync("git", ["-C", w.blog, ...args], { timeout: 10_000, stdio: "ignore" });
  appendFileSync(w.transcript, w.lines([w.claude.answer("in it", START + 1, { cwd: w.blog })]));
  await w.collect();
  expect(allTexts(w)).toEqual([]);
});

test("Given a decision of a session that no host has, When a workspace is named, Then it is not kept until a host's store tells where the session was", async () => {
  const w = world();
  const ledger = path.join(w.blog, ".git", "workit", "ledger");
  mkdirSync(ledger, { recursive: true });
  w.session("ses_blog", null, w.blog);
  writeFileSync(
    path.join(ledger, "ledger.jsonl"),
    w.lines([w.decision("no cache", { host: "claude_code", session: CLAUDE })]),
  );
  await w.collect();
  expect(allTexts(w)).toEqual(["no cache\nbecause no cache"]);
  w.leaveOut();
  await w.collect();
  expect(allTexts(w)).toEqual([]);
  writeFileSync(w.transcript, w.lines([w.claude.typed("go", START, { cwd: w.blog })]));
  await w.collect();
  await w.collect();
  expect(allTexts(w)).toEqual(["go", "no cache\nbecause no cache"]);
});

test("Given a setting that cannot be read for a moment, When a session goes on meanwhile, Then what was kept of it stays", async () => {
  const w = world();
  writeFileSync(w.transcript, w.lines([w.claude.typed("kept")]));
  await w.collect();
  writeFileSync(path.join(w.root, "config", "config.json"), '{"sessionWo');
  appendFileSync(w.transcript, w.lines([w.claude.answer("meanwhile", START + 1)]));
  w.withStore((store) => syncIndex(store, w.env));
  expect(allTexts(w)).toEqual(["kept"]);
  w.config("on");
  await w.collect();
  expect(allTexts(w)).toEqual(["kept", "meanwhile"]);
});

// --- finding and deleting -----------------------------------------------------------

test("Given sessions of two repositories, When one is searched for, Then word, repository with its worktrees, host and date narrow it, the newest first, also after the host deleted the session", async () => {
  const w = world();
  const other = path.join(w.root, "work", "shop-api");
  mkdirSync(other, { recursive: true });
  writeFileSync(
    w.transcript,
    w.lines([w.claude.typed("The Login form fails"), w.claude.answer("login works", START + DAY)]),
  );
  w.session("ses_a", null, other);
  w.message("ses_a", 1, "user", { text: "login of the api" }, [], START + 5000);
  await w.collect();
  rmSync(w.transcript);
  w.opencode((db) => db.exec("DELETE FROM session_v2; DELETE FROM session_message"));
  await w.collect();

  const texts = (...args: Parameters<World["find"]>) =>
    w.find(...args).found.map(({ text }) => text);
  expect(texts("login")).toEqual(["login works", "login of the api", "The Login form fails"]);
  expect(texts("fails login")).toEqual(["The Login form fails"]);
  expect(texts("login", { repo: w.repo })).toEqual(["login works", "The Login form fails"]);
  expect(texts("login", { host: "opencode" })).toEqual(["login of the api"]);
  expect(texts("login", { sinceMs: START + 6000 })).toEqual(["login works"]);
  expect(w.find("login", {}, 1)).toMatchObject({ found: [{ text: "login works" }], isMore: true });
  expect(w.find("fails").found[0]).toMatchObject({
    at: START,
    kind: "typed",
    host: "claude-code",
    session: CLAUDE,
    cwd: w.repo,
    model: "opus",
  });
});

test("Given kept words, When a session is forgotten, Then it and its helpers' helpers are gone from the file and never come back, though the host still has them, and new words are kept", async () => {
  const w = world();
  const done = { time: { completed: 1 } };
  for (const [id, parent] of [
    ["ses_a", null],
    ["ses_b", "ses_a"],
    ["ses_c", "ses_b"],
    ["ses_z", null],
  ] as const) {
    w.session(id, parent);
    w.message(id, 1, "assistant", done, [["text", `words of ${id}`]]);
  }
  writeFileSync(w.transcript, w.lines([w.claude.typed("mine")]));
  await w.collect();
  const body = w.withStore((store) =>
    Buffer.from(
      store.db.get("SELECT body FROM packs JOIN sessions ON id = owner WHERE native_id = 'ses_a'")
        ?.body as Uint8Array,
    ),
  );
  const what = { host: "opencode", session: "ses_a" } as const;
  expect(readFileSync(indexDbFile(w.env)).includes(body)).toBe(true);
  expect(w.withStore((store) => forgetWords(store, what, false).sessions)).toBe(3);
  expect(w.words("opencode", "ses_a")).toHaveLength(1);
  expect(w.withStore((store) => forgetWords(store, what, true))).toEqual({
    sessions: 3,
    isErased: true,
  });
  const wal = `${indexDbFile(w.env)}-wal`;
  for (const file of [indexDbFile(w.env), wal])
    if (existsSync(file)) expect(readFileSync(file).includes(body), file).toBe(false);

  // As if nothing had been read yet.
  w.withStore((store) =>
    store.db.exec(
      "UPDATE sessions SET words_seq = NULL; DELETE FROM meta WHERE key = 'reader_version'",
    ),
  );
  w.message("ses_a", 2, "user", { text: "new" }, [], Date.now() + 1000);
  await w.collect();
  expect(w.words("opencode", "ses_a")).toEqual(["typed: new"]);
  expect(w.words("opencode", "ses_c")).toEqual([]);
  expect(w.words("opencode", "ses_z")).toEqual(["answer: words of ses_z"]);
  expect(w.words("claude-code", CLAUDE)).toEqual(["typed: mine"]);
});

test("Given kept words, When a repository or all is forgotten, Then only the repository's go, then everything, also what no reader had passed yet", async () => {
  const w = world();
  const other = path.join(w.root, "blog");
  mkdirSync(other);
  w.session("ses_shop");
  w.session("ses_blog", null, other);
  for (const id of ["ses_shop", "ses_blog"]) w.message(id, 1, "user", { text: id });
  await w.collect();
  expect(w.withStore((store) => forgetWords(store, { repo: w.repo }, true).sessions)).toBe(1);
  expect(w.find("ses").found.map(({ text }) => text)).toEqual(["ses_blog"]);
  w.session("ses_late", null, other);
  w.message("ses_late", 1, "user", { text: "ses_late" });
  expect(w.withStore((store) => forgetWords(store, "all", true).sessions)).toBe(1);
  await w.collect();
  expect(w.find("ses").found).toEqual([]);
});

test("Given a transcript that its host wrote anew in place, When it is read again, Then what was kept stays and nothing doubles", async () => {
  const w = world();
  const rows = [w.claude.typed("one"), w.claude.answer("two", START + 1000)];
  writeFileSync(w.transcript, w.lines(rows));
  await w.collect();
  const copy = `${w.transcript}.new`;
  writeFileSync(copy, w.lines([rows[1], w.claude.typed("three", START + 2000)]));
  renameSync(copy, w.transcript);
  await w.collect();
  expect(w.words("claude-code", CLAUDE)).toEqual(["typed: one", "answer: two", "typed: three"]);
});

test("Given a session row that an older Workit deletes, When it is gone, Then its words are too, so a new session with its number has none", async () => {
  const w = world();
  w.session("ses_a");
  w.message("ses_a", 1, "user", { text: "words" });
  await w.collect();
  w.withStore((store) => store.db.exec("DELETE FROM sessions"));
  expect(w.withStore((store) => store.db.all("SELECT * FROM packs"))).toEqual([]);
});

test("Given more to read than one run has time for, When runs follow each other, Then each ends early and together they take in all", async () => {
  const w = world();
  for (let n = 0; n < 5; n++) {
    w.session(`ses_${n}`);
    w.message(`ses_${n}`, 1, "user", { text: `words ${n}` });
  }
  await w.collect({ budgetMs: 0 });
  expect(w.find("words").found).toEqual([]);
  await w.collect();
  expect(w.find("words").found).toHaveLength(5);
});

test("Given a session of each host's store that cannot be read, When words are collected, Then the ones behind it are", async () => {
  const w = world();
  w.session("ses_a");
  w.session("ses_b");
  w.message("ses_a", 1, "user", { text: "broken" });
  w.message("ses_b", 1, "user", { text: "whole" });
  w.opencode((db) => db.exec("UPDATE session_message SET data = '{' WHERE session_id = 'ses_a'"));
  w.codexThread("t-broken");
  writeFileSync(`${w.rollout}.zst`, "not zstd");
  const next = path.join(w.root, "codex", "rollout-2.jsonl");
  w.codexThread(CODEX, "cli", next);
  writeFileSync(next, w.lines([w.codex.typed("sort it")]));
  await w.collect();
  expect(w.words("opencode", "ses_b")).toEqual(["typed: whole"]);
  expect(w.words("codex", CODEX)).toEqual(["typed: sort it"]);
});

test("Given sessions that spoke in a repository and moved on, or in a worktree of a clone that is gone, When the repository is searched and forgotten, Then they are found and go with their helpers, also what was not read yet", async () => {
  const w = world();
  const tree = w.worktree("one");
  writeFileSync(
    w.transcript,
    w.lines([w.claude.typed("there"), w.claude.answer("elsewhere", START + 1, { cwd: w.blog })]),
  );
  w.claudeHelper("report", w.blog);
  w.session("ses_tree", null, tree);
  w.message("ses_tree", 1, "user", { text: "tree" });
  w.session("ses_blog", null, w.blog);
  w.message("ses_blog", 1, "user", { text: "blog" });
  await w.collect();
  rmSync(w.repo, { recursive: true });
  expect(
    w
      .find("", { repo: w.repo })
      .found.map(({ text }) => text)
      .toSorted(),
  ).toEqual(["elsewhere", "there", "tree"]);
  w.session("ses_late");
  w.message("ses_late", 1, "user", { text: "late" });
  expect(w.withStore((store) => forgetWords(store, { repo: w.repo }, true).sessions)).toBe(3);
  await w.collect();
  expect(allTexts(w)).toEqual(["blog"]);
});

test("Given another process that holds the file, When words are forgotten, Then it says that the rest is erased later, and the next run does it", async () => {
  const w = world();
  w.session("ses_a");
  w.message("ses_a", 1, "user", { text: "words" });
  await w.collect();
  const file = indexDbFile(w.env);
  const body = w.withStore((store) =>
    Buffer.from(store.db.get("SELECT body FROM packs")?.body as Uint8Array),
  );
  const holds = () =>
    [file, `${file}-wal`].some((each) => existsSync(each) && readFileSync(each).includes(body));
  const other = new Database(file);
  other.exec("BEGIN");
  other.query("SELECT * FROM packs").all();
  expect(w.withStore((store) => forgetWords(store, "all", true))).toEqual({
    sessions: 1,
    isErased: false,
  });
  expect(holds()).toBe(true);
  other.exec("ROLLBACK");
  await w.collect();
  expect(holds()).toBe(false);
  other.close();
});

test("Given a decision that was begun before the last look and written after it, When words are collected again, Then it is kept", async () => {
  const w = world();
  writeFileSync(w.transcript, w.lines([w.claude.typed("go")]));
  await w.collect();
  const by = { host: "claude_code", session: CLAUDE };
  writeFileSync(w.ledger, w.lines([w.decision("late", by, Date.now() - 30_000)]));
  await w.collect();
  expect(w.words("claude-code", CLAUDE)).toContain("decision: late\nbecause late");
});

test("Given no time for all transcripts, When a run ends early, Then the ones their host deletes first were read, each lead before its helpers", async () => {
  const w = world();
  const newer = w.transcript.replace(CLAUDE, "22222222-2222-4222-8222-222222222222");
  writeFileSync(w.transcript, w.lines([w.claude.typed("old")]));
  const helper = w.claudeHelper("helper", w.repo);
  writeFileSync(newer, w.lines([w.claude.typed("new")]));
  utimesSync(helper, 1000, 1000);
  utimesSync(newer, 2000, 2000);
  const read = (count: number) =>
    w.withStore((store) => {
      let left = count;
      syncIndex(store, w.env, () => --left < 0);
      return allTexts(w);
    });
  expect(read(1)).toEqual(["old"]);
  expect(read(2)).toEqual(["helper", "old"]);
});
