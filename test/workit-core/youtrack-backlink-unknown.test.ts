// #1445 item 9: the first unknown outcome of a YouTrack backlink must say that
// it may still land so the caller does not immediately retry and double-post.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { postBacklinks } from "@/packages/workit-core/src/forge/issue-link";
import type { ResolvedForge } from "@/packages/workit-core/src/forge/resolve";
import { defaultOperations } from "@/packages/workit-core/src/core/youtrack-tools";

const dirs: string[] = [];
const savedEnv = {
  WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR,
  WORKIT_YOUTRACK_CONFIG: process.env.WORKIT_YOUTRACK_CONFIG,
  WORKIT_CONFIG: process.env.WORKIT_CONFIG,
};
const originalPostComment = defaultOperations.postComment;

afterEach(() => {
  defaultOperations.postComment = originalPostComment;
  for (const [k, v] of Object.entries(savedEnv))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")(
  "Given a YouTrack backlink whose first post ends with an unknown error, When postBacklinks returns, Then the note says it may still land",
  async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-yt-backlink-")));
    dirs.push(root);
    process.env.WORKIT_STATE_DIR = path.join(root, "state");
    process.env.WORKIT_CONFIG = path.join(root, "config");
    mkdirSync(path.join(root, "config"), { recursive: true });
    const ytConfig = path.join(root, "youtrack.json");
    writeFileSync(ytConfig, JSON.stringify({ baseUrl: "https://acme.youtrack.cloud" }));
    process.env.WORKIT_YOUTRACK_CONFIG = ytConfig;

    // Stub ytrack returning empty comments on read-back so writeOnce resolves to `unknown`.
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "ytrack"),
      `#!/bin/sh
case "$1 $2" in
  "issue view") echo '{"comments":[]}' ;;
  *) echo '{}' ;;
esac
exit 0
`,
    );
    chmodSync(path.join(bin, "ytrack"), 0o755);

    const prevPath = process.env.PATH ?? "";
    process.env.PATH = `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`;
    try {
      defaultOperations.postComment = async () => {
        throw new Error("ytrack timed out after 60s");
      };
      const resolved = {
        forge: { kind: "github", apiHost: "github.com", repo: "o/r" },
      } as unknown as ResolvedForge;
      const [outcome] = await postBacklinks(
        root,
        resolved,
        { number: 42, url: "https://github.com/o/r/pull/42" },
        [
          {
            tracker: "youtrack",
            id: "AB2-9",
            repo: null,
            host: null,
            url: "https://acme.youtrack.cloud/issue/AB2-9",
            relation: "related",
            source: "flag",
            line: "",
          },
        ],
        { env: { ...process.env, PATH: process.env.PATH, WORKIT_YT_WRITE: "1" } },
      );
      expect(outcome).toMatchObject({ issue: "AB2-9", status: "unknown" });
      expect(outcome.note).toContain("ytrack timed out after 60s");
      expect(outcome.note).toContain("it may still land");
      expect(outcome.note).toContain("do not post it again for two minutes");
    } finally {
      process.env.PATH = prevPath;
    }
  },
);
