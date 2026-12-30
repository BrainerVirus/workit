import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  analyzeReleaseScope,
  latestTag,
  nextReleaseVersion,
  RELEASE_PACKAGES,
} from "@/packages/workit-core/scripts/analyze-release-scope";

type Repo = {
  root: string;
  cleanup(): void;
  commit(msg: string, files: Record<string, string>): void;
  tag(name: string): void;
};

function repo(): Repo {
  const root = mkdtempSync(path.join(os.tmpdir(), "wf-relscope-"));
  const g = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  g(["init", "-q", "-b", "main"]);
  g(["config", "user.name", "t"]);
  g(["config", "user.email", "t@t"]);
  writeFileSync(path.join(root, "seed.md"), "seed\n");
  g(["add", "-A"]);
  g(["commit", "-q", "-m", "chore: seed"]);
  const api: Repo = {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
    commit: (msg, files) => {
      for (const [rel, body] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        writeFileSync(path.join(root, rel), body);
      }
      g(["add", "-A"]);
      g(["commit", "-q", "-m", msg]);
    },
    tag: (name) => g(["tag", name]),
  };
  return api;
}

describe("latestTag", () => {
  test("returns null when no workit-dev-v* tag exists", () => {
    const r = repo();
    try {
      expect(latestTag(r.root)).toBeNull();
    } finally {
      r.cleanup();
    }
  });
  test("returns the newest semver-sorted workit-dev-v* tag", () => {
    const r = repo();
    try {
      r.commit("chore: a", { "x.txt": "a" });
      r.tag("workit-dev-v0.8.9");
      r.commit("chore: b", { "x.txt": "b" });
      r.tag("workit-dev-v0.8.10");
      expect(latestTag(r.root)).toBe("workit-dev-v0.8.10");
    } finally {
      r.cleanup();
    }
  });
  test("skips non-semver workit-dev-v* tags and returns the newest real semver tag", () => {
    const r = repo();
    try {
      r.commit("chore: a", { "a.txt": "a\n" });
      r.tag("workit-dev-v0.8.9");
      r.commit("chore: b", { "b.txt": "b\n" });
      r.tag("vendor-x");
      r.commit("chore: c", { "c.txt": "c\n" });
      r.tag("workit-dev-v0.8.11");
      r.commit("chore: d", { "d.txt": "d\n" });
      r.tag("workit-dev-v10");
      expect(latestTag(r.root)).toBe("workit-dev-v0.8.11");
    } finally {
      r.cleanup();
    }
  });
});

describe("analyzeReleaseScope", () => {
  test("old 14.x v* tags never seed a release: the first @workit-dev release ships every package", () => {
    const r = repo();
    try {
      r.commit("feat: a", { "packages/workit-core/src/a.ts": "a\n" });
      r.tag("v14.6.0");
      r.commit("docs: tooling only", { "docs/x.md": "x\n" });
      expect(latestTag(r.root)).toBeNull();
      // Any releasable level: semantic-release cuts 1.0.0 when no tag matches tagFormat.
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: "minor",
        productPkgs: [...RELEASE_PACKAGES],
      });
    } finally {
      r.cleanup();
    }
  });

  test("tooling-only commits yield no release", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("fix(ci): workflow tweak", { ".github/workflows/x.yml": "on: push\n" });
      expect(analyzeReleaseScope(r.root)).toEqual({ level: null, productPkgs: [] });
    } finally {
      r.cleanup();
    }
  });

  test("product fix yields patch scoped to its package", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("fix(cli): flag parsing", { "packages/workit-cli/src/index.tsx": "export {};\n" });
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: "patch",
        productPkgs: ["workit-cli", "workit-claude-code"],
      });
    } finally {
      r.cleanup();
    }
  });

  test("feat beats fix; BREAKING beats feat", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("fix(core): bug", { "packages/workit-core/src/a.ts": "a\n" });
      r.commit("feat(codex): thing", { "packages/workit-codex/hooks/h.ts": "h\n" });
      expect(analyzeReleaseScope(r.root).level).toBe("minor");
      r.commit("fix(opencode): boom\n\nBREAKING CHANGE: dropped flag", {
        "packages/workit-opencode/src/b.ts": "b\n",
      });
      expect(analyzeReleaseScope(r.root).level).toBe("major");
    } finally {
      r.cleanup();
    }
  });

  test("conventional !: breaking syntax yields major", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("feat(cli)!: drop flag", { "packages/workit-cli/src/f.ts": "f\n" });
      expect(analyzeReleaseScope(r.root).level).toBe("major");
    } finally {
      r.cleanup();
    }
  });

  test("breaking syntax on other conventional types yields major", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit(
        "refactor(opencode)!: remove managed actions\n\nBREAKING CHANGE: mutations now use native host tools",
        { "packages/workit-opencode/src/tools/workit.ts": "export {};\n" },
      );
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: "major",
        productPkgs: ["workit-opencode"],
      });
    } finally {
      r.cleanup();
    }
  });

  test("!: inside subject body does not imply breaking", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("fix(cli): parse a!: b", { "packages/workit-cli/src/f.ts": "f\n" });
      expect(analyzeReleaseScope(r.root).level).toBe("patch");
    } finally {
      r.cleanup();
    }
  });

  test("mixed tooling+product counts; squash subjects parse", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("docs: readme", { "README.md": "# x\n" });
      r.commit("fix(workit-cli): title (#42)", { "packages/workit-cli/src/main.ts": "m\n" });
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: "patch",
        productPkgs: ["workit-cli", "workit-claude-code"],
      });
    } finally {
      r.cleanup();
    }
  });

  test("first-ever release defaults to minor across all packages", () => {
    const r = repo();
    try {
      r.commit("fix(cli): first", { "packages/workit-cli/src/f.ts": "f\n" });
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: "minor",
        productPkgs: [
          "workit-core",
          "workit-mcp",
          "workit-cli",
          "workit-opencode",
          "workit-codex",
          "workit-antigravity",
          "workit-claude-code",
        ],
      });
    } finally {
      r.cleanup();
    }
  });

  test("merge commit carrying a unique product-path change gates the release", () => {
    const r = repo();
    try {
      const g = (args: string[]) => execFileSync("git", args, { cwd: r.root, encoding: "utf8" });
      // Hotfix released FROM its branch (tag on the branch tip), then merged
      // back to main: the feature commit predates the tag so tag..HEAD holds
      // ONLY the merge commit — its file list must survive collection.
      g(["checkout", "-q", "-b", "hotfix"]);
      r.commit("fix(cli): hotfix payload", { "packages/workit-cli/src/e.ts": "e\n" });
      g(["tag", "workit-dev-v0.8.11"]);
      g(["checkout", "-q", "main"]);
      r.commit("docs: notes", { "docs/x.md": "x\n" });
      g(["merge", "--no-ff", "-q", "-m", "Merge branch 'hotfix'", "hotfix"]);
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: null,
        productPkgs: ["workit-cli", "workit-claude-code"],
      });
    } finally {
      r.cleanup();
    }
  });

  test("payload-only docs commits release as patch", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("docs(skills): pause parked leads", {
        "packages/workit-core/skills/workit-continue/SKILL.md": "# continue\n",
      });
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: "patch",
        // Core is inlined (and its skills copied) into every adapter.
        productPkgs: [
          "workit-core",
          "workit-mcp",
          "workit-cli",
          "workit-opencode",
          "workit-codex",
          "workit-antigravity",
          "workit-claude-code",
        ],
      });
    } finally {
      r.cleanup();
    }
  });

  test("release manifest sync alone yields no release", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("chore(release): sync manifests to v0.8.12 (#99)", {
        "packages/workit-cli/package.json": '{ "version": "0.8.12" }\n',
        "packages/workit-core/package.json": '{ "version": "0.8.12" }\n',
      });
      expect(analyzeReleaseScope(r.root).level).toBeNull();
    } finally {
      r.cleanup();
    }
  });

  test("a dev-tooling lockfile bump is no release; an inlined dependency bump releases its bundlers", () => {
    const lock = (versions: Record<string, string>) =>
      `{\n  "lockfileVersion": 1,\n  "packages": {\n${Object.entries(versions)
        .map(([name, version]) => `    "${name}": ["${name}@${version}", "", {}, "sha512-x"],\n`)
        .join("")}  }\n}\n`;
    const r = repo();
    try {
      r.commit("chore: lock", { "bun.lock": lock({ zod: "4.6.5", oxlint: "1.86.0" }) });
      r.tag("workit-dev-v0.9.0");
      r.commit("chore(deps): bump oxlint", {
        "bun.lock": lock({ zod: "4.6.5", oxlint: "1.87.0" }),
      });
      expect(analyzeReleaseScope(r.root)).toEqual({ level: null, productPkgs: [] });
      r.commit("fix(deps): bump zod", { "bun.lock": lock({ zod: "4.7.0", oxlint: "1.87.0" }) });
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: "patch",
        productPkgs: [
          "workit-mcp",
          "workit-cli",
          "workit-opencode",
          "workit-codex",
          "workit-antigravity",
          "workit-claude-code",
        ],
      });
    } finally {
      r.cleanup();
    }
  });

  test("non-ASCII paths survive collection without C-quoting", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("fix(cli): café", { "packages/workit-cli/src/café.ts": "c\n" });
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: "patch",
        productPkgs: ["workit-cli", "workit-claude-code"],
      });
    } finally {
      r.cleanup();
    }
  });

  test("BREAKING-CHANGE hyphen alias yields major", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("fix(cli): boom\n\nBREAKING-CHANGE: dropped flag", {
        "packages/workit-cli/src/h.ts": "h\n",
      });
      expect(analyzeReleaseScope(r.root).level).toBe("major");
    } finally {
      r.cleanup();
    }
  });

  test("Rust-only changes in workit-native or wk-store trigger a release for workit-cli", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("fix(native): tighten prefilter", {
        "crates/workit-native/src/main.rs": "fn main() {}\n",
      });
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: "patch",
        productPkgs: ["workit-cli"],
      });
    } finally {
      r.cleanup();
    }
  });

  test("Wasm-only changes in wk-wasm trigger a release for workit-opencode", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("feat(wasm): expose judge helper", {
        "crates/wk-wasm/src/lib.rs": "pub fn judge() {}\n",
      });
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: "minor",
        productPkgs: ["workit-opencode"],
      });
    } finally {
      r.cleanup();
    }
  });

  test("shared Rust inputs (wk-core, Cargo.lock) trigger releases for both workit-cli and workit-opencode", () => {
    const r = repo();
    r.tag("workit-dev-v0.8.11");
    try {
      r.commit("fix(native): shared parser fix", {
        "crates/wk-core/src/lib.rs": "pub fn parse() {}\n",
      });
      expect(analyzeReleaseScope(r.root)).toEqual({
        level: "patch",
        productPkgs: ["workit-cli", "workit-opencode"],
      });
    } finally {
      r.cleanup();
    }
  });
});

describe("nextReleaseVersion", () => {
  test("computes 1.0.0 before the first tag, bumps patch/minor/major from workit-dev-v*, and returns null on tooling-only changes", () => {
    const r = repo();
    try {
      r.commit("fix(cli): initial", { "packages/workit-cli/src/a.ts": "a\n" });
      expect(nextReleaseVersion(r.root)).toBe("1.0.0");

      r.tag("workit-dev-v5.0.0");
      r.commit("docs: tooling only", { "README.md": "hi\n" });
      expect(nextReleaseVersion(r.root)).toBeNull();

      r.commit("fix(native): report release version", {
        "crates/workit-native/src/main.rs": "fn main() {}\n",
      });
      expect(nextReleaseVersion(r.root)).toBe("5.0.1");

      r.commit("feat(cli): new flag", { "packages/workit-cli/src/b.ts": "b\n" });
      expect(nextReleaseVersion(r.root)).toBe("5.1.0");

      r.commit("feat(cli)!: breaking flag", { "packages/workit-cli/src/c.ts": "c\n" });
      expect(nextReleaseVersion(r.root)).toBe("6.0.0");
    } finally {
      r.cleanup();
    }
  });
});
