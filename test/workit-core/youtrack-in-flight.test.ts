import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  rememberPending,
  settlePending,
  writeOnce,
  type OnceOutcome,
} from "@/packages/workit-core/src/core/youtrack-writes";
import type { YouTrackBackend } from "@/packages/workit-core/src/core/youtrack-backend";

// One call posts to YouTrack while another looks. The poster is a real
// process whose stub backend notes `posting`, waits for `go`, then lands the
// comment in a file both processes read. No real YouTrack.

setDefaultTimeout(60_000);

const WRITES = path.resolve(
  import.meta.dir,
  "../../packages/workit-core/src/core/youtrack-writes.ts",
);
const MARKER = "<!-- workit-action:test -->";
const PENDING = { issueId: "ABC-1", step: "comment", action: "note", where: "comments" } as const;

let dir = "";
const children: ChildProcess[] = [];
const savedState = process.env.WORKIT_STATE_DIR;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-yt-flight-")));
  process.env.WORKIT_STATE_DIR = path.join(dir, "state");
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  if (savedState === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = savedState;
  rmSync(dir, { recursive: true, force: true });
});

const issue = () => path.join(dir, "comments");
const comments = () => (existsSync(issue()) ? readFileSync(issue(), "utf8") : "");
const backend = (readable = true) =>
  ({
    texts: async () => (readable ? { texts: [comments()], complete: true } : null),
  }) as unknown as YouTrackBackend;

const until = async (what: string, ready: () => boolean) => {
  for (const end = Date.now() + 30_000; !ready(); await Bun.sleep(10))
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};

/** A process that is inside its post when this returns. */
const poster = async () => {
  const script = path.join(dir, "post.ts");
  writeFileSync(
    script,
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { rememberPending, writeOnce } from ${JSON.stringify(WRITES)};
const dir = process.argv[2];
const marker = ${JSON.stringify(MARKER)};
const texts = async () => ({ texts: [existsSync(dir + "/comments") ? readFileSync(dir + "/comments", "utf8") : ""], complete: true });
rememberPending({ ...${JSON.stringify(PENDING)}, marker });
const out = await writeOnce("ABC-1", marker, "comments", async () => {
  writeFileSync(dir + "/posting", "");
  while (!existsSync(dir + "/go")) await Bun.sleep(10);
  appendFileSync(dir + "/comments", marker + "\\n");
  return { ok: true };
}, { texts } as any);
console.log(out.status);
`,
  );
  const child = spawn(process.execPath, [script, dir], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  let stdout = "";
  child.stdout.on("data", (chunk) => void (stdout += chunk));
  const done = new Promise<string>((resolve) => child.on("close", () => resolve(stdout.trim())));
  await until("the post", () => existsSync(path.join(dir, "posting")));
  return { child, done, go: () => writeFileSync(path.join(dir, "go"), "") };
};

/** The same request again, as `workit youtrack note` runs it. */
const postAgain = async (from = backend()): Promise<OnceOutcome> => {
  rememberPending({ ...PENDING, marker: MARKER });
  return writeOnce(
    "ABC-1",
    MARKER,
    "comments",
    async () => {
      writeFileSync(issue(), `${comments()}${MARKER}\n`);
      return { ok: true };
    },
    from,
  );
};

const pendingFiles = () => {
  const pending = path.join(dir, "state", "youtrack", "pending");
  return readdirSync(pending).map((name) => path.join(pending, name));
};
/** Date the pending record back, as if the call had started `minutes` ago. */
const ageRecord = (minutes: number) => {
  const [file] = pendingFiles();
  const at = new Date(Date.now() - minutes * 60_000);
  writeFileSync(
    file,
    JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), at: at.toISOString() }),
  );
  utimesSync(file, at, at);
};

test("Given a write still on its way, When another call looks, Then it is told to wait, never that it did not land, and the record stays", async () => {
  const post = await poster();
  const [seen] = await settlePending(backend());
  expect(seen.landed).toBeNull();
  expect(seen.waiting).toContain(`pid ${post.child.pid}`);
  expect(pendingFiles()).toHaveLength(1);
  post.go();
  expect(await post.done).toBe("done");
  expect(await settlePending(backend())).toEqual([]);
});

test("Given a write still on its way, When the same write is asked again, Then nothing is posted and the error names the wait", async () => {
  const post = await poster();
  const again = await postAgain();
  expect(again.status).toBe("unknown");
  expect("error" in again && again.error).toContain(`pid ${post.child.pid}`);
  expect(comments()).toBe("");
  post.go();
  expect(await post.done).toBe("done");
  expect((await postAgain()).status).toBe("already_done");
  expect(comments()).toBe(`${MARKER}\n`);
});

test("Given a write that lands while another call reads the issue, When that read missed it, Then it is not posted twice", async () => {
  const post = await poster();
  const slowRead = {
    texts: async () => {
      const texts = [comments()];
      post.go();
      await post.done;
      return { texts, complete: true };
    },
  } as unknown as YouTrackBackend;
  expect((await postAgain(slowRead)).status).toBe("unknown");
  expect(comments()).toBe(`${MARKER}\n`);
});

test("Given a call killed in the middle of a post, When the issue does not show it yet, Then the next call says it cannot know, and later reads the answer", async () => {
  const post = await poster();
  post.child.kill("SIGKILL");
  await post.done;
  // The ytrack it started may outlive it, so an absent marker proves nothing yet.
  const [early] = await settlePending(backend());
  expect(early.landed).toBeNull();
  expect(early.waiting).toContain("may still land");
  expect((await postAgain()).status).toBe("unknown");
  expect(comments()).toBe("");

  ageRecord(5);
  expect((await settlePending(backend(false)))[0].landed).toBeNull();
  expect((await settlePending(backend()))[0].landed).toBe(false);
  expect(pendingFiles()).toEqual([]);
});

test("Given a call killed after its post landed, When the next call looks, Then the issue settles it at once", async () => {
  const post = await poster();
  post.child.kill("SIGKILL");
  await post.done;
  writeFileSync(issue(), MARKER);
  expect((await settlePending(backend()))[0].landed).toBe(true);
  expect(pendingFiles()).toEqual([]);
});

/** A post that ends as `result` with nothing on the issue. */
const postEnding = (result: { ok: false; error: string; data?: unknown }, readable = true) => {
  rememberPending({ ...PENDING, marker: MARKER });
  return writeOnce("ABC-1", MARKER, "comments", async () => result, backend(readable));
};
const LOST = { ok: false as const, error: "timeout", data: { outcome: "unknown" } };

for (const readable of [true, false])
  test(`Given a post that got no answer and ${readable ? "is not on the issue" : "an issue that cannot be read"}, When it is asked again and lands later, Then it is there once`, async () => {
    expect((await postEnding(LOST, readable)).status).toBe("unknown");
    const [seen] = await settlePending(backend());
    expect(seen.landed).toBeNull();
    expect(seen.waiting).toContain("may still land");
    const again = await postAgain();
    expect(again.status).toBe("unknown");
    expect("error" in again && again.error).toContain("this call posted nothing");
    writeFileSync(issue(), `${MARKER}\n`);
    expect((await postAgain()).status).toBe("already_done");
    expect(comments()).toBe(`${MARKER}\n`);
    expect((await settlePending(backend()))[0].landed).toBe(true);
    expect(pendingFiles()).toEqual([]);
  });

test("Given a post without an answer that is still absent after the wait, When it is asked again, Then it is posted, but not while the issue cannot be read", async () => {
  await postEnding(LOST);
  ageRecord(5);
  expect((await postAgain(backend(false))).status).toBe("unknown");
  expect(comments()).toBe("");
  expect((await postAgain()).status).toBe("done");
  expect(comments()).toBe(`${MARKER}\n`);
  expect(pendingFiles()).toEqual([]);
});

test("Given a post YouTrack refused, When it is asked again, Then it is posted at once", async () => {
  const refused = { ...LOST, data: { outcome: "not_applied" } };
  expect((await postEnding(refused)).status).toBe("failed");
  expect(pendingFiles()).toEqual([]);
  expect((await postAgain()).status).toBe("done");
});

test("Given a corrupt pending record, When the next call looks, Then it is set aside once with a line that says so", async () => {
  await postEnding(LOST);
  const [file] = pendingFiles();
  writeFileSync(file, '{"issueId": "ABC-1", ');
  const [seen] = await settlePending(backend());
  expect(seen.landed).toBeNull();
  expect(seen.waiting).toContain("corrupt");
  expect(pendingFiles()).toEqual([`${file}.corrupt`]);
  expect(await settlePending(backend())).toEqual([]);
});

test("Given a record another call has taken over, When the first one ends, Then that record stays", async () => {
  rememberPending({ ...PENDING, marker: MARKER });
  const [file] = pendingFiles();
  const mine = JSON.parse(readFileSync(file, "utf8"));
  const theirs = JSON.stringify({ ...mine, owner: { ...mine.owner, nonce: "theirs" } });
  const outcome = await writeOnce(
    "ABC-1",
    MARKER,
    "comments",
    async () => {
      writeFileSync(file, theirs);
      return { ok: true };
    },
    backend(),
  );
  expect(outcome.status).toBe("done");
  expect(readFileSync(file, "utf8")).toBe(theirs);
});
