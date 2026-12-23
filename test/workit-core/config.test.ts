import { expect, spyOn, test } from "bun:test";
import fs, { mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  editConfigFile,
  readConfig,
  readConfigFromDir,
  readConfigTyped,
  writeConfig,
  resolveBranchPolicy,
  mergeConfigValues,
  LOCALE_RE,
  PRESETS,
  type ToolkitConfig,
} from "@/packages/workit-core/src/core/config";

import { writeFileAtomic } from "@/packages/workit-core/src/core/safe-write";
import { checkSeal, writeSeal } from "@/packages/workit-core/src/core/grant-seal";

const savedEnv = new Map<string, string | undefined>();

const cfgDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wf-config-"));
  for (const key of ["WORKIT_CONFIG", "WORKIT_CONFIG_DIR", "XDG_CONFIG_HOME"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.WORKIT_CONFIG_DIR = dir;
  delete process.env.WORKIT_CONFIG;
  delete process.env.XDG_CONFIG_HOME;
  return dir;
};

const cleanupEnv = () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
};

test("readConfig returns defaults when config.json missing", () => {
  const dir = cfgDir();
  try {
    const cfg = readConfig();
    expect(cfg.locale).toBe("en");
    expect(cfg.branchPolicy.preset).toBe("gitflow");
  } finally {
    cleanupEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeConfig + readConfig round trip", () => {
  const dir = cfgDir();
  try {
    const cfg: ToolkitConfig = {
      locale: "es-CL",
      localeOptions: ["en", "es-CL"],
      branchPolicy: { preset: "custom", allowed: ["feature/*", "codex/*"], protected: ["main"] },
      commitPolicy: { preset: "conventional" },
    };
    writeConfig(cfg);
    expect(readConfig()).toEqual(cfg);
    expect(existsSync(path.join(dir, "config.json"))).toBe(true);
  } finally {
    cleanupEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid locale falls back to en", () => {
  const dir = cfgDir();
  try {
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ locale: "not-valid!" }), "utf8");
    expect(readConfig().locale).toBe("en");
  } finally {
    cleanupEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LOCALE_RE accepts 3-digit UN M.49 region subtags and still rejects malformed tags", () => {
  expect(LOCALE_RE.test("es-419")).toBe(true);
  // pre-existing shapes keep working
  expect(LOCALE_RE.test("en")).toBe(true);
  expect(LOCALE_RE.test("es-CL")).toBe(true);
  expect(LOCALE_RE.test("zh-CN")).toBe(true);
  for (const bad of [
    "not-valid!",
    "es_419",
    "es-4190",
    "es-41",
    "es-cl",
    "ES",
    "e1",
    "es-",
    "-419",
    "es-4X9",
  ]) {
    expect(LOCALE_RE.test(bad), bad).toBe(false);
  }
});

test("presets define allowed/protected lists", () => {
  expect(PRESETS.gitflow.allowed).toContain("feature/*");
  expect(PRESETS.gitflow.allowed).toContain("bugfix/*");
  expect(PRESETS.gitflow.protected).toContain("develop");
  expect(PRESETS["github-flow"].allowed).toContain("*");
});

test("resolveBranchPolicy honors preset and custom overrides", () => {
  const dir = cfgDir();
  try {
    const gitflow = resolveBranchPolicy(readConfig());
    expect(gitflow.allowed.some((r) => r.test("feature/x"))).toBe(true);
    expect(gitflow.allowed.some((r) => r.test("codex/feature/x"))).toBe(false);
    expect(gitflow.protected.has("main")).toBe(true);

    writeConfig({
      locale: "en",
      localeOptions: ["en"],
      branchPolicy: { preset: "custom", allowed: ["codex/*"], protected: ["main"] },
      commitPolicy: { preset: "conventional" },
    });
    const custom = resolveBranchPolicy(readConfig());
    expect(custom.allowed.some((r) => r.test("codex/feature/x"))).toBe(true);
    expect(custom.allowed.some((r) => r.test("feature/x"))).toBe(false);
  } finally {
    cleanupEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RL-01: readConfigTyped distinguishes missing, valid, and malformed with exact paths", () => {
  const dir = cfgDir();
  try {
    expect(readConfigTyped().status).toBe("missing");
    expect(readConfigTyped().path).toBe(path.join(dir, "config.json"));

    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ locale: "es-CL" }), "utf8");
    const valid = readConfigTyped();
    expect(valid.status).toBe("valid");
    expect(valid.config?.locale).toBe("es-CL");
    expect(valid.error).toBeUndefined();

    writeFileSync(path.join(dir, "config.json"), "{ not json", "utf8");
    const malformed = readConfigTyped();
    expect(malformed.status).toBe("malformed");
    expect(malformed.path).toBe(path.join(dir, "config.json"));
    expect(malformed.error).toContain(path.join(dir, "config.json"));
  } finally {
    cleanupEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RL-01: readConfig throws an exact-path diagnostic on malformed config (no silent defaults)", () => {
  const dir = cfgDir();
  try {
    writeFileSync(path.join(dir, "config.json"), "{ broken", "utf8");
    expect(() => readConfig()).toThrow(path.join(dir, "config.json"));
    expect(() => readConfigFromDir(dir)).toThrow(path.join(dir, "config.json"));
  } finally {
    cleanupEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AR-07: non-object config.json shapes are malformed with exact paths, never defaults", () => {
  const dir = cfgDir();
  try {
    for (const content of ["null", '"just a string"', "42", "true", "[]", "[1, 2, 3]"]) {
      writeFileSync(path.join(dir, "config.json"), content, "utf8");
      const result = readConfigTyped();
      expect(result.status, content).toBe("malformed");
      expect(result.error).toContain(path.join(dir, "config.json"));
      expect(() => readConfig(), content).toThrow(path.join(dir, "config.json"));
    }
  } finally {
    cleanupEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RL-02: readConfig derives policy from the preset and resets divergent fields", () => {
  const dir = cfgDir();
  try {
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        branchPolicy: {
          preset: "github-flow",
          allowed: ["feature/*", "stale/*"],
          protected: ["main", "develop"],
        },
      }),
      "utf8",
    );
    const cfg = readConfig();
    expect(cfg.branchPolicy.allowed).toEqual(["*"]);
    expect(cfg.branchPolicy.protected).toEqual(["main"]);
  } finally {
    cleanupEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RL-02/CA-23: custom preset without persisted allowed/protected inherits the current (default) policy", () => {
  const dir = cfgDir();
  try {
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ branchPolicy: { preset: "custom" } }),
      "utf8",
    );
    const cfg = readConfig();
    expect(cfg.branchPolicy.preset).toBe("custom");
    expect(cfg.branchPolicy.allowed).toEqual([...PRESETS.gitflow.allowed]);
    expect(cfg.branchPolicy.protected).toEqual([...PRESETS.gitflow.protected]);
  } finally {
    cleanupEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RL-02/CA-23: mergeConfigValues routes every consumer through mergePreset", () => {
  const current: ToolkitConfig = {
    locale: "en",
    localeOptions: ["en"],
    branchPolicy: { preset: "gitflow", allowed: ["feature/*"], protected: ["main"] },
    commitPolicy: { preset: "conventional" },
  };
  const github = mergeConfigValues({ preset: "github-flow" }, current);
  expect(github.branchPolicy).toEqual({
    preset: "github-flow",
    allowed: ["*"],
    protected: ["main"],
  });
  const trunk = mergeConfigValues({ preset: "trunk-based" }, current);
  expect(trunk.branchPolicy).toEqual({
    preset: "trunk-based",
    allowed: ["*"],
    protected: ["main"],
  });
  const custom = mergeConfigValues(
    { preset: "custom", allowed: ["codex/*"], protectedNames: ["main", "develop"] },
    current,
  );
  expect(custom.branchPolicy).toEqual({
    preset: "custom",
    allowed: ["codex/*"],
    protected: ["main", "develop"],
  });
});

test("Given an old config.json that still has a timezone, When it is read, Then it loads and the field is ignored", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wf-config-legacy-tz-"));
  try {
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        locale: "es-CL",
        timezone: "America/Santiago",
        branchPolicy: { preset: "github-flow" },
      }),
      "utf8",
    );
    const result = readConfigTyped(dir);
    expect(result.status).toBe("valid");
    expect(result.config?.locale).toBe("es-CL");
    expect(result.config?.branchPolicy.preset).toBe("github-flow");
    expect(result.config).not.toHaveProperty("timezone");
    expect(readConfigFromDir(dir)).not.toHaveProperty("timezone");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A group of this user's that a new file does not get, when there is one. */
const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());

for (const allowed of [true, false])
  test.skipIf(otherGroup === undefined)(
    `Given a sealed workspaces.json of another group, When an edit replaces it and the system ${allowed ? "allows" : "refuses"} the change of group, Then it is written ${allowed ? "with its group and mode" : "without an error and the group gets no access"}, and the seal stays valid`,
    () => {
      const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wf-config-group-")));
      const chown = allowed
        ? null
        : spyOn(fs, "fchownSync").mockImplementation(() => {
            throw Object.assign(new Error("not permitted"), { code: "EPERM" });
          });
      try {
        const file = path.join(dir, "workspaces.json");
        const entry = { name: "w", glob: "/w/**", autonomy: { push: false } };
        writeFileSync(file, JSON.stringify({ workspaces: [entry] }));
        fs.chownSync(file, -1, otherGroup!);
        fs.chmodSync(file, 0o640);
        writeSeal(dir, [entry]);
        const next = `${JSON.stringify({ workspaces: [{ ...entry, docs: "when-user-facing" }] })}\n`;
        editConfigFile(file, ({ write }) => write(next));
        expect(fs.readFileSync(file, "utf8")).toBe(next);
        expect(fs.statSync(file).mode & 0o777).toBe(allowed ? 0o640 : 0o600);
        expect(fs.statSync(file).gid === otherGroup).toBe(allowed);
        expect(checkSeal(dir).state).toBe("valid");
        if (chown) expect(chown).toHaveBeenCalled();
      } finally {
        chown?.mockRestore();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

test.skipIf(otherGroup === undefined)(
  "Given a config file of another group, When either writer replaces it, Then the new file has the group before it takes the old one's place",
  () => {
    const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wf-config-order-")));
    const file = path.join(dir, "config.json");
    const real = fs.fchownSync;
    const chown = spyOn(fs, "fchownSync");
    try {
      for (const write of [
        () => editConfigFile(file, (open) => open.write("new")),
        () => writeFileAtomic(file, "new"),
      ]) {
        writeFileSync(file, "old");
        fs.chownSync(file, -1, otherGroup!);
        fs.chmodSync(file, 0o640);
        let there = "";
        chown.mockImplementation((fd, uid, gid) => {
          there = fs.readFileSync(file, "utf8");
          real(fd, uid, gid);
        });
        write();
        expect(there).toBe("old");
        expect(fs.readFileSync(file, "utf8")).toBe("new");
        expect(fs.statSync(file).gid).toBe(otherGroup!);
        expect(fs.statSync(file).mode & 0o777).toBe(0o640);
        chown.mockImplementation(() => {
          throw Object.assign(new Error("not permitted"), { code: "EPERM" });
        });
        write();
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      }
    } finally {
      chown.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
