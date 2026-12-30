// The catch-up in tabs (core catch-up-tabs.ts), as a host that draws it itself gets it:
// Claude Code's band above the prompt.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CatchUp } from "@/packages/workit-core/src/catch-up";
import { personTabs, type PersonRequest } from "@/packages/workit-core/src/catch-up-tabs";
import { sshSeam } from "@/packages/workit-core/src/core/remotes";

setDefaultTimeout(60_000);

const HOME = "https://github.com/example/made-up";

let root = "";
const git = (...args: string[]): string =>
  spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    encoding: "utf8",
    timeout: 30_000,
  }).stdout.trim();
beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "wk-tabs-"));
  git("init", "-q");
  git("remote", "add", "origin", "git@github.com:example/made-up.git");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NOW = "2026-03-04T15:00:00.000Z";
const ago = (minutes: number): string => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const merged = (pr: number, title: string, isNew: boolean, sha: string | null = null) => ({
  pr,
  title,
  isNew,
  sha,
  branch: null,
  at: ago(30),
});
const fact = (pr: number, state: string, checks: string | null, more = {}) => ({
  pr,
  state,
  checks,
  branch: null,
  url: `${HOME}/pull/${pr}`,
  ...more,
});
/** One of everything. */
const FULL = {
  view: "session",
  session: "ses_a",
  now: NOW,
  away: { from: ago(100), to: NOW, workedMs: 95 * 60_000, working: true, lastStep: ago(2) },
  needsYou: [
    { item: "a1b2c3d4e5f6", text: "Release 2.4.0?", recommend: "yes, today", via: "list" },
    { item: "b1b2c3d4e5f6", text: "Change the lab password", via: "text", piece: "storage" },
  ],
  elsewhere: [],
  expired: [],
  settled: [],
  done: {
    since: ago(100),
    cut: false,
    merged: [
      merged(4, "fix(cli): before", false),
      merged(5, "feat(report): a chart", true),
      merged(6, "feat(report): a table", true),
    ],
    released: [{ tag: "v2.3.0", head: null, isNew: true, at: ago(20) }],
    commits: 9,
  },
  running: [
    { kind: "check", name: "test", title: "installer", since: ago(40), branch: "x", ref: "r1" },
    { kind: "work", name: "chart", title: "the chart", since: ago(4), branch: "chart", ref: "r2" },
  ],
  trouble: [
    {
      id: "t",
      kind: "review",
      title: "import",
      name: "review",
      since: ago(20),
      pr: 11,
      branch: "i",
    },
  ],
  next: { id: "n", text: "2.4.0, then the storage work", at: ago(5) },
  ready: [],
  rules: [],
  decisions: [],
  decided: [
    {
      id: "d",
      text: "Kept the old name",
      undo: "git revert --no-edit abc",
      at: ago(9),
      isNew: true,
    },
  ],
  noted: [{ item: "c1b2c3d4e5f6", kind: "rule", text: "No work on a Friday", isNew: true }],
  prs: [
    fact(5, "merged", "passing"),
    fact(11, "open", "failing"),
    fact(12, "open", "passing", { branch: "chart" }),
  ],
} as unknown as CatchUp;
const REQUESTS: PersonRequest[] = [
  { id: "w1", words: "A small form", state: "released" },
  { id: "w2", words: "A quote with a comment", state: "review" },
  { id: "w3", words: "A table", state: "asked" },
  { id: "w4", words: "Colors", state: "main" },
  { id: "w5", words: "A list", state: "released" },
];
type State = Partial<Record<keyof CatchUp, unknown>>;
const tabsOf = (more: State = {}, options: { locale?: string; requests?: PersonRequest[] } = {}) =>
  personTabs(root, { ...FULL, ...more } as CatchUp, { locale: "en", ...options })!;
const itemsOf = (id: string, more: State = {}) =>
  tabsOf(more).tabs.find((tab) => tab.id === id)!.items;

test("Given a catch-up with one of everything, Then three tabs have it with counts, signs, times and what can be done with it", () => {
  const { away, title, tabs } = tabsOf();
  expect(away).toBe("Back after 1 h 40 min");
  expect(title).toStartWith("You were away 1 h 40 min. The agent worked");
  expect(tabs.map(({ name, count }) => [name, count])).toEqual([
    ["Needs you", "2"],
    ["Now", "4"],
    ["What’s new", "5"],
  ]);
  expect(itemsOf("needs")).toEqual([
    {
      id: "a1b2c3d4e5f6",
      sign: "open",
      text: "Release 2.4.0?",
      note: "yes, today",
      acts: [
        {
          label: "Agree",
          say: "Agreed with the recommendation: yes, today [a1b2c3]",
          card: "Agreed",
          main: true,
        },
      ],
      quote: "Release 2.4.0?\nI recommend: yes, today",
    },
    {
      id: "b1b2c3d4e5f6",
      sign: "open",
      text: "Change the lab password",
      note: "blocks storage · Maybe not a question for you",
      quote: "Change the lab password",
    },
  ]);
  expect(itemsOf("now").map(({ sign, text, meta, note }) => [sign, text, meta ?? note])).toEqual([
    ["run", "installer: tests", "40 min"],
    ["run", "the chart", "4 min"],
    ["bad", "import", "The review found a problem · nothing is running on it"],
    ["open", "Next: 2.4.0, then the storage work", undefined],
  ]);
  const news = itemsOf("news");
  expect(news.map(({ sign, text, note }) => [sign, text, note])).toEqual([
    ["done", "2.3.0 is released", undefined],
    ["done", "A table", undefined],
    ["done", "A chart", undefined],
    ["done", "Kept the old name", "Decided for you"],
    ["open", "No work on a Friday", "Noted from the conversation: rule"],
    // What was done before is there too, behind the button.
    ["done", "Before", undefined],
  ]);
  expect(tabsOf().tabs[2]).toMatchObject({ first: 5, more: "Show 1 more" });
  expect(news[3].acts).toEqual([
    { label: "Undo", say: "Undo this: `git revert --no-edit abc`", undo: true },
  ]);
  expect(news[4].acts!.map(({ label }) => label)).toEqual(["Keep as rule", "Drop"]);
});

test("Given a list of what the person asked for, Then its tab comes with it, what is open first, and without it there is none", () => {
  expect(tabsOf().tabs.map(({ id }) => id)).toEqual(["needs", "now", "news"]);
  const { tabs } = tabsOf({}, { requests: REQUESTS });
  expect(tabs.map(({ id }) => id)).toEqual(["needs", "requests", "now", "news"]);
  const [, tab] = tabs;
  expect([tab.name, tab.count, tab.first, tab.more]).toEqual([
    "Your requests",
    "3/5",
    4,
    "Show 1 more",
  ]);
  expect(tab.items.map(({ sign, text, meta, struck }) => [sign, text, meta, struck])).toEqual([
    ["work", "A quote with a comment", "In review", undefined],
    ["open", "A table", "Not started", undefined],
    ["done", "A small form", "Released", true],
    ["done", "Colors", "Merged", true],
    ["done", "A list", "Released", true],
  ]);
  expect(tab.roll).toEqual([{ text: "1 in review, 1 not started" }]);
});

test("Given items with and without a recorded pull request, Then only the first have a link, with its state", () => {
  const links = [...itemsOf("now"), ...itemsOf("news")].flatMap(({ text, link }) =>
    link ? [[text, link.label, link.url, link.help]] : [],
  );
  expect(links).toEqual([
    [
      "the chart",
      "#12",
      `${HOME}/pull/12`,
      "Pull request 12: in review, all checks passed. Opens in the browser",
    ],
    [
      "import",
      "#11",
      `${HOME}/pull/11`,
      "Pull request 11: in review, checks failed. Opens in the browser",
    ],
    [
      "2.3.0 is released",
      "2.3.0",
      `${HOME}/releases/tag/v2.3.0`,
      "Release 2.3.0. Opens in the browser",
    ],
    ["A chart", "#5", `${HOME}/pull/5`, "Pull request 5: merged. Opens in the browser"],
  ]);
  const text = "see https://github.com/example/made-up/pull/77 and #78";
  expect(
    itemsOf("needs", { needsYou: [{ item: "a", text, via: "list" }] })[0].link,
  ).toBeUndefined();
});

test("Given a recorded address of another forge, or one that is no web page, Then there is no link", () => {
  for (const url of [
    "https://evil.example/example/made-up/pull/5",
    "https://github.com@evil.example/a/b/pull/5",
    "https://github.com.evil.example/a/b/pull/5",
    "javascript:alert(1)//github.com/a/b/pull/5",
    "file:///github.com/a/b/pull/5",
    "https://github.com/example/made-up",
  ]) {
    const news = itemsOf("news", { prs: [fact(5, "merged", null, { url })] });
    expect(
      news.flatMap(({ link }) => link ?? []),
      url,
    ).toEqual([]);
  }
  // A GitLab page has another form, and its release too.
  const lab = "https://gitlab.example/group/sub/made-up";
  git("remote", "set-url", "origin", "git@gitlab.example:group/sub/made-up.git");
  try {
    const prs = [fact(5, "merged", null, { url: `${lab}/-/merge_requests/5` })];
    expect(itemsOf("news", { prs }).flatMap(({ link }) => link?.url ?? [])).toEqual([
      `${lab}/-/releases/v2.3.0`,
      `${lab}/-/merge_requests/5`,
    ]);
  } finally {
    git("remote", "set-url", "origin", "git@github.com:example/made-up.git");
  }
});

test("Given an origin by a name of the ssh configuration, Then the links are those of the host it stands for", () => {
  const saved = sshSeam.read;
  sshSeam.read = () => ({ text: "Host work\n  HostName github.com\n", home: os.tmpdir() });
  git("remote", "set-url", "origin", "git@work:example/made-up.git");
  try {
    expect(itemsOf("news").flatMap(({ link }) => link?.label ?? [])).toEqual(["2.3.0", "#5"]);
    sshSeam.read = () => ({ text: "", home: os.tmpdir() });
    expect(itemsOf("news").flatMap(({ link }) => link?.label ?? [])).toEqual([]);
  } finally {
    sshSeam.read = saved;
    git("remote", "set-url", "origin", "git@github.com:example/made-up.git");
  }
});

test("Given a merged pull request that a release has, Then the point shows the version, the first that has it", () => {
  const commit = (text: string): string => {
    git("commit", "-q", "--allow-empty", "-m", text);
    return git("rev-parse", "HEAD");
  };
  const [one, first, two, second, three] = ["one", "2.3.0", "two", "2.4.0", "three"].map(commit);
  const released = [
    { tag: "v2.3.0", head: first, isNew: false, at: ago(20) },
    { tag: "v2.4.0", head: second, isNew: false, at: ago(10) },
  ];
  const all = [
    merged(5, "one", true, one),
    merged(6, "two", true, two),
    merged(7, "three", true, three),
  ];
  const prs = [5, 6, 7].map((pr) => fact(pr, "merged", null));
  const news = itemsOf("news", { prs, done: { ...FULL.done, merged: all, released } });
  expect(news.slice(0, 3).map(({ link }) => link!.label)).toEqual(["#7", "2.4.0", "2.3.0"]);
  expect(news[1].link).toEqual({
    label: "2.4.0",
    url: `${HOME}/releases/tag/v2.4.0`,
    help: "Release 2.4.0, with pull request 6. Opens in the browser",
  });
});

test("Given more than a screen holds, Then the panel has each question whole, at most 30 a tab and 48 KB, and counts the rest", () => {
  const long = "a sentence that goes on about many things ".repeat(7).trim();
  const many = (count: number, text: string) => ({
    needsYou: Array.from({ length: count }, (_, at) => ({
      ...FULL.needsYou[0],
      item: `${at}`,
      text: `${at} ${text}`,
    })),
  });
  expect(itemsOf("needs", many(12, long)).map(({ text }) => text)).toEqual(
    Array.from({ length: 12 }, (_, at) => `${at} ${long}`),
  );
  const items = itemsOf("needs", many(45, "short"));
  expect(items).toHaveLength(30);
  expect(items.at(-1)).toMatchObject({ sign: "open", text: "16 more", quiet: true });
  const huge = tabsOf(many(45, "ñ".repeat(3000)));
  expect(Buffer.byteLength(JSON.stringify(huge))).toBeLessThanOrEqual(48_000);
  expect(huge.tabs[0].count).toBe("45");
  expect(huge.tabs[0].items.at(-1)!.text).toBe(`${45 - huge.tabs[0].items.length + 1} more`);
  // An undo command is never cut: too much of it is left out, or there are no tabs and the text stays.
  const undo = "x".repeat(50_000);
  const state = { ...FULL, decided: [{ ...FULL.decided[0], undo }] };
  expect(JSON.stringify(personTabs(root, state, { locale: "en" }))).not.toContain("xx");
  const lone = { ...state, done: { ...FULL.done, merged: [], released: [] }, noted: [] };
  expect(personTabs(root, lone, { locale: "en" })).toBeNull();
});

test("Given commit ids, markup and control characters in what an agent wrote, Then the panel has them in plain words", () => {
  const text = "Merge at 0123abc4567 the <b>fix</b>\u0007 now";
  const [item] = itemsOf("needs", { needsYou: [{ ...FULL.needsYou[0], text }] });
  expect(item.text).toBe("Merge the ‹b›fix‹/b› now");
});

test("Given one question in two wordings, or two of one title, Then a row has the newest words and recommendation, and Agree and a quote name each with its id", () => {
  const ask = (item: string, text: string, at: number, recommend?: string) => ({
    ...FULL.needsYou[0],
    item,
    text,
    at: ago(at),
    session: "ses_a",
    recommend,
  });
  const rows = (old: [string, string?], now: [string, string?]) =>
    tabsOf({
      needsYou: [ask("a1b2c3d4e5f6", old[0], 9, old[1]), ask("b1b2c3d4e5f6", now[0], 5, now[1])],
    }).tabs[0].items;
  const [cli, server] = ["License: which one for the CLI?", "License: which one for the server?"];
  for (const advice of ["MIT", undefined]) {
    const [row, ...more] = rows([cli, advice], [server, "MIT"]);
    expect(more).toEqual([]);
    expect(row.note).toBe(`MIT · also asked: “${cli}”`);
    expect(row.acts![0].say).toBe(`Agreed with the recommendation: MIT [b1b2c3]\n${cli} [a1b2c3]`);
    expect(row.quote).toBe(`${server}\nI recommend: MIT\n${cli}\n[b1b2c3] [a1b2c3]`);
  }
  // Two different choices are two rows, each with its own Agree.
  const two = rows([cli, "Apache"], [server, "MIT"]);
  expect(two.map(({ acts }) => acts![0].say)).toEqual([
    "Agreed with the recommendation: Apache [a1b2c3]",
    "Agreed with the recommendation: MIT [b1b2c3]",
  ]);
  // Told again it is one, whatever was recommended before.
  const [again, ...none] = rows(
    ["Boat name: what name do you want?", "Heron"],
    ["Boat name: what should it be called?", "Kestrel"],
  );
  expect(none).toEqual([]);
  expect(again.note).toBe("Kestrel · also asked: “Boat name: what name do you want?”");
  // The newest words have no recommendation: the older one is only shown.
  const [open] = rows([cli, "MIT"], [server]);
  expect(open.acts).toBeUndefined();
  expect(open.note).toBe(`Also asked: “${cli}” (I recommend: MIT)`);
});

test("Given hidden questions, one that blocks a branch, and what can be undone or dropped, Then nothing that the person reads has an id, a command or a path", () => {
  const ask = { ...FULL.needsYou[0], piece: "feature/the-new-panel" };
  const expired = [{ ...ask, answered: true }, ask];
  const lines = {
    en: "1 earlier question, not asked again",
    es: "1 pregunta anterior que no se repitió",
    pt: "1 pergunta anterior que não se repetiu",
  };
  for (const [locale, line] of Object.entries(lines)) {
    const options = { locale, requests: REQUESTS };
    const { tabs, title, away } = tabsOf({ needsYou: [ask], expired }, options);
    expect(tabs[0].items.at(-1)!.text).toBe(line);
    expect(tabs[0].items[0].note).toContain(" the new panel");
    const read = tabs.flatMap(({ items, roll, name, none, more = "" }) => [
      name,
      none,
      more,
      ...roll.map(({ text }) => text),
      ...items.flatMap(({ text, note = "", meta = "", link, acts = [] }) => [
        text,
        note,
        meta,
        link?.label ?? "",
        link?.help ?? "",
        ...acts.map(({ label, card = "" }) => `${label} ${card}`),
      ]),
    ]);
    for (const text of [title, away, ...read])
      expect(text, locale).not.toMatch(/workit|--\w|git |ledger|[0-9a-f]{6}|\w\/\w/iu);
  }
});

test("Given Spanish or Portuguese, Then no word of the panel is English", () => {
  const english = JSON.stringify(tabsOf({}, { requests: REQUESTS })).match(
    /Needs you|Your requests|Now|What’s new|Agree\b|Undo\b|Drop\b|Opens|In review|Not started/gu,
  )!;
  expect(new Set(english).size).toBe(10);
  for (const locale of ["es-CL", "pt"]) {
    const text = JSON.stringify(personTabs(root, FULL, { locale, requests: REQUESTS }));
    for (const word of new Set(english))
      expect(text, locale).not.toMatch(new RegExp(`\\b${word}\\b`, "u"));
  }
});

test("Given what a tidy-up noted, Then the notes are one row at the end, neither counted nor told, and a rule that waits for the person's word is a row of its own", () => {
  const note = (at: number, kind: string) => ({
    item: `${at}1b2c3d4e5f6`,
    kind,
    text: `note ${at}`,
    isNew: true,
  });
  const noted = [note(1, "lesson"), note(2, "rule"), note(3, "wish")];
  const [news] = tabsOf({ noted }).tabs.slice(2);
  expect([news.count, news.items.at(-1)!.text, news.items.at(-1)!.quiet]).toEqual([
    "5",
    "2 notes from this conversation",
    true,
  ]);
  expect(news.items.map(({ text }) => text)).toContain("note 2");
  expect(JSON.stringify(news.roll)).not.toMatch(/note [13]|notes/u);
  for (const [locale, one] of [
    ["en", "1 note from this conversation"],
    ["es", "1 nota de esta conversación"],
    ["pt", "1 nota desta conversa"],
  ])
    expect(tabsOf({ noted: noted.slice(0, 1) }, { locale }).tabs[2].items.at(-1)!.text).toBe(one);
});

test("Given an absence, Then the tabs say that the person is back until they type again, and otherwise nothing", () => {
  expect(tabsOf({ typedAt: NOW }).away).toBe("Back after 1 h 40 min");
  expect(tabsOf({ typedAt: ago(-1) }).away).toBe("");
  expect(tabsOf({ away: null }).away).toBe("");
});
