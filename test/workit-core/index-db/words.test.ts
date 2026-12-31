// #1546: the words of sessions in index.db (docs/specs/session-words.md).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { indexDbFile } from "@/packages/workit-core/src/store/index-db/schema";
import { syncIndex } from "@/packages/workit-core/src/store/index-db/sync";
import { forgetWords, typedText } from "@/packages/workit-core/src/store/index-db/words";
import { addPieces, unpack } from "@/packages/workit-core/src/store/pack";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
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

test("Given an OpenCode session, When its words are collected, Then its typed text without quotes, its answers and its helper's reports are kept, not thinking, tools, notes of plugins or an automation", async () => {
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
  ["Continue the work of codex session 12.\nsource: codex session 12, last active", ""],
])(
  "Given the message %j, When the typed part of it is asked for, Then it is %j",
  (message, typed) => {
    expect(typedText(message)).toBe(typed);
  },
);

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

test("Given texts of 401 and 300 days ago, When words are collected, Then the older one is not taken in, and the other goes once it is over 400 days old itself", async () => {
  const w = world();
  w.session("ses_a");
  w.message("ses_a", 1, "user", { text: "ancient" }, [], Date.now() - 401 * DAY);
  w.message("ses_a", 2, "user", { text: "old" }, [], Date.now() - 300 * DAY);
  await w.collect();
  expect(w.words("opencode", "ses_a")).toEqual(["typed: old"]);
  await w.collect({ now: Date.now() + 101 * DAY });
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

test("Given the setting off, When words are collected and it goes on again, Then nothing said meanwhile is ever kept, and the person is told once how to delete what was there", async () => {
  const w = world();
  w.session("ses_a");
  w.message("ses_a", 1, "user", { text: "before" });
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

test.each([["yes"], [{ except: "shop" }], [{ except: ["no-such-workspace"] }], [null]])(
  "Given a setting Workit cannot read (%j), When words are collected, Then none are kept",
  async (setting) => {
    const w = world();
    w.session("ses_a");
    w.message("ses_a", 1, "user", { text: "words" });
    w.config(setting);
    await w.collect();
    expect(w.words("opencode", "ses_a")).toEqual([]);
  },
);

test("Given a workspace that is left out, When words are collected, Then none of a session that was in it once, of its helper elsewhere, of its worktree or of a folder that is gone are kept, also after it is let in", async () => {
  const w = world();
  const other = path.join(w.root, "home", "blog");
  const worktree = path.join(w.root, "worktrees", "shop-1");
  mkdirSync(other, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  const git = path.join(w.repo, ".git", "worktrees", "shop-1");
  mkdirSync(git, { recursive: true });
  writeFileSync(path.join(git, "commondir"), "../..\n");
  writeFileSync(path.join(git, "gitdir"), `${path.join(worktree, ".git")}\n`);
  writeFileSync(path.join(git, "HEAD"), "ref: refs/heads/x\n");
  writeFileSync(path.join(w.repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(path.join(worktree, ".git"), `gitdir: ${git}\n`);
  writeFileSync(
    path.join(w.root, "config", "workspaces.json"),
    JSON.stringify({ workspaces: [{ name: "acme", glob: path.join(w.root, "work", "**") }] }),
  );
  w.config({ except: ["acme"] });
  w.session("ses_in");
  w.session("ses_help", "ses_in", other);
  w.session("ses_tree", null, worktree);
  w.session("ses_gone", null, path.join(w.root, "gone"));
  w.session("ses_out", null, other);
  for (const id of ["ses_in", "ses_help", "ses_tree", "ses_gone", "ses_out"])
    w.message(id, 1, "assistant", { time: { completed: 1 } }, [["text", "words"]]);
  // It began in the workspace and then went elsewhere.
  writeFileSync(
    w.transcript,
    w.lines([w.claude.typed("in it"), w.claude.answer("elsewhere", START + 1, { cwd: other })]),
  );
  await w.collect();
  w.config("on");
  await w.collect();
  expect(w.find("").found.map(({ session }) => session)).toEqual(["ses_out"]);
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
  expect(w.withStore((store) => forgetWords(store, what, false))).toBe(3);
  expect(w.words("opencode", "ses_a")).toHaveLength(1);
  expect(w.withStore((store) => forgetWords(store, what, true))).toBe(3);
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
  expect(w.withStore((store) => forgetWords(store, { repo: w.repo }, true))).toBe(1);
  expect(w.find("ses").found.map(({ text }) => text)).toEqual(["ses_blog"]);
  w.session("ses_late", null, other);
  w.message("ses_late", 1, "user", { text: "ses_late" });
  expect(w.withStore((store) => forgetWords(store, "all", true))).toBe(1);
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
