// When packed notes go for good (#1545): every rule by a set clock.
import "@/test/shared/state-isolation";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { expireOldNotes } from "@/packages/workit-core/src/core/old-notes-expire";
import {
  listOldNotes,
  packOldNotes,
  restoreOldNotes,
} from "@/packages/workit-core/src/core/old-notes";
import {
  handOver,
  oldNotesRoot,
  packedFile,
  readOldNotes,
  updateNote,
} from "@/packages/workit-core/src/core/old-notes-store";
import { appendObserved, readLedger } from "@/packages/workit-core/src/ledger";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { DAY } from "./cleanup-trash-world";
import { actor, put, reset, setup, type World } from "./cleanup-world";

setDefaultTimeout(spawnHeavyTimeout());
afterEach(reset);

const START = Date.now();
const at = (days: number) => START + days * DAY;
const names = (world: World) => readOldNotes(world.env).notes.map((note) => note.name);

/** Packed notes of a slice, last used and packed at `START`. */
const packed = async (world: World, name: string, landed = true, script = "echo\n") => {
  const from = path.join(world.state, "scratch", "proj", name);
  put(from, "findings.md", `what ${name} found\n`);
  put(from, "shot.png", Buffer.from([0x89, 0x50, 0, 1]));
  put(from, "run.sh", script);
  const origin = { from, repo: world.main, branch: `feature/${name}`, landed };
  handOver(from, "proj", origin, world.env);
  await packOldNotes(world.main, { env: world.env, now: at(8) });
  const full = `proj/${name}`;
  const start = new Date(START).toISOString();
  updateNote(oldNotesRoot(world.env), full, () => ({ used: start, packedAt: start }));
  return full;
};

/** One look of the cleanup on that day; `told` is the day a hook showed its last line. */
const look = async (world: World, day: number, told: number | null, scriptsBytes?: number) => {
  const lines: string[] = [];
  const out = await expireOldNotes({
    env: world.env,
    actor,
    now: at(day),
    toldAt: told === null ? null : at(told),
    tell: (line) => line !== "" && lines.push(line) > 0,
    scriptsBytes,
  });
  return { ...out, lines };
};
const nothing = { deleted: [], dropped: [], lines: [] };

test("Given notes of landed work, Then they are named a week before, deleted after 400 days, and a ledger row says so", async () => {
  const world = setup();
  const name = await packed(world, "x");
  expect(await look(world, 392, null)).toEqual(nothing);
  const first = await look(world, 393, null);
  expect(first).toMatchObject({ deleted: [], lines: [expect.stringContaining(name)] });
  expect(first.lines[0]).toContain("deleted for good in a week");
  // Shown on day 394: a week from then, not from when it was written.
  expect(await look(world, 395, 394)).toEqual(nothing);
  expect(await look(world, 400.5, 394)).toEqual(nothing);
  expect(names(world)).toEqual([name]);
  expect(await look(world, 401, 394)).toEqual({ ...nothing, deleted: [name] });
  expect(fs.existsSync(path.join(oldNotesRoot(world.env), "proj"))).toBe(false);
  const rows = readLedger(world.main);
  expect(rows.ok && rows.value.rows.at(-1)).toMatchObject({
    type: "cleanup.removed",
    notes: [name],
  });
});

test("Given a folder that was old already when it was packed, Then its 400 days count from that day", async () => {
  const world = setup();
  const name = await packed(world, "x");
  updateNote(oldNotesRoot(world.env), name, () => ({ used: new Date(at(-500)).toISOString() }));
  expect(await look(world, 392, null)).toEqual(nothing);
  expect((await look(world, 393, null)).lines).toHaveLength(1);
});

test("Given a notice that no hook ever showed, Then it is said again at every look, and nothing goes however old", async () => {
  const world = setup();
  const name = await packed(world, "x");
  for (const day of [393, 420, 900])
    expect(await look(world, day, null)).toMatchObject({
      deleted: [],
      lines: [expect.stringContaining(name)],
    });
  // One shown before this one was written proves nothing.
  expect(await look(world, 901, 300)).toMatchObject({ deleted: [], lines: [expect.any(String)] });
  expect(names(world)).toEqual([name]);
});

test("Given a last look that a clock dated in the future, Then it proves nothing, and the week begins when they see it", async () => {
  const world = setup();
  const name = await packed(world, "x");
  await look(world, 393, null);
  expect((await look(world, 394, 424)).lines).toHaveLength(1);
  updateNote(oldNotesRoot(world.env), name, ({ notice }) => ({
    notice: { ...notice!, seen: new Date(at(424)).toISOString() },
  }));
  expect((await look(world, 410, null)).lines).toHaveLength(1);
  expect(names(world)).toEqual([name]);
});

test("Given a line that waits, When its notes were used, Then it is taken away", async () => {
  const world = setup();
  await packed(world, "x");
  await look(world, 393, null);
  listOldNotes(world.env, at(394));
  const left: string[] = [];
  const tell = (line: string) => left.push(line) > 0;
  await expireOldNotes({ env: world.env, actor, toldAt: null, now: at(395), tell });
  expect(left).toEqual([""]);
});

test("Given a line that could not be left, Then its week does not begin", async () => {
  const world = setup();
  const name = await packed(world, "x");
  const options = { env: world.env, actor, now: at(393), toldAt: null, tell: () => false };
  await expireOldNotes(options);
  expect(await look(world, 410, 400)).toMatchObject({ deleted: [], lines: [expect.any(String)] });
  expect(names(world)).toEqual([name]);
});

test("Given work that is not known to be on the trunk, Then its notes are never named or deleted, until a person ends it", async () => {
  const world = setup();
  const name = await packed(world, "x", false);
  expect(await look(world, 900, 500)).toEqual(nothing);
  updateNote(oldNotesRoot(world.env), name, () => ({ ended: new Date(at(900)).toISOString() }));
  expect((await look(world, 901, null)).lines).toHaveLength(1);
  expect(await look(world, 910, 902)).toMatchObject({ deleted: [name] });
});

test("Given a later slice of the same name that landed, Then the notes of the one before it, which did not, stay; and they go once their own branch landed", async () => {
  const world = setup();
  const name = await packed(world, "x", false);
  const row = (type: string, more: object) =>
    expect(appendObserved(world.main, { type, actor, ...more }).ok).toBe(true);
  const place = path.join(world.state, "worktrees", "proj", "x");
  row("fanout.worktree.created", { path: place, branch: "feature/x" });
  row("fanout.worktree.created", { path: place, branch: "feature/x-again" });
  row("pr.merged", { branch: "feature/x-again", pr: 8 });
  expect(await look(world, 900, 500)).toEqual(nothing);
  updateNote(oldNotesRoot(world.env), name, () => ({ branch: null }));
  expect(await look(world, 900, 500)).toEqual(nothing);

  updateNote(oldNotesRoot(world.env), name, () => ({ branch: "feature/x" }));
  row("pr.merged", { branch: "feature/x", pr: 9 });
  expect((await look(world, 900, 500)).lines).toEqual([expect.stringContaining(name)]);
});

test("Given a repository that is not there, Then notes of work nobody ended stay", async () => {
  const world = setup();
  const name = await packed(world, "x");
  updateNote(oldNotesRoot(world.env), name, () => ({ repo: path.join(world.root, "gone") }));
  expect(await look(world, 900, 500)).toEqual(nothing);
  expect(names(world)).toEqual([name]);
});

test("Given a question about the work that waits for the person, or a decision that keeps it, Then it stays, and the week begins again after", async () => {
  const world = setup();
  const asked = await packed(world, "asked");
  const kept = await packed(world, "kept");
  expect((await look(world, 393, null)).lines).toHaveLength(1);
  const ask = (type: string, row: object) => {
    const written = appendObserved(world.main, { type, actor, ...row });
    expect(written.ok).toBe(true);
  };
  ask("needs.asked", {
    item: "abcdef123456",
    text: "Which lock do you want?",
    piece: "feature/asked",
    via: "tool",
    by: "tool",
  });
  ask("decision", { decision: "keep it", why: "the user said so", keep: ["branch:feature/kept"] });
  expect(await look(world, 900, 394)).toEqual(nothing);
  expect(names(world)).toEqual([asked, kept]);

  ask("needs.settled", { item: "abcdef123456", how: "answered" });
  const again = await look(world, 901, 394);
  expect(again).toMatchObject({ deleted: [], lines: [expect.stringContaining(asked)] });
  expect(again.lines[0]).not.toContain(kept);
  expect(await look(world, 910, 902)).toMatchObject({ deleted: [asked] });
  expect(names(world)).toEqual([kept]);
});

test("Given a list, a search or a restore in the last week, Then the 400 days begin again", async () => {
  const world = setup();
  const name = await packed(world, "x");
  await look(world, 393, null);
  listOldNotes(world.env, at(399));
  expect(await look(world, 401, 393)).toEqual(nothing);
  expect(await look(world, 791, 393)).toEqual(nothing);
  expect((await look(world, 792, 393)).lines).toHaveLength(1);
  await restoreOldNotes(name, { env: world.env, now: at(795) });
  expect(await look(world, 801, 793)).toEqual(nothing);
  expect(names(world)).toEqual([name]);
});

test("Given scripts and logs over their limit, Then the oldest lose theirs after a notice, never a note or a picture, and only as many as it takes", async () => {
  const world = setup();
  const noise = () => Array.from({ length: 4000 }, () => Math.random()).join("\n");
  const old = await packed(world, "old", true, noise());
  const unknown = await packed(world, "unknown", false, noise());
  const young = await packed(world, "young", true, noise());
  const root = oldNotesRoot(world.env);
  const use = (name: string, day: number) =>
    updateNote(root, name, () => ({ used: new Date(at(day)).toISOString() }));
  use(unknown, -5);
  use(young, 5);
  const scripts = () => readOldNotes(world.env).notes.map((note) => note.parts[1]);
  const limit = scripts().reduce((total, size) => total + size, 0) - 1;

  expect(await look(world, 20, null, limit + 1)).toEqual(nothing);
  const first = await look(world, 20, null, limit);
  expect(first.lines[0]).toContain(`scripts and logs among the old notes of ${old} are`);
  const before = readOldNotes(world.env).notes.find((note) => note.name === old)!;
  expect(await look(world, 27, 21, limit)).toEqual(nothing);
  expect(await look(world, 28, 21, limit)).toEqual({ ...nothing, dropped: [old] });
  expect(await look(world, 60, 21, limit)).toEqual(nothing);

  const after = readOldNotes(world.env).notes.find((note) => note.name === old)!;
  expect(after).toMatchObject({
    files: 2,
    dropped: { files: 1 },
    parts: [before.parts[0], 0, before.parts[2]],
  });
  expect(fs.existsSync(packedFile(root, before))).toBe(false);
  expect(readOldNotes(world.env).strays).toEqual([]);
  expect(scripts().filter(Boolean)).toHaveLength(2);
  const back = await restoreOldNotes(old, { env: world.env });
  const dir = path.join(world.state, "scratch", "proj", "old");
  expect(back).toMatchObject({ path: dir });
  expect(fs.readdirSync(dir).toSorted()).toEqual(["findings.md", "shot.png"]);
  expect(fs.readFileSync(path.join(dir, "findings.md"), "utf8")).toBe("what old found\n");
});

test("Given a packed file with one changed byte, When its scripts are due, Then it stays as it is and the next one still goes", async () => {
  const world = setup();
  const broken = await packed(world, "broken");
  const next = await packed(world, "next");
  const root = oldNotesRoot(world.env);
  const note = readOldNotes(world.env).notes.find((one) => one.name === broken)!;
  const file = packedFile(root, note);
  const bytes = fs.readFileSync(file);
  bytes[20] ^= 1;
  fs.writeFileSync(file, bytes);
  await look(world, 20, null, 0);
  expect(await look(world, 28, 21, 0)).toEqual({ ...nothing, dropped: [next] });
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(fs.readdirSync(path.join(root, "proj")).toSorted()).toEqual([
    "broken.json",
    "broken.tar.zst",
    "next.json",
    "next.tar.notes.zst",
  ]);
});
